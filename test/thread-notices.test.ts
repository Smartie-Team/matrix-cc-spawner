// What upstream's notices must do here: go to the thread the hand was spawned in, wake nobody, and be
// read from the hands' own CLAUDE_CONFIG_DIR.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LocalHost } from '../src/host.js';
import { MatrixNotifier } from '../src/notifier.js';
import { ProgressWatch } from '../src/progress.js';
import { Reaper } from '../src/reaper.js';
import { Registry, type BotEntry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { tmp, withHandPanes } from './helpers.js';

const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const RULE = '─'.repeat(80);
const BUSY = `hello\n· Cooking… (4m 12s · ↓ 8.8k tokens)\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt`;

/** `open`: its last tool call has no result yet, so the turn goes on. */
function setup(workedAgo: number, open = false) {
  const dir = tmp();
  const claudeConfigDir = join(dir, 'spawner-state', 'claude');
  const registry = new Registry(join(dir, 'registry.json'));
  const entry: BotEntry = {
    suffix: 'scout', personaName: '[cc-opus-5-6] scout', botUserId: '@cc-scout:test', tmuxSession: 'cc-scout', roomId: '!home:test', roomName: 'cc-hands',
    threadId: '$root', handDir: '/x', model: 'claude-opus-5-6', engine: 'claude', sessionId: randomUUID(), spawnedAt: ago(72 * HOUR),
    lastActivity: ago(48 * HOUR), firstPostAt: ago(71 * HOUR), status: 'alive', seedFile: '/x/seed.md',
  };
  registry.add(entry);
  const sent: { roomId: string; body: string; threadId?: string; mentions?: string[] }[] = [];
  const notifier = new MatrixNotifier({
    send: async (roomId, body, opts) => { sent.push({ roomId, body, ...opts }); return '$post'; },
    serverTime: async () => Date.now(), directRoom: async () => '!dm:test',
  });
  const tmux = withHandPanes({ hasSession: async () => true, killSession: async () => {}, capturePane: async () => BUSY }, registry) as unknown as Tmux;
  const host = new LocalHost();
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir, claudeConfigDir }, () => 'CC Spawner');
  const log = watcher.transcriptPath(entry.sessionId);
  assert.ok(log.startsWith(join(claudeConfigDir, 'projects')), log);
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, [
    { type: 'user', message: { role: 'user', content: 'clone it' } },
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    ...(open ? [] : [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }]),
  ].map((l) => `${JSON.stringify({ ...l, isSidechain: false, timestamp: ago(workedAgo) })}\n`).join(''));
  const clock = { ahead: 0 };
  const progress = new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs: 5 * 60_000, now: () => Date.now() + clock.ahead });
  const reaper = new Reaper(registry, tmux, notifier, { inactivityMs: 24 * HOUR }, async () => undefined, (e, ms) => progress.worked(e, ms));
  return { entry, sent, progress, reaper, clock };
}

test('a hand that worked without posting is kept: its log is found in claudeConfigDir', async () => {
  const s = setup(HOUR);
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  assert.deepEqual(s.sent, []);
});

test('the closing notice goes to the hand\'s thread and mentions nobody', async () => {
  const s = setup(47 * HOUR);
  await s.reaper.sweep();
  assert.equal(s.entry.endReason, 'reaped-idle');
  assert.equal(s.sent.length, 1);
  assert.deepEqual({ ...s.sent[0], body: undefined }, { roomId: '!home:test', threadId: '$root', mentions: [], body: undefined });
  assert.match(s.sent[0].body, /^💤 \*\*scout\*\* closed after .* without work\..*\n- `spawn claude-opus-5-6 name=scout`: bring it back$/);
});

test('the no-progress notice goes to the hand\'s thread, once, and mentions nobody', async () => {
  const s = setup(60_000, true);
  for (let i = 0; i < 40; i++) {
    await s.progress.sweep();
    s.clock.ahead += 20_000;
  }
  assert.equal(s.sent.length, 1);
  assert.deepEqual({ ...s.sent[0], body: undefined }, { roomId: '!home:test', threadId: '$root', mentions: [], body: undefined });
  assert.match(s.sent[0].body, /\*\*scout\*\*[\s\S]*`interrupt scout`[\s\S]*\*For people\. scout doesn't need to reply\.\*$/);
});
