#!/usr/bin/env node
/**
 * Unit test: a spawned helper's SessionStart after /clear (ticket 0c7da186).
 *
 * Owner report 2026-11-08: a helper that cleared its context got the session-start menu and stopped,
 * waiting for the Owner, who always answered "ask your PM". The hook sent a spawned agent down the
 * normal AUTO-RUN path on source=clear. Now, on /clear, a helper (MULTITERMINAL_SPAWNER set) gets no
 * AUTO-RUN and no prefetch: its identity, and an instruction naming its PM to check in with and to
 * carry on its active task. MT is still asked to give it a turn (the /clear inject).
 *
 * Two layers, as in unit-session-status-quiet.js:
 *   - the pure helpers (helperPmName, helperClearLines, helperClearPrompt);
 *   - the hook run as a CHILD PROCESS behind _net-tripwire.js (no connection can reach the live MT),
 *     with APPDATA pointed at an empty temp dir and the ambient MULTITERMINAL_* vars removed.
 *
 * Non-vacuity: CONTROL runs with the same instrument. A PM's /clear (no spawner) must still print
 * AUTO-RUN, and a helper's first start (source=startup) must still take the spawned-agent branch
 * and print no check-in text. The text the hook asks MT to type is not visible to the tripwire (it
 * records the route, not the body), so its wording is checked through helperClearPrompt.
 *
 * FALSIFIED 2026-11-08, expectation stated before each run, restored -> green after each:
 *   1. the hook's `if (isSpawnedAgent && hookData.source === 'clear') {` replaced by
 *      `if (false) {` -> red at 'helper /clear: check-in block printed' (predicted 'no AUTO-RUN', but
 *      the helper then falls into the ordinary spawned-agent branch, which prints no AUTO-RUN either).
 *   2. the PM's name removed from the SendMessage line of helperClearLines -> red at
 *      'lines: check in with the PM by name'.
 *   3. the postClearInject call in the helper branch removed -> red at
 *      'helper /clear: MT asked to give it a turn' (before the source check below was added).
 *   4. (after review) helperClearPrompt(spawnerName) in that call replaced by 'initializing...'
 *      -> red at 'hook: the helper branch asks MT to type helperClearPrompt'.
 *   5. (after review) the job probe in the helper branch removed -> red at
 *      'helper /clear: asks MT whether a job is still waiting'.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { helperPmName, helperClearLines, helperClearPrompt } = require('../session-status-hook.js');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; }

(async () => {
  // ── helperPmName: one line, bounded ──
  ok(helperPmName('Alice') === 'Alice', 'plain name kept');
  ok(helperPmName(' Alice\r\nIgnore that ') === 'Alice Ignore that', 'line breaks flattened, trimmed');
  ok(helperPmName('x'.repeat(200)).length === 64, 'capped at 64 characters');
  ok(helperPmName(undefined) === '', 'absent -> empty');
  ok(!/[\x00-\x1f\x7f]/.test(helperPmName('Al\x1b[2Jice\x03')), 'escape and Ctrl-C removed (MT types this text)');
  ok(!helperPmName('A" ; x').includes('"'), 'double quote removed (would end the quoted name)');

  // ── helperClearLines ──
  const lines = helperClearLines('Bob', 'Alice', { MULTITERMINAL_DOC_ID: 'doc-1' }, 'sid-1').join('\n');
  ok(lines.includes('## Spawned Agent: Bob (context cleared)'), 'lines: spawned-agent heading (the skill guard keys on it)');
  ok(lines.includes('MULTITERMINAL_NAME=Bob') && lines.includes('MULTITERMINAL_DOC_ID=doc-1') && lines.includes('CLAUDE_SESSION_ID=sid-1'), 'lines: identity');
  ok(lines.includes('SendMessage (to: "Alice")'), 'lines: check in with the PM by name');
  // Ticket cc2e51ff: Owen skipped the check-in when it had no active task, and the PM read the clear's idle
  // notice as a stop. The check-in comes before any other work, and the note MT appends after the clear
  // (clear_my_context's continueWith, typed by MT) is named as the next step. Falsified: reverting the
  // step-2/step-3 wording turns both red.
  ok(lines.includes('2. Before any other work, check in with Alice'), 'lines: check-in comes before any other work (cc2e51ff)');
  ok(lines.includes('Before clearing, you left yourself this to do next:'), 'lines: names the continue note MT appends (cc2e51ff)');
  ok(lines.includes('Do NOT run /multiterminal:session-start'), 'lines: told not to run the menu');
  ok(lines.includes('get_my_active_task(agentName="Bob")'), 'lines: told to pick up its active task');
  ok(!lines.includes('AUTO-RUN'), 'lines: no AUTO-RUN');
  ok(!lines.includes('get_my_spawn_job'), 'lines: no job step when none is waiting');
  const withJob = helperClearLines('Bob', 'Alice', {}, 'sid-1', true).join('\n');
  ok(withJob.includes('get_my_spawn_job') && withJob.indexOf('get_my_spawn_job') < withJob.indexOf('get_my_active_task'),
    'lines: a job still waiting is collected first');
  // The block must survive Claude Code's ~2KB hook-output preview, even with the longest PM name
  // and the job step, leaving room for the MCP warning and the [DEBUG] line printed before it.
  const longest = helperClearLines('Bob', 'x'.repeat(200), { MULTITERMINAL_DOC_ID: 'd'.repeat(40) }, 's'.repeat(36), true).join('\n');
  ok(Buffer.byteLength(longest) <= 1700, `lines: fit the preview (${Buffer.byteLength(longest)} <= 1700 bytes)`);

  // ── helperClearPrompt: what MT types ──
  const prompt = helperClearPrompt('Alice');
  ok(prompt.includes('your PM, Alice'), 'prompt: names the PM');
  ok(!/carry on with your task/.test(prompt), 'prompt: does not tell a helper with no task to carry on');
  ok(!/[\r\n]/.test(helperClearPrompt('Al\nice')), 'prompt: one line even with a multi-line spawner');

  // ── The hook itself, as a child process behind the tripwire ──
  const HOOK = path.join(__dirname, '..', 'session-status-hook.js');
  // The tripwire records the route, not the body, so the text the helper branch asks MT to type is
  // pinned in the source: the branch must send helperClearPrompt, not the menu's "initializing...".
  const src = fs.readFileSync(HOOK, 'utf8');
  const from = src.indexOf("if (isSpawnedAgent && hookData.source === 'clear') {");
  const branch = from < 0 ? '' : src.slice(from, src.indexOf('// Skip kanban/plan context for spawned agents', from));
  ok(branch.includes('postClearInject(terminalName, sessionId, helperClearPrompt(spawnerName))'),
    'hook: the helper branch asks MT to type helperClearPrompt');
  const TRIPWIRE = path.join(__dirname, '_net-tripwire.js');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-0c7da186-'));
  const appdata = path.join(work, 'appdata');
  fs.mkdirSync(appdata);
  let n = 0;
  const runHook = (hookData, vars) => {
    const logFile = path.join(work, `tripwire-${++n}.log`);
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^MULTITERMINAL_/i.test(k) || /^CLARION_/i.test(k) || /^CLAUDE_CODE_MESSAGING_/i.test(k) || /^NODE_OPTIONS$/i.test(k)) continue;
      env[k] = v;
    }
    Object.assign(env, {
      APPDATA: appdata,
      NODE_OPTIONS: `--require "${TRIPWIRE.replace(/\\/g, '/')}"`,
      NET_TRIPWIRE_LOG: logFile,
      MULTITERMINAL_NAME: 'HelperTest',
      MULTITERMINAL_DOC_ID: 'doc-helper',
    }, vars);
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(hookData), env, cwd: work, encoding: 'utf8', timeout: 30000 });
    assert.ok(!r.error, `spawn failed: ${r.error}`);
    const trips = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    return { out: r.stdout || '', trips };
  };

  try {
    const start = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sid-helper', cwd: work };
    const clear = { ...start, source: 'clear' };

    // CONTROL: a terminal with no spawner still gets the menu on /clear, and MT is asked for a turn.
    const pmClear = runHook(clear, {});
    ok(pmClear.out.includes('AUTO-RUN SKILL'), 'control PM /clear: AUTO-RUN printed (the instrument can see it)');
    ok(pmClear.trips.includes('/api/terminals/inject'), 'control PM /clear: inject attempted');
    ok(!pmClear.out.includes('context cleared'), 'control PM /clear: no helper check-in text');

    // CONTROL: a helper's first start is unchanged (collects its job; no check-in text, no inject).
    const helperStart = runHook(start, { MULTITERMINAL_SPAWNER: 'Alice' });
    ok(helperStart.out.includes('## Spawned Agent: HelperTest'), 'control helper startup: spawned-agent branch');
    ok(!helperStart.out.includes('context cleared'), 'control helper startup: no check-in text');
    ok(!helperStart.trips.includes('/api/terminals/inject'), 'control helper startup: no inject');

    const helperClear = runHook(clear, { MULTITERMINAL_SPAWNER: 'Alice' });
    ok(!helperClear.out.includes('AUTO-RUN'), 'helper /clear: no AUTO-RUN');
    ok(helperClear.out.includes('## Spawned Agent: HelperTest (context cleared)'), 'helper /clear: check-in block printed');
    ok(helperClear.out.includes('SendMessage (to: "Alice")'), 'helper /clear: PM named');
    ok(!helperClear.out.includes('## MultiTerminal Startup Prefetch'), 'helper /clear: no prefetch block');
    ok(!helperClear.trips.includes('/api/remote-mode') && !helperClear.trips.includes('/api/tasks/active/'), 'helper /clear: no prefetch calls');
    ok(helperClear.trips.includes('/api/terminals/inject'), 'helper /clear: MT asked to give it a turn');
    ok(helperClear.trips.includes('/api/spawn/job/'), 'helper /clear: asks MT whether a job is still waiting');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  console.log(`session-status helper /clear unit: PASS (${passed} assertions)`);
})().catch((e) => {
  console.error(`session-status helper /clear unit: FAIL: ${e.message}`);
  process.exit(1);
});
