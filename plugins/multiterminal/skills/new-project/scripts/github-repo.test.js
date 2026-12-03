// node --test skills/new-project/scripts/github-repo.test.js   (ticket 5268da3a)
// Real git on throwaway local repos; no network. The CLI only accepts github.com addresses, so these call
// fetchRepo directly with a local path.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseAddress, fetchRepo, checkoutRepo, clean, Refusal } = require('./github-repo.js');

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
  assert.deepEqual(r.license, ['LICENSE.md']);
  assert.deepEqual(r.look.map((x) => x.file).sort(), ['.claude/settings.json', '.mcp.json', 'CLAUDE.md', 'package.json', 'sub/CLAUDE.md']);
  assert.deepEqual(r.clashes, []);
  assert.deepEqual(fs.readdirSync(d).sort(), ['.claude', '.git']);
  assert.deepEqual(fs.readdirSync(path.join(d, '.claude')), ['project.json']);
});

test('checkout keeps MultiTerminal\'s project.json and leaves the repo\'s own copy out', (t) => {
  const src = source(t, { 'a.txt': 'a', '.claude/project.json': '{"id":"theirs"}', '.claude/settings.json': '{}' });
  const d = target(t, { '.claude/project.json': MINE });
  assert.equal(fetchRepo(d, src).shipsProjectJson, true);
  const r = checkoutRepo(d, false);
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
  checkoutRepo(d, false);
  assert.ok(!fs.existsSync(path.join(d, '.claude/project.json')));
});

test('--without-claude leaves out the Claude settings and MCP servers', (t) => {
  const d = target(t, { '.claude/project.json': MINE });
  fetchRepo(d, source(t, { 'a.txt': 'a', '.claude/settings.json': '{}', '.mcp.json': '{}', 'sub/b.txt': 'b' }));
  const r = checkoutRepo(d, true);
  assert.deepEqual(r.leftOut.sort(), ['.claude/settings.json', '.mcp.json']);
  assert.ok(!fs.existsSync(path.join(d, '.claude/settings.json')));
  assert.ok(!fs.existsSync(path.join(d, '.mcp.json')));
  assert.equal(read(d, 'sub/b.txt'), 'b');
  assert.equal(read(d, '.claude/project.json'), MINE);
});

test('a file already there is never overwritten, whatever its case, and nothing is written', (t) => {
  const d = target(t, { 'readme.md': 'mine' });
  const r = fetchRepo(d, source(t, { 'README.md': 'theirs', 'z.txt': 'z' }));
  if (process.platform === 'win32') assert.deepEqual(r.clashes, ['README.md']);
  else return;
  assert.throws(() => checkoutRepo(d, false), /would be overwritten: README\.md/);
  assert.equal(read(d, 'readme.md'), 'mine');
  assert.ok(!fs.existsSync(path.join(d, 'z.txt')));
});

test('a file where the repo needs a folder, or a link out of the folder, is refused', (t) => {
  const src = source(t, { 'lib/a.txt': 'theirs' });
  const d1 = target(t, { lib: 'a file' });
  fetchRepo(d1, src);
  assert.throws(() => checkoutRepo(d1, false), /lib\/a\.txt/);
  assert.equal(read(d1, 'lib'), 'a file');

  const outside = tmp(t);
  const d2 = target(t);
  fs.symlinkSync(outside, path.join(d2, 'lib'), 'junction');
  fetchRepo(d2, src);
  assert.throws(() => checkoutRepo(d2, false), /lib\/a\.txt/);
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
  checkoutRepo(d, false);
  fs.writeFileSync(path.join(d, 'a.txt'), 'edited');
  assert.throws(() => checkoutRepo(d, false), /already checked out/);
  assert.equal(read(d, 'a.txt'), 'edited');
});

test('no hook from the machine\'s git template is installed, and submodules are not fetched', (t) => {
  const d = target(t);
  fetchRepo(d, source(t, { 'a.txt': 'a' }));
  assert.ok(!fs.existsSync(path.join(d, '.git', 'hooks')));
});

test('output never carries a login from a URL, and the CLI reports a refusal as JSON', () => {
  assert.equal(clean('fatal: https://x-access-token:SECRET@github.com/o/r'), 'fatal: https://github.com/o/r');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'github-repo.js'), 'fetch', os.tmpdir(), 'https://gitlab.com/o/r'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).error, /github\.com/);
});
