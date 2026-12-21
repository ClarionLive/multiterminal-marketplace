#!/usr/bin/env node
/**
 * spoken-reply-hook.js — Stop leaf (dispatched, async), MultiTerminal ticket 733eeaf4.
 *
 * Hands the finished reply to MultiTerminal on this PC, which says it aloud only in a pane whose speaker button the
 * Owner turned on. Skipped in ClarionAssistant tabs, in sessions that are not an MT pane and for subagents. An older MT
 * answers 404, which is ignored. No stdout; never throws.
 */
const { isClarionEmbedded } = require('./embedded-session.js');
const { postToMt } = require('./session-compact-hook.js');

const MAX_CHARS = 200000;

async function run(hookData, deps = {}) {
  const env = deps.env || process.env;
  const data = hookData || {};
  if (data.hook_event_name !== 'Stop' || data.agent_id) return { exitCode: 0 };
  if (isClarionEmbedded(env)) return { exitCode: 0 };
  const docId = env.MULTITERMINAL_DOC_ID || '';
  const reply = data.last_assistant_message;
  if (!env.MULTITERMINAL_NAME || !docId || typeof reply !== 'string' || !reply.trim()) return { exitCode: 0 };
  // MT speaks the opening and the last question, so a very long reply keeps both ends.
  const text = reply.length <= MAX_CHARS ? reply
    : reply.slice(0, MAX_CHARS / 2) + '\n\n' + reply.slice(-MAX_CHARS / 2);
  const post = deps.post || ((b) => postToMt('/api/speech/reply', b, 2000));
  try { await post({ docId, text }); } catch { /* never fails the hook */ }
  return { exitCode: 0 };
}

module.exports = { run };
