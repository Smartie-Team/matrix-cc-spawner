import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AbsentMentions } from '../src/absent.js';
import type { SpawnerActions } from '../src/actions.js';
import { MatrixControl } from '../src/control.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import { MatrixNotifier } from '../src/notifier.js';
import type { BotEntry } from '../src/registry.js';
import { testConfig, tmp } from './helpers.js';

const ME = { userId: '@cc-spawner:test', displayName: 'CC Spawner' };
const HOME = '!home:test';
const OTHER = '!other:test';
const SCOUT = '@cc-scout:test';
const PRS = '@cc-update-prs:test';

/** The real control loop and notifier over fake Matrix rooms. scout lives in a thread of HOME; update-prs in a secret room. */
function harness(opts: { listeningSince?: number; allowedRooms?: string[] } = {}) {
  const rooms: Record<string, string[] | Error> = { [SCOUT]: [HOME], [PRS]: ['!secret:test'] };
  const posts: { roomId: string; body: string; threadId?: string; mentions?: string[] }[] = [];
  const clock = { now: 0, joinMeanwhile: () => {} };
  const notifier = new MatrixNotifier({
    send: async (roomId, body, o) => { posts.push({ roomId, body, ...o }); return '$notice'; },
    serverTime: async () => 1,
    directRoom: async () => '!dm:test',
  });
  const hands = [{ botUserId: SCOUT, roomId: HOME, threadId: '$born' }, { botUserId: PRS, roomId: '!secret:test' }, { botUserId: '' }] as BotEntry[];
  const absent = new AbsentMentions({ currentHands: () => hands }, notifier, async (id) => {
    const joined = rooms[id];
    if (joined instanceof Error) throw joined;
    return [...joined];
  }, async () => clock.joinMeanwhile(), () => clock.now);
  const commands: string[] = [];
  const actions = { run: async ({ body }: { body: string }) => { commands.push(body); return { content: 'done' }; }, isHand: () => false, noteActivity: () => {} } as unknown as SpawnerActions;
  const control = new MatrixControl(ME, actions, notifier, testConfig(tmp(), { allowedRooms: opts.allowedRooms ?? ['*'] }),
    () => opts.listeningSince ?? 0, () => 'room', () => undefined, undefined, absent);
  const say = async (roomId: string, mentionedUserIds: string[] | undefined, extra: Partial<IncomingMessage> = {}) => {
    posts.length = 0;
    control.onIncoming([{ channelId: '', messageId: '$m', roomId, sender: '@tester:test', senderName: 'Tester', body: 'hi', mentionedUserIds,
      timestampMs: 10_000, isPrivate: false, undecryptable: false, tags: [], ...extra }]);
    await control.drain();
    await absent.drain();
    return posts.map((p) => p.body);
  };
  return { rooms, posts, clock, commands, hands, say };
}

const NOTICE = '@cc-update-prs не в цій кімнаті, повідомлення до нього не дійде.';

test('a mention of a bot that is not in the room: one notice in the same thread, no mentions, no other room named', async () => {
  const { say, posts } = harness();
  assert.deepEqual(await say(OTHER, [PRS], { threadId: '$t' }), [NOTICE]);
  assert.deepEqual(posts, [{ roomId: OTHER, body: NOTICE, threadId: '$t', mentions: [] }]);
  assert.deepEqual(await say(OTHER, [PRS]), [NOTICE], 'the main timeline is another place');
  assert.equal(posts[0].threadId, undefined);
  assert.deepEqual(await say(OTHER, [SCOUT, PRS], { threadId: '$u' }), ['@cc-scout, @cc-update-prs не в цій кімнаті, повідомлення до них не дійде.']);
});

test('a bot hears every thread of its room, whichever it was spawned in', async () => {
  const { say } = harness();
  for (const threadId of [undefined, '$born', '$another']) assert.deepEqual(await say(HOME, [SCOUT], { threadId }), []);
  assert.deepEqual(await say(HOME, [SCOUT, PRS]), [NOTICE], 'only the absent one is named');
});

test('no claim about a bot that is being started here, joins in time or whose rooms cannot be read', async () => {
  const { say, rooms, clock, hands } = harness();
  hands[1] = { ...hands[1], status: 'provisioning', roomId: OTHER };
  assert.deepEqual(await say(OTHER, [PRS]), [], 'it is being started here');
  assert.deepEqual(await say(HOME, [PRS]), [NOTICE], 'but not in this one');
  hands[1].status = 'alive';
  clock.joinMeanwhile = () => { rooms[PRS] = [OTHER]; };
  assert.deepEqual(await say(OTHER, [PRS]), []);
  clock.joinMeanwhile = () => {};
  rooms[PRS] = new Error('HTTP 502');
  assert.deepEqual(await say(OTHER, [PRS]), []);
  rooms[PRS] = [];
  assert.deepEqual(await say(OTHER, [PRS]), [NOTICE], 'the earlier checks do not silence it');
});

test('repeats in one place stay quiet for ten minutes', async () => {
  const { say, clock } = harness();
  assert.equal((await say(OTHER, [PRS])).length, 1);
  clock.now = 9 * 60_000;
  assert.equal((await say(OTHER, [PRS], { sender: '@cc-scout:test' })).length, 0);
  clock.now = 10 * 60_000;
  assert.equal((await say(OTHER, [PRS])).length, 1);
});

test('only explicit mentions of our own bots count', async () => {
  const { say } = harness();
  assert.deepEqual(await say(OTHER, ['@glassy:test', '@tester2:test', ME.userId]), []);
  assert.deepEqual(await say(OTHER, [], { body: `ask ${PRS}` }), [], 'the client says it mentions nobody');
  assert.deepEqual(await say(OTHER, undefined, { body: 'ask update-prs' }), []);
  assert.deepEqual(await say(OTHER, undefined, { body: `ask ${PRS}.` }), [NOTICE], 'a client without m.mentions: the full id');
});

test('commands, direct chats, edits, unreadable, own and old messages and other rooms get none', async () => {
  const { say, commands } = harness();
  assert.deepEqual(await say(OTHER, [ME.userId, PRS], { body: `@cc-spawner:test stop ${PRS}` }), ['@tester:test done']);
  assert.equal(commands.length, 1);
  assert.deepEqual(await say('!dm:test', [PRS], { isPrivate: true, body: 'stop' }), ['done']);
  for (const extra of [{ editOf: '$old' }, { undecryptable: true }, { sender: ME.userId }]) assert.deepEqual(await say(OTHER, [PRS], extra), []);
  assert.deepEqual(await harness({ listeningSince: 60_000 }).say(OTHER, [PRS]), []);
  assert.deepEqual(await harness({ allowedRooms: [HOME] }).say(OTHER, [PRS]), []);
});
