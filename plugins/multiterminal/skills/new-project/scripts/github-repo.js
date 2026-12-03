#!/usr/bin/env node
/**
 * The git half of the new-project wizard's "Clone or fork a GitHub repo" (ticket 5268da3a).
 *
 *   parse    <address>                        -> {owner, repo, url}
 *   fetch    <folder> <address> [--upstream <address>]
 *                                             -> downloads into <folder>/.git only, and reports
 *                                                what the repo contains. No file is written outside .git.
 *   checkout <folder> [--without-claude]      -> writes the files, unless one would be overwritten
 *
 * Why not `git clone`: the New Project window has already made the folder and may have put
 * .claude/project.json in it, and clone refuses a folder that is not empty. Fetching first also lets
 * the agent read Claude settings, hooks and scripts with `git show` BEFORE they are on disk, where
 * Claude Code would load them.
 *
 * Prints one JSON object. Exit code 0 on success, 1 on a refusal or failure ({error}).
 * Never runs a shell, never prompts for a password, never prints credentials, never deletes the
 * user's files. The only thing it removes is a .git it created itself, when that fetch failed.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

class Refusal extends Error {}

/** github.com addresses only: https, ssh, "github.com/o/r" or "o/r". Anything else is refused. */
function parseAddress(text) {
  const s = String(text || '').trim();
  const m = /^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/|(?:www\.)?github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/(?:(?:tree|blob|issues|pulls|releases)(?:\/.*)?)?)?(?:[?#].*)?$/.exec(s);
  if (!m || m[2] === '.' || m[2] === '..' || m[2].startsWith('-')) {
    throw new Refusal('That is not a github.com repository address. Use https://github.com/owner/repo or owner/repo.');
  }
  return { owner: m[1], repo: m[2], url: `https://github.com/${m[1]}/${m[2]}.git` };
}

/** Text from git, safe to show: no user:token@ in a URL, no control characters, bounded. */
function clean(text) {
  return String(text || '')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 600);
}

function git(dir, args, opts = {}) {
  try {
    return execFileSync('git', ['-C', dir, '-c', 'core.symlinks=false', '-c', 'core.longpaths=true', ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      timeout: opts.timeout || 60000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' },
    });
  } catch (e) {
    throw new Refusal(clean(e.stderr || e.message) || 'git failed');
  }
}

function folderOf(dir) {
  const full = path.resolve(String(dir || ''));
  let st;
  try { st = fs.lstatSync(full); } catch { throw new Refusal(`Folder not found: ${full}`); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Refusal(`Not a plain folder: ${full}`);
  return full;
}

// Files Claude Code or git tooling acts on, so the Owner should see them before they reach the disk.
const WATCH = [
  [/^(?:.*\/)?\.claude(?:\/|$)/i, 'Claude settings, hooks, commands or agents'],
  [/^(?:.*\/)?\.mcp\.json$/i, 'MCP servers (programs Claude may start)'],
  [/^(?:.*\/)?(?:CLAUDE|CLAUDE\.local|AGENTS)\.md$/i, 'instructions for agents'],
  [/^\.codex(?:\/|$)/i, 'Codex settings'],
  [/^\.(?:husky|githooks)(?:\/|$)/i, 'git hooks'],
  [/^\.vscode\/(?:tasks|launch|settings)\.json$/i, 'editor tasks that can run programs'],
  [/^\.gitmodules$/i, 'other repos it wants to download'],
  [/^\.gitattributes$/i, 'file filters'],
  [/^(?:install|setup|bootstrap|postinstall)[^/]*\.(?:ps1|bat|cmd|sh|js|py)$/i, 'install script'],
  [/^package\.json$/i, 'may contain install scripts'],
];
const LICENSE = /^(?:licen[sc]e|copying)(?:[.-][^/]*)?$/i;

function treeFiles(dir, ref) {
  return git(dir, ['ls-tree', '-r', '-z', '--name-only', ref]).split('\0').filter(Boolean);
}

/** MT's own file. Never taken from the repo: it carries a project id that is not this project's. */
const PROJECT_JSON = /^\.claude\/project\.json$/i;
const CLAUDE_PATHS = /^(?:\.claude\/|\.mcp\.json$)/i;

function isLeftOut(file, withoutClaude) {
  return PROJECT_JSON.test(file) || (withoutClaude && CLAUDE_PATHS.test(file));
}

/** Repo files that would land on something already there, or go through a link out of the folder. */
function findClashes(dir, files) {
  const clashes = [];
  const ancestors = new Map(); // relative folder -> 'ok' | 'missing' | 'bad'
  const ancestorState = (rel) => {
    if (rel === '.' || rel === '') return 'ok';
    if (ancestors.has(rel)) return ancestors.get(rel);
    const up = ancestorState(path.posix.dirname(rel));
    let state = up;
    if (up === 'ok') {
      try {
        const st = fs.lstatSync(path.join(dir, rel));
        state = st.isDirectory() && !st.isSymbolicLink() ? 'ok' : 'bad';
      } catch { state = 'missing'; }
    }
    ancestors.set(rel, state);
    return state;
  };
  for (const f of files) {
    const up = ancestorState(path.posix.dirname(f));
    if (up === 'missing') continue;
    if (up === 'bad') { clashes.push(f); continue; }
    try { fs.lstatSync(path.join(dir, f)); clashes.push(f); } catch { /* free */ }
  }
  return clashes;
}

function fetchRepo(dir, url, upstreamUrl) {
  const folder = folderOf(dir);
  const dotGit = path.join(folder, '.git');
  if (fs.existsSync(dotGit)) throw new Refusal('This folder already has a .git. Nothing was changed.');

  let branch;
  try {
    git(folder, ['init', '-q', '--template=']);
    git(folder, ['config', 'core.symlinks', 'false']);
    git(folder, ['remote', 'add', 'origin', url]);
    if (upstreamUrl) git(folder, ['remote', 'add', 'upstream', upstreamUrl]);
    const head = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(git(folder, ['ls-remote', '--symref', 'origin', 'HEAD']));
    if (!head) throw new Refusal('The repository is empty (it has no default branch).');
    branch = head[1];
    git(folder, ['check-ref-format', '--branch', branch]);
    git(folder, ['fetch', '-q', '--no-recurse-submodules', 'origin'], { timeout: 30 * 60 * 1000 });
    if (upstreamUrl) git(folder, ['fetch', '-q', '--no-recurse-submodules', 'upstream'], { timeout: 30 * 60 * 1000 });
    git(folder, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`]);
  } catch (e) {
    // Only the .git this call made, and nothing else in the folder.
    try { fs.rmSync(dotGit, { recursive: true, force: true }); } catch { /* reported below */ }
    if (fs.existsSync(dotGit)) throw new Refusal(`${e.message} (A partial .git was left in the folder.)`);
    throw e;
  }
  return describe(folder);
}

function defaultBranch(folder) {
  const ref = git(folder, ['symbolic-ref', 'refs/remotes/origin/HEAD']).trim();
  const m = /^refs\/remotes\/origin\/(.+)$/.exec(ref);
  if (!m) throw new Refusal('The default branch is not known. Run fetch first.');
  return m[1];
}

function describe(folder) {
  const branch = defaultBranch(folder);
  const ref = `refs/remotes/origin/${branch}`;
  const files = treeFiles(folder, ref);
  const look = [];
  for (const f of files) {
    const hit = WATCH.find(([re]) => re.test(f));
    if (hit) look.push({ file: clean(f), why: hit[1] });
  }
  return {
    branch,
    ref,
    commit: git(folder, ['rev-parse', ref]).trim(),
    fileCount: files.length,
    license: files.filter((f) => LICENSE.test(f)).map(clean),
    look: look.slice(0, 100),
    lookTotal: look.length,
    shipsProjectJson: files.some((f) => PROJECT_JSON.test(f)),
    clashes: findClashes(folder, files.filter((f) => !isLeftOut(f, false))).slice(0, 50).map(clean),
  };
}

function checkoutRepo(dir, withoutClaude) {
  const folder = folderOf(dir);
  const top = fs.existsSync(path.join(folder, '.git'));
  if (!top) throw new Refusal('Nothing has been fetched into this folder yet.');
  const branch = defaultBranch(folder);
  const ref = `refs/remotes/origin/${branch}`;
  try {
    execFileSync('git', ['-C', folder, 'rev-parse', '-q', '--verify', 'HEAD'], { stdio: 'ignore', windowsHide: true });
    throw new Refusal('This folder is already checked out. Nothing was changed.');
  } catch (e) {
    if (e instanceof Refusal) throw e;
  }

  const files = treeFiles(folder, ref);
  const leftOut = files.filter((f) => isLeftOut(f, withoutClaude));
  const clashes = findClashes(folder, files.filter((f) => !isLeftOut(f, withoutClaude)));
  if (clashes.length > 0) {
    const shown = clashes.slice(0, 10).map(clean).join(', ');
    throw new Refusal(`These files are already in the folder and would be overwritten: ${shown}${clashes.length > 10 ? ' …' : ''}. Nothing was written.`);
  }

  if (leftOut.length > 0) {
    const rules = ['/*', '!/.claude/project.json'];
    if (withoutClaude) rules.push('!/.claude/', '!/.mcp.json');
    git(folder, ['config', 'core.sparseCheckout', 'true']);
    git(folder, ['config', 'core.sparseCheckoutCone', 'false']);
    // Our project.json sits where the repo has one: keep git treating that path as left out.
    git(folder, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
    fs.mkdirSync(path.join(folder, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.git', 'info', 'sparse-checkout'), rules.join('\n') + '\n');
  }
  git(folder, ['checkout', '-q', '-b', branch, '--track', `origin/${branch}`], { timeout: 30 * 60 * 1000 });
  return { branch, commit: git(folder, ['rev-parse', 'HEAD']).trim(), files: files.length - leftOut.length, leftOut: leftOut.slice(0, 50).map(clean) };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = rest.filter((a) => a.startsWith('--'));
  if (cmd === 'parse') return parseAddress(rest[0]);
  if (cmd === 'fetch') {
    const i = rest.indexOf('--upstream');
    return fetchRepo(rest[0], parseAddress(rest[1]).url, i >= 0 ? parseAddress(rest[i + 1]).url : null);
  }
  if (cmd === 'checkout') {
    const unknown = flags.find((f) => f !== '--without-claude');
    if (unknown) throw new Refusal(`Unknown option ${unknown}`);
    return checkoutRepo(rest[0], flags.includes('--without-claude'));
  }
  throw new Refusal('Use: parse <address> | fetch <folder> <address> [--upstream <address>] | checkout <folder> [--without-claude]');
}

module.exports = { parseAddress, fetchRepo, checkoutRepo, findClashes, clean, Refusal };

if (require.main === module) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
  } catch (e) {
    console.log(JSON.stringify({ error: clean(e.message) }, null, 2));
    process.exitCode = 1;
  }
}
