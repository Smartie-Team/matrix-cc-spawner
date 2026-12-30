// A hand's home: its room (as always) or one thread — what reaches it, how it is set, and that it lasts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import type { Where } from '../src/auth.js';
import { CodexWake } from '../src/codex-wake.js';
import { parseCommand } from '../src/commands.js';
import { LocalHost } from '../src/host.js';
import type { ClaudeLauncher } from '../src/launcher.js';
import type { IncomingMessage } from '../src/mcpl-client.js';
import type { Provisioner } from '../src/provision.js';
import { inHome, Registry, type BotEntry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { fakeProvisioner, testConfig, tmp, withHandPanes } from './helpers.js';

const ROOM = '!home:test';
const HAND = '@cc-cx-scout:test';
const main: Where = { kind: 'room', roomId: ROOM, roomName: 'cc-hands' };
const inThread = (threadId: string, roomId = ROOM): Where => ({ kind: 'room', roomId, roomName: roomId === ROOM ? 'cc-hands' : 'elsewhere', threadId, threadName: `name of ${threadId}` });

// ── routing: the hands the spawner wakes (Codex, agy) ──

let at = 0;
const mention = (messageId: string, threadId?: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channelId: '', messageId, roomId: ROOM, sender: '@mk:test', senderName: 'Misha', body: messageId, mentionedUserIds: [HAND],
  timestampMs: ++at, isPrivate: false, undecryptable: false, tags: [], ...(threadId ? { threadId } : {}), ...extra,
});
/** The main timeline, the home thread's root and replies, another thread, another room, and an unaddressed reply. */
const traffic = () => [
  mention('$main'), mention('$root'), mention('$reply', '$root'), mention('$otherRoot'), mention('$otherReply', '$otherRoot'),
  mention('$away', '$root', { roomId: '!away:test' }), mention('$chatter', '$root', { mentionedUserIds: [] }), mention('$last', '$root'),
];
async function woken(engine: 'codex' | 'agy', patch: Partial<BotEntry>): Promise<string[]> {
  const e = { engine, status: 'alive', roomId: ROOM, roomName: 'cc-hands', botUserId: HAND, sessionId: 'id', suffix: 'scout', ...patch } as BotEntry;
  const got: string[] = [];
  const wake = new CodexWake({ alive: () => [e] } as unknown as Registry, { async postHome() { return 1; }, async reply() {}, async dm() {} },
    () => 'scout', async (_e, text) => { got.push(text.split('\n')[1]); }, async () => {}, Date.now, engine);
  for (const m of traffic()) wake.onMessage(m);
  await wake.drain();
  return got;
}

for (const engine of ['codex', 'agy'] as const) {
  test(`${engine}: a home room is woken from anywhere in it, also when only its notices have a thread, and for old records`, async () => {
    const all = ['$main', '$root', '$reply', '$otherRoot', '$otherReply', '$last'];
    for (const patch of [{}, { threadId: '$root' }, { home: 'room' }, { home: 'room', threadId: '$root' }] as const) assert.deepEqual(await woken(engine, patch), all, JSON.stringify(patch));
  });

  test(`${engine}: a home thread is woken by its root and replies only`, async () => {
    assert.deepEqual(await woken(engine, { home: 'thread', threadId: '$root' }), ['$root', '$reply', '$last']);
  });
}

test('the rest of the room takes no place in a home thread\'s wake queue', async () => {
  const e = { engine: 'codex', status: 'alive', roomId: ROOM, roomName: 'r', botUserId: HAND, sessionId: 'id', home: 'thread', threadId: '$root' } as BotEntry;
  const got: string[] = [];
  const wake = new CodexWake({ alive: () => [e] } as unknown as Registry, { async postHome() { return 1; }, async reply() {}, async dm() {} },
    () => undefined, async (_e, text) => { got.push(text.split('\n')[1]); }, async () => {});
  wake.onMessage(mention('$first', '$root'));
  for (let i = 0; i < 50; i++) wake.onMessage(mention(`$noise${i}`));
  await wake.drain();
  assert.deepEqual(got, ['$first']);
});

test('inHome: a thread home without a thread on record falls back to the room', () => {
  assert.ok(inHome({ roomId: ROOM, home: 'thread' }, { roomId: ROOM, messageId: '$x' }));
});

// ── the setting ──

function fixture() {
  const dir = tmp();
  const config = testConfig(dir, { allowedUsers: ['@mk:test', '@two:test'], allowedRooms: ['*'], creatorOnlyControls: true });
  const file = join(dir, 'registry.json');
  const registry = new Registry(file);
  const host = new LocalHost();
  const state = { running: false, failWrite: false };
  const write = host.writeFile.bind(host);
  host.writeFile = async (...args) => { if (state.failWrite) throw new Error('disk full'); return write(...args); };
  const tmux = withHandPanes({ async hasSession() { return state.running; }, async killSession() { state.running = false; }, async capturePane() { return ''; } }, registry) as unknown as Tmux;
  const notifier = { async postHome() { return 1; }, async reply() {}, async dm() {} };
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, config, () => 'spawner');
  const launcher = { async launch() { state.running = true; return {}; } } as unknown as ClaudeLauncher;
  const actions = new SpawnerActions({ config, registry, host, tmux, launcher, notifier, watcher, provisioner: fakeProvisioner() as unknown as Provisioner, realm: 'test', codexBoundary: async () => 0 });
  const run = async (body: string, where: Where = main, userId = '@mk:test') =>
    (await actions.run({ body, cmd: parseCommand(body), where, invoker: { kind: 'user', userId, name: userId } })).content;
  const now = () => registry.currentHands()[0];
  const saved = () => { const r = new Registry(file); r.load(); return r.currentHands()[0]; };
  const bridge = () => JSON.parse(readFileSync(join(now().handDir, 'mcpl-bridge.json'), 'utf8')).servers.matrix as { openChannels: string[]; openChannelsOnly?: boolean; transport: { env: Record<string, string> } };
  const seed = () => readFileSync(now().seedFile, 'utf8');
  /** Its conversation exists, so a revival resumes it. */
  const talked = () => { const t = watcher.transcriptPath(now().sessionId, now().workDir); mkdirSync(dirname(t), { recursive: true }); writeFileSync(t, '{}\n'); };
  return { config, registry, file, state, run, now, saved, bridge, seed, talked };
}
const threadOnly = { openChannels: ['matrix:!home:test/thread:$root'], openChannelsOnly: true };
const wholeRoom = { openChannels: ['matrix:!home:test'], openChannelsOnly: undefined };
const channels = (f: ReturnType<typeof fixture>) => { const { openChannels, openChannelsOnly } = f.bridge(); return { openChannels, openChannelsOnly }; };

test('spawned in a thread, that thread is its home; in the main timeline, the room', async () => {
  const f = fixture();
  assert.match(await f.run('spawn opus-5-6 name=scout', inThread('$root')), /› \[thread\]\(https:\/\/matrix\.to\/#\/!home%3Atest\/%24root\)[\s\S]*Only its home thread reaches it by itself; `home scout room`/);
  assert.deepEqual([f.saved().home, f.saved().threadId], ['thread', '$root']);
  assert.deepEqual(channels(f), threadOnly);
  assert.equal(f.bridge().transport.env.MATRIX_MCPL_ONLY_ROOMS, ROOM);
  assert.match(f.seed(), /Your home is one thread of the room "cc-hands" \(!home:test\): "name of \$root", thread_id "\$root"\. Only messages in that thread reach you/);
  assert.match(f.seed(), /matrix_read_room_recent/, 'it is told how to read the rest');

  const g = fixture();
  assert.doesNotMatch(await g.run('spawn opus-5-6 name=scout'), /home thread/);
  assert.equal(g.saved().home, 'room'); assert.deepEqual(channels(g), wholeRoom);
  assert.match(g.seed(), /Your home is the room "cc-hands"/);
});

test('spawn home=: room in a thread hears the room, thread outside one is refused before anything is made', async () => {
  const f = fixture();
  assert.match(await f.run('spawn opus-5-6 name=scout home=thread'), /works only in a thread.*Nothing was started/);
  assert.equal(f.registry.all().length, 0);
  await f.run('spawn opus-5-6 name=scout home=room', inThread('$root'));
  assert.deepEqual([f.saved().home, f.saved().threadId], ['room', '$root'], 'its notices still go to the thread');
  assert.deepEqual(channels(f), wholeRoom);
});

test('home <name> thread|room changes a running Claude hand\'s bridge and lasts; list shows it', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout');
  assert.match(await f.run('home scout thread', inThread('$root')), /is now this thread.*mentions included.*`home scout room` undoes/);
  assert.deepEqual([f.saved().home, f.saved().threadId], ['thread', '$root']); assert.deepEqual(channels(f), threadOnly);
  assert.match(await f.run('list'), /\[cc-hands\]\(\S+\) › \[thread\]\(\S+%24root\)/);
  assert.match(await f.run('home scout thread', inThread('$root')), /already this thread/);
  await f.run('home scout thread', inThread('$two'));
  assert.equal(f.saved().threadId, '$two'); assert.deepEqual(f.bridge().openChannels, ['matrix:!home:test/thread:$two']);
  assert.match(await f.run('home scout room', inThread('$two')), /is now the whole room/);
  assert.equal(f.saved().home, 'room'); assert.deepEqual(channels(f), wholeRoom);
  assert.doesNotMatch(await f.run('list'), /\[thread\]/);
  assert.match(await f.run('home scout room'), /already the whole room/);
});

test('home: bad input, other rooms, direct chats and other people are refused; nothing changes', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout');
  const before = readFileSync(f.file, 'utf8');
  for (const body of ['home', 'home scout', 'home scout channel', 'home scout threads']) assert.match(await f.run(body, inThread('$root')), /home needs a hand and thread or room.*`help home`/, body);
  assert.match(await f.run('home scout thread please', inThread('$root')), /unexpected text/);
  assert.match(await f.run('spawn opus-5-6 name=two home=here', inThread('$root')), /home must be thread or room/);
  assert.match(await f.run('home nobody thread', inThread('$root')), /No hand matches/);
  assert.match(await f.run('home scout thread'), /works only in a thread.*Nothing was changed/);
  assert.match(await f.run('home scout thread', { kind: 'dm', roomId: '!dm:test', userIds: ['@mk:test'], threadId: '$dm' }), /works only in a thread/);
  assert.match(await f.run('home scout thread', inThread('$root', '!away:test')), /in another room.*Nothing was changed/);
  assert.match(await f.run('home scout thread', inThread('$root'), '@two:test'), /Only this hand's creator/);
  f.state.failWrite = true;
  assert.match(await f.run('home scout thread', inThread('$root')), /unchanged on record/);
  assert.equal(readFileSync(f.file, 'utf8'), before); assert.deepEqual(channels(f), wholeRoom);
});

test('a home thread survives stop and coming back; from another thread it moves there, home=room frees it', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout', inThread('$root')); f.talked();
  await f.run('stop scout');
  assert.match(await f.run('spawn opus-5-6 name=scout'), /Revived/);
  assert.deepEqual([f.saved().home, f.saved().threadId], ['thread', '$root'], 'from the main timeline of the same room it keeps its thread');
  assert.deepEqual(channels(f), threadOnly); assert.match(f.seed(), /You're back[\s\S]*Your home is one thread/);
  await f.run('stop scout'); await f.run('spawn opus-5-6 name=scout', inThread('$two'));
  assert.deepEqual([f.saved().home, f.saved().threadId], ['thread', '$two']);
  await f.run('stop scout'); await f.run('spawn opus-5-6 name=scout home=room');
  assert.equal(f.saved().home, 'room'); assert.deepEqual(channels(f), wholeRoom);
});

test('a stopped hand can be given a home; it takes effect when it comes back', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout'); f.talked(); await f.run('stop scout');
  assert.match(await f.run('home scout thread', inThread('$root')), /is now this thread/);
  await f.run('spawn opus-5-6 name=scout');
  assert.deepEqual([f.saved().home, f.saved().threadId], ['thread', '$root']); assert.deepEqual(channels(f), threadOnly);
});

test('a record without the field behaves as before: revived from a thread it hears the room', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout'); f.talked(); await f.run('stop scout');
  const old = JSON.parse(readFileSync(f.file, 'utf8')) as BotEntry[];
  for (const e of old) delete e.home;
  writeFileSync(f.file, JSON.stringify(old)); f.registry.load();
  assert.ok(!('home' in f.now()) && existsSync(f.now().handDir));
  assert.doesNotMatch(await f.run('list stopped'), /\[thread\]/);
  await f.run('spawn opus-5-6 name=scout', inThread('$root'));
  assert.deepEqual([f.saved().home, f.saved().threadId], ['room', '$root']); assert.deepEqual(channels(f), wholeRoom);
  assert.match(f.seed(), /called from the thread "name of \$root" there/);
});

test('someone else may not move a hand\'s home by reviving it', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout', inThread('$root')); f.talked(); await f.run('stop scout');
  for (const [body, where] of [['spawn opus-5-6 name=scout', inThread('$two')], ['spawn opus-5-6 name=scout home=room', main]] as const) {
    assert.match(await f.run(body, where, '@two:test'), /Only this hand's creator/);
  }
  assert.match(await f.run('spawn opus-5-6 name=scout', main, '@two:test'), /Revived/, 'reviving it as it is stays open to all');
});

test('a home change reaches a Codex hand at once: the wake queue reads the record', async () => {
  const f = fixture();
  await f.run('spawn opus-5-6 name=scout');
  f.registry.update(f.now(), { engine: 'codex', botUserId: HAND, model: 'gpt-6.2-sol' });
  const got: string[] = [];
  const wake = new CodexWake(f.registry, { async postHome() { return 1; }, async reply() {}, async dm() {} }, () => undefined, async (_e, text) => { got.push(text.split('\n')[1]); }, async () => {});
  wake.onMessage(mention('$before')); await wake.drain();
  await f.run('home scout thread', inThread('$root'));
  for (const m of traffic()) wake.onMessage(m);
  await wake.drain();
  assert.deepEqual(got, ['$before', '$root', '$reply', '$last']);
  assert.deepEqual(channels(f), wholeRoom, 'no bridge config is written for a hand without a bridge');
});
