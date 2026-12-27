import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions, type ActionDeps } from '../src/actions.js';
import { MatrixControl } from '../src/control.js';
import { HAND_PROCESSES_JS } from '../src/delete-hand.js';
import type { AgentHost } from '../src/host.js';
import { listTable } from '../src/list-format.js';
import { MESSAGE_BUDGET, splitContent, MatrixNotifier } from '../src/notifier.js';
import { Registry } from '../src/registry.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import { testConfig, tmp } from './helpers.js';

/** Well below Matrix's 64 KiB for one event, HTML and encryption included. */
const LIMIT = 10_000;
const PREFIX = '@tester:test ';
const RUNNING = '| Hand | Model | Home | Activity | Creator |\n| --- | --- | --- | --- | --- |';
const STOPPED = '| Hand | Model | Home | Size | Activity | Creator |\n| --- | --- | --- | --- | --- | --- |';

/** Runs one command from its Matrix message to the messages sent to Matrix. */
async function post(command: string, opts: { hands: number; dm?: boolean; stopped?: boolean; unverified?: number }) {
  const dir = tmp();
  const config = testConfig(dir);
  const registry = new Registry(join(dir, 'registry.json'));
  const names = Array.from({ length: opts.hands }, (_, i) => `hand-${String(i).padStart(3, '0')}-with-a-rather-long-descriptive-name`);
  for (const [i, name] of [...names, ...Array.from({ length: opts.unverified ?? 0 }, (_, n) => `unverified-${n}`)].entries()) {
    registry.add({
      suffix: name, personaName: name, botUserId: `@cc-${name}:test`, tmuxSession: `cc-${name}`,
      roomId: `!${i}-a-room-with-a-long-id:test`, roomName: `long home room of ${name}`,
      handDir: join(dir, name), workDir: `/work/${i}`, model: 'claude-opus-5-5', sessionId: name,
      spawnedBy: { userId: '@creator:test', username: 'Creator' }, spawnedAt: '2026-11-10T00:00:00Z', lastActivity: '2026-11-11T01:02:03Z',
      status: opts.stopped ? 'reaped' : 'alive', seedFile: 'unused',
    });
  }
  const host = {
    exec: async (_bin: string, args: string[]) => {
      if (args[1] !== HAND_PROCESSES_JS) {
        return { stdout: JSON.stringify((JSON.parse(args[2]) as string[]).map((d) => ({ bytes: Number(d.split('/')[2]) * 1_000_000, partial: false }))) };
      }
      if (args[2].includes('unverified-')) throw new Error('unavailable');
      return { stdout: 'false' };
    },
  } as unknown as AgentHost;
  const tmux = { hasSession: async () => false, otherPaneRoots: async () => [] };
  const actions = new SpawnerActions({ config, registry, host, tmux } as unknown as ActionDeps);

  const me = { userId: '@cc-spawner:test', displayName: 'CC Spawner' };
  const roomId = opts.dm ? '!dm:test' : '!home:test';
  const message: IncomingMessage = {
    channelId: `matrix:${roomId}`, messageId: '$21', roomId, sender: '@tester:test', senderName: 'Tester', timestampMs: Date.now(),
    body: opts.dm ? command : `CC Spawner: ${command}`, mentionedUserIds: opts.dm ? [] : [me.userId], isPrivate: Boolean(opts.dm), undecryptable: false, tags: [],
  };
  const sent: { roomId: string; content: string }[] = [];
  const notifier = new MatrixNotifier({
    send: async (to, content) => { sent.push({ roomId: to, content }); return `$${sent.length}`; },
    serverTime: async () => 1, directRoom: async () => '!dm:test',
  }, { one: 'hand', many: 'hands' });
  const control = new MatrixControl(me, actions, notifier, config, () => 0, () => 'cc-hands', () => undefined);
  control.onIncoming([message]);
  await control.drain();
  assert.ok(sent.every((m) => m.roomId === roomId));
  return { messages: sent.map((m) => m.content), names };
}

const handsIn = (messages: string[]) => messages.flatMap((m) => [...m.matchAll(/^\| \*\*(hand-[^*]+)\*\*.*\|$/gm)].map((r) => r[1]));

/** Each message is within the budget and has one header; a later one starts with it. */
function assertTables(messages: string[], header: string) {
  for (const [i, m] of messages.entries()) {
    assert.ok(m.length <= MESSAGE_BUDGET && MESSAGE_BUDGET < LIMIT, `message ${i}: ${m.length}`);
    assert.equal(m.split(header).length, 2, `message ${i} has one header`);
    if (i > 0) assert.ok(m.startsWith(`${header}\n| **`), `message ${i} starts with: ${m.slice(0, 80)}`);
    const table = m.slice(m.indexOf(header)).split('\n\n')[0].trimEnd();
    for (const row of table.split('\n')) assert.equal(row.split('|').length, header.split('\n')[0].split('|').length, row);
  }
}

for (const dm of [false, true]) test(`a long list is a table in every message (${dm ? 'direct chat' : 'room'})`, async () => {
  const { messages, names } = await post('list', { hands: 150, dm });
  assert.ok(messages.length > 1);
  assertTables(messages, RUNNING);
  assert.ok(messages[0].startsWith(`${dm ? '' : PREFIX}150/5 hands:\n\n${RUNNING}\n`));
  assert.deepEqual(handsIn(messages), names);
  assert.equal(messages.join('\n').split('150/5 hands:').length, 2);
  assert.equal(messages.join('\n').split(PREFIX).length, dm ? 1 : 2);
});

test('a long stopped list by size keeps its order, and its failures appear once after the table', async () => {
  const { messages, names } = await post('list stopped by size', { hands: 150, stopped: true, unverified: 2 });
  assert.ok(messages.length > 1);
  assertTables(messages, STOPPED);
  assert.deepEqual(handsIn(messages), names.reverse());
  assert.equal(messages.join('\n').split('150 stopped hand(s):').length, 2);
  assert.match(messages.at(-1)!, /\|\n\n\* Could not verify stopped hand \*\*unverified-0\*\*.*\n\* Could not verify stopped hand \*\*unverified-1\*\*.*$/);
  assert.equal(messages.join('\n').split('Could not verify').length, 3);
});

const row = (name: string) => [`**${name}**`, 'opus', '#**hands>topic**', 'just now', 'Creator'];
const rows = Array.from({ length: 200 }, (_, i) => row(`hand-${i}`));

test('a table list is left alone up to the limit and divided one character past it', () => {
  const build = (length: number) => {
    const list = (pad: number) => `${PREFIX}list:\n` + listTable(false, [...rows.slice(0, 100), row('hand-last' + 'x'.repeat(pad))]);
    return list(length - list(0).length);
  };
  for (const length of [MESSAGE_BUDGET - 1, MESSAGE_BUDGET]) assert.deepEqual(splitContent(build(length)), [build(length)]);
  // Past the limit by its closing blank line only, then by its last row.
  assert.deepEqual(splitContent(build(MESSAGE_BUDGET + 1)).map((m) => m.trimEnd()), [build(MESSAGE_BUDGET + 1).trimEnd()]);
  const over = splitContent(build(MESSAGE_BUDGET + 3));
  assert.equal(over.length, 2);
  assertTables(over, RUNNING);
  assert.equal(handsIn(over).length, 101);
});

test('wherever the limit falls, a table is divided between rows and never leaves a header without one', () => {
  const before = 'before the table\n';
  const after = '* first line after\n* second line after';
  const whole = before + listTable(false, rows.slice(0, 12)) + after;
  for (let limit = 160; limit <= whole.length; limit++) {
    const messages = splitContent(whole, limit);
    assert.ok(messages.every((m) => m.length <= limit && m.trim()), `limit ${limit}`);
    assert.deepEqual(handsIn(messages), rows.slice(0, 12).map((r) => r[0].slice(2, -2)), `limit ${limit}`);
    for (const m of messages) {
      const header = m.indexOf(RUNNING);
      assert.equal(header >= 0, handsIn([m]).length > 0, `limit ${limit}: ${m}`);
      if (header >= 0) assert.ok(m.slice(header).startsWith(`${RUNNING}\n| **`), `limit ${limit}: ${m}`);
    }
    for (const line of [before.trim(), ...after.split('\n')]) assert.equal(messages.join('\n').split(line).length, 2, `limit ${limit}`);
  }
});
