#!/usr/bin/env node
/**
 * Ticket 6f0eb09f: SessionStart posts the native messaging credentials BEFORE its direct database
 * writes.
 *
 * Vela-2, 2026-11-30: updateProfileStatus took 5.7 s and updateSessionAgentMap 5.5 s under SQLite
 * contention (hook trace STEP 1 17:31:37.8, STEP 2 17:31:43.5, STEP 3 17:31:49.0), the hook hit its
 * 10 s hooks.json limit and was killed before postSessionStartCredentials, and the pane had no native
 * route all day. Every other pane reached the post in under a second.
 *
 * The property is ordering inside one switch case, which a behavioural test of this hook (a child
 * process) cannot time reliably, so this is a scoped source pin: the SessionStart case only, whole-line
 * and trailing // comments stripped, extraction asserted non-trivial.
 *
 * FALSIFIED 2026-12-01: moving the `await postSessionStartCredentials(` line back below
 * `updateSessionAgentMap(` turns the order assertion red; deleting it turns the presence assertion red.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'session-status-hook.js'), 'utf8').replace(/\r\n/g, '\n');

const start = src.indexOf("case 'SessionStart': {");
assert.ok(start >= 0, "SessionStart case missing from session-status-hook.js");
const end = src.indexOf("case 'SessionEnd'", start);
assert.ok(end > start, 'could not find the end of the SessionStart case');
const body = src.slice(start, end)
  .split('\n')
  .filter((l) => !/^\s*\/\//.test(l))
  .map((l) => l.replace(/\s\/\/.*$/, ''))
  .join('\n');
assert.ok(body.length > 1500, `SessionStart extraction looks too short (${body.length} chars)`);

const post = body.indexOf('await postSessionStartCredentials(');
const profile = body.indexOf('updateProfileStatus(');
const map = body.indexOf('updateSessionAgentMap(');
let n = 0;
assert.ok(post >= 0, 'SessionStart must post the credentials'); n++;
assert.ok(profile >= 0 && map >= 0, 'the database writes are still there'); n++;
assert.ok(post < profile && post < map, 'the credentials post must come before the database writes'); n++;
assert.strictEqual(body.split('await postSessionStartCredentials(').length, 2, 'posted exactly once'); n++;

console.log(`session-status credentials-first unit: PASS (${n} assertions)`);
