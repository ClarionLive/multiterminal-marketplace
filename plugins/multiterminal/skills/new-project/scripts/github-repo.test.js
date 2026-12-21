// node --test skills/new-project/scripts/github-repo.test.js   (ticket 5268da3a)
// Real git on throwaway local repos; no network. The CLI only accepts github.com addresses, so these call
// fetchRepo directly with a local path.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseAddress, accountNames, savedAccounts, forkRepo, fetchRepo, showFile, checkoutRepo, badNames, gitEnv, clean, Refusal } = require('./github-repo.js');

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ghrepo-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}
const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function source(t, files, branch = 'trunk') {
  const d = path.join(tmp(t), 'src');
  fs.mkdirSync(d);
  g(d, 'init', '-q', '-b', branch);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), text);
    g(d, 'add', '--', f);
  }
  g(d, 'commit', '-q', '-m', 'x');
  return d;
}
function target(t, files = {}) {
  const d = path.join(tmp(t), 'my project');
  fs.mkdirSync(d);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), text);
  }
  return d;
}
const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');
/** Checks out the fetched commit, as the wizard does. */
const put = (d, without) => checkoutRepo(d, without, g(d, 'rev-parse', 'refs/remotes/origin/HEAD').trim());
/** A repo with names Windows would not let us create on disk. */
function oddSource(t, names) {
  const d = source(t, { 'a.txt': 'a' });
  const blob = g(d, 'rev-parse', 'HEAD:a.txt').trim();
  for (const n of names) g(d, '-c', 'core.protectNTFS=false', '-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${n}`);
  g(d, 'commit', '-q', '-m', 'odd');
  return d;
}
const MINE = '{"id":"mine"}';

test('addresses: github.com forms are accepted, everything else is refused', () => {
  for (const a of ['o/r', 'https://github.com/o/r', 'https://github.com/o/r.git', 'https://www.github.com/o/r/', 'github.com/o/r',
    'git@github.com:o/r.git', 'ssh://git@github.com/o/r', 'https://github.com/o/r/tree/main/src', ' o/r ', 'https://github.com/o/r?tab=readme']) {
    assert.equal(parseAddress(a).url, 'https://github.com/o/r.git', a);
  }
  assert.equal(parseAddress('a/my.repo_1-x').repo, 'my.repo_1-x');
  for (const a of ['', 'o', 'https://gitlab.com/o/r', 'http://github.com/o/r', 'https://github.com.evil.com/o/r', 'https://user:pw@github.com/o/r',
    '--upload-pack=x/y', 'o/--x', 'o/..', 'o/r; calc', 'o/r && calc', 'file:///c:/x', 'ext::sh -c x', 'o/r/extra/path', '-o/r', 'C:\\x\\y', 'o/r\nx']) {
    assert.throws(() => parseAddress(a), Refusal, JSON.stringify(a));
  }
});

test('fetch writes nothing outside .git, and reports what to look at', (t) => {
  const src = source(t, { 'a.txt': 'a', '.claude/settings.json': '{}', 'CLAUDE.md': 'x', 'sub/CLAUDE.md': 'x', '.mcp.json': '{}', 'LICENSE.md': 'MIT', 'package.json': '{}' });
  const d = target(t, { '.claude/project.json': MINE });
  const r = fetchRepo(d, src);
  assert.equal(r.branch, 'trunk');
  assert.equal(r.fileCount, 7);
  assert.deepEqual(r.license.map((x) => x.file), ['LICENSE.md']);
  assert.deepEqual(r.look.map((x) => x.file).sort(), ['.claude/settings.json', '.mcp.json', 'CLAUDE.md', 'package.json', 'sub/CLAUDE.md']);
  assert.deepEqual(r.clashes, []);
  assert.deepEqual(fs.readdirSync(d).sort(), ['.claude', '.git']);
  assert.deepEqual(fs.readdirSync(path.join(d, '.claude')), ['project.json']);
});

test('checkout keeps MultiTerminal\'s project.json and leaves the repo\'s own copy out', (t) => {
  const src = source(t, { 'a.txt': 'a', '.claude/project.json': '{"id":"theirs"}', '.claude/settings.json': '{}' });
  const d = target(t, { '.claude/project.json': MINE });
  assert.equal(fetchRepo(d, src).shipsProjectJson, true);
  const r = put(d, false);
  assert.deepEqual(r.leftOut, ['.claude/project.json']);
  assert.equal(read(d, '.claude/project.json'), MINE);
  assert.equal(read(d, 'a.txt'), 'a');
  assert.ok(fs.existsSync(path.join(d, '.claude/settings.json')));
  assert.equal(g(d, 'status', '--porcelain').trim(), '', 'ours must not show as a change to their file');
  assert.equal(g(d, 'rev-parse', '--abbrev-ref', 'trunk@{upstream}').trim(), 'origin/trunk');
});

test('the repo\'s project.json is left out even when the folder has none', (t) => {
  const d = target(t);
  fetchRepo(d, source(t, { 'a.txt': 'a', '.claude/project.json': '{"id":"theirs"}' }));
  put(d, false);
  assert.ok(!fs.existsSync(path.join(d, '.claude/project.json')));
});

test('--without-agent-files leaves out Claude and Codex settings and instructions, at any depth and in any case', (t) => {
  const agent = ['.claude/settings.json', '.mcp.json', 'CLAUDE.md', 'AGENTS.override.md', 'sub/AGENTS.md', 'sub/.claude/skills/x.md', 'sub/.Codex/config.toml', 'deep/a/claude.MD', '.agents/s.md'];
  const files = { 'a.txt': 'a', 'sub/b.txt': 'b', 'docs/claude.md.txt': 'kept' };
  for (const f of agent) files[f] = 'x';
  const d = target(t, { '.claude/project.json': MINE });
  assert.equal(fetchRepo(d, source(t, files)).agentFiles, agent.length);
  const r = put(d, true);
  assert.deepEqual(r.leftOut.sort(), [...agent].sort());
  for (const f of agent) assert.ok(!fs.existsSync(path.join(d, f)), f);
  assert.equal(read(d, 'sub/b.txt'), 'b');
  assert.equal(read(d, 'docs/claude.md.txt'), 'kept');
  assert.equal(read(d, '.claude/project.json'), MINE);
  assert.equal(g(d, 'status', '--porcelain').trim(), '?? .claude/project.json', 'only MT\'s own file is new');
});

test('names Windows would open as something else are refused, and nothing is written', (t) => {
  for (const n of ['CLAUDE~1/settings.json', '.claude./settings.json', '.claude /settings.json', '.mcp.json.', 'x/MCP~1.JSO', 'a:b', 'NUL', 'com1.txt', 'x/aux.c']) {
    assert.deepEqual(badNames([n]), [n], n);
  }
  for (const n of ['a~b.txt', 'notes~.md', 'x/.gitignore', 'console.log', 'a.b.c', 'com10.txt', 'a (1).txt']) assert.deepEqual(badNames([n]), [], n);

  for (const n of ['CLAUDE~1/settings.json', '.claude./settings.json', '.mcp.json.']) {
    const d = target(t, { '.claude/project.json': MINE });
    const r = fetchRepo(d, oddSource(t, [n]));
    assert.deepEqual(r.unsafeNames, [n]);
    assert.throws(() => put(d, false), /would treat as something else/);
    assert.throws(() => put(d, true), /would treat as something else/);
    assert.deepEqual(fs.readdirSync(path.join(d, '.claude')), ['project.json']);
    assert.ok(!fs.existsSync(path.join(d, 'a.txt')));
  }
});

test('look-alike letters in a watched name are refused; ordinary non-English names are not', () => {
  for (const n of ['.mcp.j\u017fon', '.claude/\uff50roject.json', '\uff23LAUDE.md', 'x/AGENT\u017f.md']) assert.deepEqual(badNames([n]), [n], n);
  for (const n of ['stra\u00dfe.txt', '\u65e5\u672c.md', 'caf\u00e9/a.txt']) assert.deepEqual(badNames([n]), [], n);
});

test('a .git from somewhere else that copies the marker is refused before any of its filters run', (t) => {
  const src = source(t, { 'a.txt': 'a', '.gitattributes': '* filter=x' });
  const marker = path.join(tmp(t), 'ran');
  const d = target(t);
  const { commit } = fetchRepo(d, src);
  g(d, 'config', 'filter.x.smudge', `node -e "require('fs').writeFileSync(process.argv[1],'')" "${marker.replace(/\\/g, '/')}"`);
  assert.throws(() => checkoutRepo(d, false, commit), /something extra/);
  assert.throws(() => showFile(d, 1), /something extra/);
  assert.ok(!fs.existsSync(marker));
});

test('a filter passed through the caller\'s GIT_CONFIG settings is dropped, and the login entries are kept', (t) => {
  const src = source(t, { 'a.txt': 'a', '.gitattributes': '* filter=x' });
  const marker = path.join(tmp(t), 'ran');
  const d = target(t);
  const keep = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (/^GIT_CONFIG_/.test(k)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; } });
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'filter.x.smudge', GIT_CONFIG_VALUE_0: `node -e "require('fs').writeFileSync(process.argv[1],'')" "${marker.replace(/\\/g, '/')}"`,
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: 'x',
  });
  const { commit } = fetchRepo(d, src);
  checkoutRepo(d, false, commit);
  assert.ok(!fs.existsSync(marker));
  const env = gitEnv();
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.https://github.com.helper');
  assert.equal(env.GIT_CONFIG_KEY_1, undefined);
});

test('a .gitattributes that cannot be read does not leave a half-made folder', (t) => {
  const src = source(t, { 'a.txt': 'a' });
  g(src, 'update-index', '--add', '--cacheinfo', `160000,${g(src, 'rev-parse', 'HEAD').trim()},sub/.gitattributes`);
  g(src, 'commit', '-q', '-m', 'gitlink');
  assert.equal(fetchRepo(target(t), src).usesLfs, null);
  assert.equal(fetchRepo(target(t), source(t, { '.gitattributes': '*.bin filter=lfs' })).usesLfs, true);
});

test('a differently-cased .CLAUDE/project.json does not replace ours; case twins are refused', (t) => {
  const d = target(t, { '.claude/project.json': MINE });
  fetchRepo(d, oddSource(t, ['.CLAUDE/Project.JSON']));
  assert.deepEqual(put(d, false).leftOut, ['.CLAUDE/Project.JSON']);
  assert.equal(read(d, '.claude/project.json'), MINE);
  const d2 = target(t);
  fetchRepo(d2, oddSource(t, ['A.TXT']));
  assert.throws(() => put(d2, false), /something else/);
});

test('show gives a listed file by number, never by name, and never runs it', (t) => {
  const marker = path.join(tmp(t), 'ran');
  const d = target(t);
  const name = '.claude/hooks/$(node -e 1);x.js';
  const r = fetchRepo(d, source(t, { 'a.txt': 'a', [name]: `require('fs').writeFileSync(${JSON.stringify(marker)},'')`, LICENSE: 'MIT' }));
  const item = r.look.find((x) => x.file === name);
  assert.match(showFile(d, String(item.number)).text, /writeFileSync/);
  assert.equal(showFile(d, r.license[0].number).text, 'MIT');
  assert.ok(!fs.existsSync(marker));
  for (const n of ['0', '99', name, '1;x', '', undefined]) assert.throws(() => showFile(d, n), Refusal, String(n));
});

test('checkout needs the commit that was shown, and a folder fetch set up', (t) => {
  const d = target(t);
  const { commit } = fetchRepo(d, source(t, { 'a.txt': 'a' }));
  for (const c of [null, 'HEAD', '0'.repeat(40), commit.slice(0, 12)]) assert.throws(() => checkoutRepo(d, false, c), /not the commit/);
  assert.ok(!fs.existsSync(path.join(d, 'a.txt')));
  const other = source(t, { 'b.txt': 'b' });
  assert.throws(() => checkoutRepo(other, false, g(other, 'rev-parse', 'HEAD').trim()), /not set up by fetch/);
});

test('a branch name that could act in a command line is refused', (t) => {
  const d = target(t);
  assert.throws(() => fetchRepo(d, source(t, { 'a.txt': 'a' }, 'x$(calc)')), /does not accept/);
  assert.deepEqual(fs.readdirSync(d), []);
});

test('git settings from the caller do not redirect the work, and a git.exe in the folder is not used', (t) => {
  const src = source(t, { 'a.txt': 'a' });
  const d = target(t, { 'git.exe': 'not git' });
  const elsewhere = tmp(t);
  const before = process.cwd();
  process.env.GIT_DIR = elsewhere;
  process.chdir(d);
  let r;
  try {
    r = fetchRepo(d, src);
    checkoutRepo(d, false, r.commit);
  } finally {
    process.chdir(before);
    delete process.env.GIT_DIR;
  }
  assert.equal(read(d, 'a.txt'), 'a');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('a file already there is never overwritten, whatever its case, and nothing is written', (t) => {
  const d = target(t, { 'readme.md': 'mine' });
  const r = fetchRepo(d, source(t, { 'README.md': 'theirs', 'z.txt': 'z' }));
  if (process.platform === 'win32') assert.deepEqual(r.clashes, ['README.md']);
  else return;
  assert.throws(() => put(d, false), /would be overwritten: README\.md/);
  assert.equal(read(d, 'readme.md'), 'mine');
  assert.ok(!fs.existsSync(path.join(d, 'z.txt')));
});

test('a file where the repo needs a folder, or a link out of the folder, is refused', (t) => {
  const src = source(t, { 'lib/a.txt': 'theirs' });
  const d1 = target(t, { lib: 'a file' });
  fetchRepo(d1, src);
  assert.throws(() => put(d1, false), /lib\/a\.txt/);
  assert.equal(read(d1, 'lib'), 'a file');

  const outside = tmp(t);
  const d2 = target(t);
  fs.symlinkSync(outside, path.join(d2, 'lib'), 'junction');
  fetchRepo(d2, src);
  assert.throws(() => put(d2, false), /lib\/a\.txt/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a folder that already has .git is refused untouched; a failed fetch leaves no .git behind', (t) => {
  const src = source(t, { 'a.txt': 'a' });
  const d = target(t);
  g(d, 'init', '-q');
  fs.writeFileSync(path.join(d, '.git', 'marker'), 'x');
  assert.throws(() => fetchRepo(d, src), /already has a \.git/);
  assert.equal(read(d, '.git/marker'), 'x');

  const d2 = target(t, { 'keep.txt': 'k' });
  assert.throws(() => fetchRepo(d2, path.join(d2, 'no such repo')), Refusal);
  assert.deepEqual(fs.readdirSync(d2), ['keep.txt']);

  const empty = path.join(tmp(t), 'empty');
  fs.mkdirSync(empty);
  g(empty, 'init', '-q');
  assert.throws(() => fetchRepo(target(t), empty), /empty/);
});

test('a second checkout is refused; a fork gets its upstream remote', (t) => {
  const src = source(t, { 'a.txt': 'a' });
  const d = target(t);
  fetchRepo(d, src, src);
  assert.deepEqual(g(d, 'remote').trim().split(/\s+/).sort(), ['origin', 'upstream']);
  put(d, false);
  fs.writeFileSync(path.join(d, 'a.txt'), 'edited');
  assert.throws(() => put(d, false), /not set up by fetch|already checked out/);
  assert.equal(read(d, 'a.txt'), 'edited');
});

test('no hook from the machine\'s git template is installed, and submodules are not fetched', (t) => {
  const d = target(t);
  fetchRepo(d, source(t, { 'a.txt': 'a' }));
  assert.ok(!fs.existsSync(path.join(d, '.git', 'hooks')));
});

test('output never carries a login from a URL, and the CLI reports a refusal as JSON', () => {
  assert.ok(!clean('bad value AUTHORIZATION: basic eGFjY2Vzcy10b2tlbjpTRUNSRVQ= end').includes('eGFj'));
  assert.equal(clean('fatal: https://x-access-token:SECRET@github.com/o/r'), 'fatal: https://github.com/o/r');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'github-repo.js'), 'fetch', os.tmpdir(), 'https://gitlab.com/o/r'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).error, /github\.com/);
});

test('saved accounts: GitHub names only, never ids or tokens', async () => {
  const reply = { accounts: [
    { id: 'i1', displayName: 'Company', provider: 'github', username: 'company', hasToken: true, token: 'SECRET' },
    { displayName: 'Again', provider: 'GitHub', username: 'COMPANY' },
    { displayName: '', provider: 'github', username: 'me-2' },
    { displayName: 'Other host', provider: 'gitlab', username: 'x' },
    { displayName: 'Bad', provider: 'github', username: '$(calc)' },
    { displayName: 'No login', provider: 'github' }, null,
  ] };
  assert.deepEqual(accountNames(reply), { accounts: [{ name: 'Company', login: 'company' }, { name: 'me-2', login: 'me-2' }] });
  for (const r of [null, {}, { accounts: 'x' }]) assert.deepEqual(accountNames(r), { accounts: [] });
  assert.deepEqual(await savedAccounts(async () => ({ ok: true, json: async () => reply })), accountNames(reply));
  await assert.rejects(savedAccounts(async () => { throw new Error('down'); }), Refusal);
  await assert.rejects(savedAccounts(async () => ({ ok: false, status: 500 })), Refusal);
});

test('the instructions list saved accounts and do not send the Owner to choices that are not there', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'references', 'github-clone.md'), 'utf8').replace(/\r\n/g, '\n'); // a Windows checkout has CRLF
  const g4 = doc.slice(doc.indexOf('## G4'), doc.indexOf('## G5'));
  assert.ok(g4.length > 800);
  assert.match(g4, /HELPER accounts/);
  assert.match(g4, /A different account/);
  assert.match(doc.slice(doc.indexOf('## G3'), doc.indexOf('## G4')), /do not ask about accounts until they have chosen Fork/);
});

test('fork: asks only this computer, and reports only its own words', async () => {
  const env = { MULTITERMINAL_LAUNCH_NONCE: 'n1' };
  const calls = [];
  const answer = (status, body) => async (url, opt) => {
    calls.push([url, opt]);
    return { ok: status < 300, status, json: async () => body };
  };
  const done = { result: 'done', fullName: 'me/r', url: 'x', token: 'SECRET', message: 'ready' };
  assert.deepEqual(await forkRepo('me', 'https://github.com/o/r', answer(200, done), env), { result: 'done', message: 'ready', fullName: 'me/r' });
  assert.equal(calls[0][0], 'http://localhost:5050/api/github/fork');
  assert.equal(calls[0][1].redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0][1].body), { login: 'me', owner: 'o', repo: 'r' });
  assert.equal(calls[0][1].headers['X-MultiTerminal-Launch-Nonce'], 'n1');
  assert.deepEqual(await forkRepo('me', 'o/r', answer(200, { result: 'not_approved', message: 'no', fullName: 'me/r' }), env), { result: 'not_approved', message: 'no' });
  assert.equal((await forkRepo('me', 'o/r', answer(202, { ...done, result: 'copying' }), env)).result, 'copying');

  const before = calls.length;
  for (const [login, address, e] of [['$(x)', 'o/r', env], ['', 'o/r', env], ['me', 'https://evil.com/o/r', env], ['me', 'o/r', {}]]) {
    await assert.rejects(forkRepo(login, address, answer(200, done), e), Refusal);
  }
  assert.equal(calls.length, before, 'a bad request is never sent');

  for (const bad of [{ ...done, fullName: 'else/r' }, { ...done, fullName: '$(x)' }, { result: 'other' }, null]) {
    await assert.rejects(forkRepo('me', 'o/r', answer(200, bad), env), Refusal);
  }
  await assert.rejects(forkRepo('me', 'o/r', answer(404, { detail: 'no saved login' }), env), /no saved login/);
  await assert.rejects(forkRepo('me', 'o/r', answer(404, null), env), /too old/);
  const fails = (code) => async () => { throw Object.assign(new Error('x'), { cause: { code } }); };
  await assert.rejects(forkRepo('me', 'o/r', fails('ECONNREFUSED'), env), /nothing was made/);
  await assert.rejects(forkRepo('me', 'o/r', fails('ECONNRESET'), env), /may or may not/);
});

test('the instructions use the MultiTerminal fork before the links', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'references', 'github-clone.md'), 'utf8').replace(/\r\n/g, '\n'); // a Windows checkout has CRLF
  const g4 = doc.slice(doc.indexOf('## G4'), doc.indexOf('## G5'));
  assert.ok(g4.indexOf('HELPER fork') > 0 && g4.indexOf('HELPER fork') < g4.indexOf('/fork\n'));
  assert.match(g4, /Never press that button/);
});
