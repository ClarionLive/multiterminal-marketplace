#!/usr/bin/env node
/**
 * Unit test for spoken-reply-hook (MultiTerminal ticket 733eeaf4). A spy replaces the POST, so nothing reaches :5050.
 * The Stop event's shape was captured from Claude Code 2.1.352.
 */
const assert = require('assert');
const { run } = require('../spoken-reply-hook.js');
const { TABLE } = require('../dispatch-hook.js');

const PANE = { MULTITERMINAL_NAME: 'Alice', MULTITERMINAL_DOC_ID: 'doc1' };
const STOP = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'The probe works. Shall I go on?' };

async function posted(data, env, post) {
  const bodies = [];
  const result = await run(data, { env, post: post || (async (b) => { bodies.push(b); return 204; }) });
  assert.deepStrictEqual(result, { exitCode: 0 }, 'no stdout and never a failure');
  return bodies;
}

(async () => {
  assert.deepStrictEqual(await posted(STOP, PANE), [{ docId: 'doc1', text: STOP.last_assistant_message }]);

  for (const [why, data, env] of [
    ['another event', { ...STOP, hook_event_name: 'SubagentStop' }, PANE],
    ['a subagent', { ...STOP, agent_id: 'a1' }, PANE],
    ['no text', { hook_event_name: 'Stop' }, PANE],
    ['blank text', { ...STOP, last_assistant_message: ' \n' }, PANE],
    ['text that is not a string', { ...STOP, last_assistant_message: { a: 1 } }, PANE],
    ['no event', null, PANE],
    ['a session outside MT', STOP, {}],
    ['no pane id', STOP, { MULTITERMINAL_NAME: 'Alice' }],
    ['a ClarionAssistant tab', STOP, { ...PANE, CLARION_ASSISTANT_EMBEDDED: '1' }],
  ]) assert.deepStrictEqual(await posted(data, env), [], why + ' sends nothing');

  const [long] = await posted({ ...STOP, last_assistant_message: 'START' + 'x'.repeat(500000) + 'END?' }, PANE);
  assert.ok(long.text.startsWith('START') && long.text.endsWith('END?') && long.text.length < 200010, 'a long reply keeps both ends');

  await posted(STOP, PANE, async () => { throw new Error('MT is closed'); });

  const leaf = TABLE.Stop.find((l) => l.name === 'spoken-reply-hook');
  assert.ok(leaf && leaf.mod === './spoken-reply-hook.js' && leaf.head === 'async' && !leaf.matcher, 'routed on Stop, in the background');

  console.log('PASS unit-spoken-reply');
})().catch((e) => { console.error(e); process.exit(1); });
