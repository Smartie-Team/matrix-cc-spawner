import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LocalHost, SudoHost } from '../src/host.js';
import { ProgressWatch } from '../src/progress.js';
import { Provisioner } from '../src/provision.js';
import { Reaper } from '../src/reaper.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { ZulipClient } from '../src/zulip.js';
import { integrationTest, tmp, withHandPanes } from './helpers.js';

const HOUR = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
function hand(over: Partial<BotEntry> = {}): BotEntry {
  return {
    suffix: 'scout', personaName: '[cc-opus-5-5] scout', botUserId: 100, botEmail: 'scout-bot@example.org', tmuxSession: 'cc-scout',
    streamName: 'cc-hands', streamId: 7, topic: 't', handDir: '/x', model: 'claude-opus-5-5', engine: 'claude', sessionId: randomUUID(),
    spawnedAt: ago(72 * HOUR), lastActivity: ago(48 * HOUR), firstPostAt: ago(71 * HOUR), status: 'alive', seedFile: '/x/seed.md', ...over,
  };
}

/** A file last written `hours` ago. */
function write(path: string, hours: number, text = '{}\n'): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, new Date(), new Date(Date.now() - hours * HOUR));
}

/** Where the CLIs keep the logs of a session, below the hands' HOME (Claude Code 2.1.355, Codex 0.177.3). */
const rollout = (dir: string, id: string) => join(dir, '.codex/sessions/2026/12/23', `rollout-2026-12-23T15-00-00-${id}.jsonl`);

function setup(over: Partial<BotEntry> = {}, lastPost: () => Promise<number | undefined> = async () => undefined, host = new LocalHost() as LocalHost | SudoHost) {
  const dir = tmp();
  const registry = new Registry(join(dir, 'registry.json'));
  const entry = hand(over);
  registry.add(entry);
  const events: string[] = [];
  const state = { screen: '', killFails: false };
  const tmux = withHandPanes({ hasSession: async () => true, capturePane: async () => state.screen, killSession: async () => {
    if (state.killFails) throw new Error('still there');
    events.push('killed');
  } }, registry) as unknown as Tmux;
  const notifier = { postHome: async (_e: unknown, text: string) => { events.push(text); return 1; }, reply: async () => {}, dm: async () => {} };
  const watch = () => new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir }, () => 'spawner');
  const watcher = watch();
  const progress = new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs: 0 });
  const reaper = new Reaper(registry, tmux, notifier, { inactivityMs: 24 * HOUR }, lastPost, (e, ms) => progress.worked(e, ms));
  const log = entry.engine === 'codex' ? rollout(dir, entry.sessionId) : watcher.transcriptPath(entry.sessionId);
  write(log, 48);
  return { dir, registry, entry, events, state, reaper, log, watch };
}

/** What a sweep writes to the spawner's log. */
async function logged(run: () => Promise<void>): Promise<string> {
  const out: string[] = [];
  const { log } = console;
  console.log = (line: string) => { out.push(line); };
  try {
    await run();
  } finally {
    console.log = log;
  }
  return out.join('\n');
}

const child = (parent: string) => `${JSON.stringify({ type: 'session_meta', payload: { session_id: parent, id: randomUUID(), parent_thread_id: parent } })}\n`;
type Hand = ReturnType<typeof setup>;
for (const [name, file, text] of [
  ['its rollout', (s: Hand) => s.log],
  ['a subagent', (s: Hand) => rollout(s.dir, randomUUID()), (s: Hand) => child(s.entry.sessionId)],
] as [string, (s: Hand) => string, ((s: Hand) => string)?][]) test(`idle: a Codex hand is left open while its log is written — ${name}; closed after 24 h of silence`, async () => {
  const s = setup({ engine: 'codex' });
  const path = file(s);
  write(path, 23, text?.(s));
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  assert.deepEqual(s.events, []);
  write(path, 25, text?.(s));
  await s.reaper.sweep();
  assert.equal(s.entry.endReason, 'reaped-idle');
});

// Lines as Claude Code 2.1.355 writes them; the channel's as seen on the machine that runs the hands.
const channel = (id: string, by: string, text: string) => `<channel source="plugin:mcpl-bridge:mcpl" server="zulip" kind="channel-message" channel_id="zulip:general" channel="#general" message_id="${id}" ${by} ts="2026-12-25T10:00:00.000Z">\n${text}\n</channel>`;
const NOTICE = channel('system:zulip:degraded:1798155575624', 'author="zulip connection" author_id="system"', 'The connection to Zulip dropped.');
const BACK = channel('system:zulip:recovered:1798155585624', 'author="zulip connection" author_id="system"', 'The connection to Zulip is back.');
const MENTION = channel('23306', 'author="Ada Example" author_id="9" tags="chat:mention"', `What is this? ${NOTICE}`);
const at = (hours: number, line: object) => ({ ...line, timestamp: ago(hours * HOUR) });
const said = (content: unknown, origin = 'channel') => ({ type: 'user', isMeta: true, origin: { kind: origin }, message: { role: 'user', content } });
const queued = (prompt: unknown) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt' } });
const enqueue = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });
const words = { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Noted.' }] } };
const call = (id: string, name = 'Bash') => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: {} }] } });
const result = (id: string, content: unknown = 'ok') => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const jsonl = (all: object[]) => all.map((l) => `${JSON.stringify(l)}\n`).join('');
/** A turn that ended long ago. */
const OLD = [at(50, said('Do it', 'human')), at(49, call('t0')), at(49, result('t0')), at(49, words)];
const side = (all: object[]) => all.map((l) => ({ ...l, isSidechain: true }));

async function claudeStays(log: object[], over: Partial<BotEntry> = {}): Promise<boolean> {
  const s = setup(over);
  write(s.log, 0, jsonl(log)); // its file's time is always fresh
  await s.reaper.sweep();
  return s.entry.status === 'alive';
}

for (const [name, log, stays] of [
  ['nothing but a fresh file', [], false],
  ['notices, answered in words', [at(3, said(NOTICE)), at(3, words), at(2, said(BACK)), at(2, words)], false],
  ['notices in blocks, and two in one text', [at(3, said([{ type: 'text', text: NOTICE }])), at(2, said(`${NOTICE}\n${BACK}`)), at(2, words)], false],
  ['notices that came during a turn', [at(3, enqueue(NOTICE)), at(3, queued(NOTICE)), at(3, words)], false],
  ['a mention, nothing after it yet', [at(1, said(MENTION))], true],
  ['a mention that quotes a notice, and one that came with a notice', [at(1, said(`${NOTICE}\n${MENTION}`))], true],
  ['a mention during a turn', [at(3, said(NOTICE)), at(2, queued(MENTION)), at(2, words)], true],
  ['the same, in blocks', [at(2, queued([{ type: 'text', text: MENTION }])), at(2, words)], true],
  ['a mention that waits', [at(3, said(NOTICE)), at(2, enqueue(MENTION))], true],
  ['a picture', [at(2, said([{ type: 'image', source: {} }])), at(2, words)], true],
  ['a task that ended', [at(2, said('<task-notification>\n<task-id>b1</task-id>', 'task')), at(2, words)], true],
  ['a mention two days ago', [at(48, said(MENTION)), at(47, words)], false],
  ['a notice that made it call a tool', [at(3, said(NOTICE)), at(3, call('t1')), at(3, result('t1')), at(3, words)], true],
  ['a result of a call from before', [at(30, call('t1')), at(2, result('t1'))], true],
  ['a call open for 30 h', [at(30, call('t1')), at(2, enqueue(NOTICE))], true],
  ['one of two calls open for 30 h', [at(30, call('t1')), at(30, call('t2')), at(29, result('t2')), at(29, said('text of a skill', 'skill'))], true],
  ['a call that was open when the turn was interrupted', [at(30, call('t1')), at(29, said([{ type: 'text', text: '[Request interrupted by user]' }], 'human'))], false],
] as [string, object[], boolean][]) test(`idle: a Claude hand ${stays ? 'stays' : 'is closed'} — ${name}`, async () => {
  assert.equal(await claudeStays([...OLD, ...log]), stays);
});

test('idle: a call left open by an earlier launch does not keep a Claude hand', async () => {
  assert.equal(await claudeStays([...OLD, at(47, call('t1'))], { spawnedAt: ago(40 * HOUR), lastActivity: ago(40 * HOUR) }), false);
});

test('idle: a long Claude log is read from its end, as far back as it takes', async () => {
  const bulk = (hours: number) => at(hours, { type: 'attachment', attachment: { type: 'prompt_snapshot', text: 'x'.repeat(700_000) } });
  const reads: number[] = [];
  class Counting extends LocalHost {
    override async readFrom(path: string, offset: number) {
      const chunk = await super.readFrom(path, offset);
      reads.push(chunk.length);
      return chunk;
    }
  }
  for (const [log, stays] of [
    [[...Array(8).fill(bulk(60)), ...OLD, at(2, said(NOTICE)), at(2, words)], false],
    [[...OLD, at(20, said(MENTION)), bulk(2), at(2, words)], true],
    [[...OLD, at(30, call('t1')), at(30, call('t2')), at(30, result('t2', 'x'.repeat(3_000_000))), at(29, said('text of a skill', 'skill'))], true],
  ] as [object[], boolean][]) {
    const s = setup({}, undefined, new Counting());
    reads.length = 0;
    write(s.log, 0, jsonl(log));
    await s.reaper.sweep();
    assert.equal(s.entry.status === 'alive', stays);
    if (!stays) assert.deepEqual(reads, [256 * 1024, 256 * 1024], 'an idle hand costs one short read, and one more for its notice');
  }
});

const inSubagent = (s: Hand) => s.log.replace('.jsonl', '/subagents/agent-a1.jsonl');
for (const [name, file] of [
  ['a subagent', inSubagent],
  ['a workflow', (s: Hand) => s.log.replace('.jsonl', '/subagents/workflows/wf_1/agent-a1.jsonl')],
  ['a session begun by /clear', (s: Hand) => join(dirname(s.log), `${randomUUID()}.jsonl`)],
  ['a subagent of that', (s: Hand) => join(dirname(s.log), randomUUID(), 'subagents/agent-a1.jsonl')],
  ['a session begun by /clear, now in a git worktree', (s: Hand) => join(`${dirname(s.log)}-repo--claude-worktrees-probe`, `${randomUUID()}.jsonl`)],
] as [string, (s: Hand) => string][]) test(`idle: the work of ${name} keeps a Claude hand`, async () => {
  for (const [log, stays] of [
    [[at(23, call('t1')), at(23, result('t1')), at(23, words)], true],
    [[at(30, call('t1'))], true],
    [[at(25, call('t1')), at(25, result('t1')), at(25, words)], false],
  ] as [object[], boolean][]) {
    const s = setup();
    const path = file(s);
    write(path, 0, jsonl(path.includes('/subagents/') ? side(log) : log));
    await s.reaper.sweep();
    assert.equal(s.entry.status === 'alive', stays);
  }
});

for (const goesOn of [false, true]) test(`idle: a subagent that ran during /clear has a log in two halves; ${goesOn ? 'a call open at the end keeps the hand' : 'the call the first ends with does not keep the hand'}`, async () => {
  for (const [first, second] of [[0, 40], [40, 0]]) { // their files' times say nothing
    const s = setup();
    const id = randomUUID();
    write(inSubagent(s), first, jsonl(side([at(40, call('t1'))])));
    write(join(dirname(s.log), id, 'subagents/agent-a1.jsonl'), second, jsonl(side([at(39, result('t1')), at(39, goesOn ? call('t2') : words)])));
    await s.reaper.sweep();
    assert.equal(s.entry.status === 'alive', goesOn);
  }
});

test('idle: hands that share a folder — the work of another hand keeps none, that of an unknown session both', async () => {
  const s = setup();
  const other = hand({ suffix: 'other', tmuxSession: 'cc-other', sessionId: randomUUID(), keepOpen: true });
  s.registry.add(other);
  const works = jsonl([at(1, call('t1')), at(1, result('t1'))]);
  const unknown = join(dirname(s.log), `${randomUUID()}.jsonl`);
  write(unknown, 0, works);
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  write(unknown, 0, jsonl(OLD));
  write(join(dirname(s.log), `${other.sessionId}.jsonl`), 0, works);
  await s.reaper.sweep();
  assert.equal(s.entry.endReason, 'reaped-idle');
});

test('idle: the work of other sessions does not keep a Codex hand', async () => {
  const codex = setup({ engine: 'codex' });
  write(rollout(codex.dir, randomUUID()), 0, child(randomUUID()));
  await codex.reaper.sweep();
  assert.equal(codex.entry.endReason, 'reaped-idle');
});

for (const engine of ['claude', 'codex'] as const) test(`idle: a ${engine} hand whose log is not found, or cannot be looked at, is left open, and the log says why`, async () => {
  const s = setup({ engine, sessionId: randomUUID() });
  s.registry.update(s.entry, { sessionId: randomUUID() });
  assert.match(await logged(() => s.reaper.sweep()), /scout: its session log was not found/);
  class Refusing extends LocalHost {
    override async exec(): Promise<never> { throw new Error('sudo: a password is required'); }
  }
  const r = setup({ engine }, undefined, new Refusing());
  assert.match(await logged(() => r.reaper.sweep()), /scout: sudo: a password is required/);
  for (const e of [s.entry, r.entry]) assert.equal(e.status, 'alive');
});

for (const engine of ['claude', 'codex'] as const) test(`idle: hands of another user — the ${engine} log is looked at through sudo only`, async () => {
  const bin = tmp();
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "-n -H -u cc-agents --" ] || exit 1\nshift 5\nexec "$@"\n', { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const s = setup({ engine }, undefined, new SudoHost('cc-agents'));
    write(s.log, 1, jsonl([at(1, call('t1')), at(1, result('t1'))]));
    await s.reaper.sweep();
    assert.equal(s.entry.status, 'alive');
    write(s.log, 48);
    await s.reaper.sweep();
    assert.equal(s.entry.endReason, 'reaped-idle');
  } finally {
    process.env.PATH = PATH;
  }
});

const QUESTION = { sig: 'x', postedAt: ago(40 * HOUR), questions: [{ question: 'Which?', options: [], multiSelect: false }] };
const ASKED = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} }] } };
const ANSWERED = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'The user answered: that' }] } };

test('idle: an open question keeps a hand; answered while the spawner restarted, it does not', async () => {
  const s = setup({ pendingQuestion: QUESTION });
  // Asked before the restart: this run has read past the call, and does not know it.
  write(s.log, 40, jsonl([ASKED]));
  s.registry.update(s.entry, { transcriptOffset: jsonl([ASKED]).length });
  const watcher = s.watch();
  s.state.screen = 'a screen that is not recognised';
  for (let i = 0; i < 3; i++) await watcher.sweep();
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  assert.ok(s.entry.pendingQuestion);

  write(s.log, 30, jsonl([ASKED, ANSWERED]));
  await watcher.sweep();
  assert.equal(s.entry.pendingQuestion, undefined);
  await s.reaper.sweep();
  assert.equal(s.entry.endReason, 'reaped-idle');
});

for (const [name, lose] of [
  ['its transcript is not found', (s: Hand) => { s.registry.update(s.entry, { sessionId: randomUUID() }); }],
  ['a session begun by /clear asks it', (s: Hand) => write(join(dirname(s.log), `${randomUUID()}.jsonl`), 40, jsonl([at(40, ASKED)]))],
] as [string, (s: Hand) => void][]) test(`an open question that the screen does not show stays when ${name}`, async () => {
  const s = setup({ pendingQuestion: QUESTION });
  lose(s);
  s.state.screen = 'a screen that is not recognised';
  const watcher = s.watch();
  for (let i = 0; i < 3; i++) await watcher.sweep();
  assert.ok(s.entry.pendingQuestion);
});

test('a question that leaves the screen just before its answer reaches the transcript still gets its notice', async () => {
  const s = setup({ pendingQuestion: QUESTION, transcriptOffset: 0 });
  write(s.log, 0, '');
  s.state.screen = 'no dialog';
  const watcher = s.watch();
  await watcher.sweep();
  assert.ok(s.entry.pendingQuestion);
  write(s.log, 0, jsonl([ASKED, ANSWERED]));
  await watcher.sweep();
  assert.equal(s.entry.pendingQuestion, undefined);
  assert.match(s.events.join('\n'), /got its answer — that/);
});

test('idle: a marked hand is never closed, and its activity stays current', async () => {
  const posted = Date.now() - 30 * HOUR;
  const s = setup({ keepOpen: true }, async () => posted);
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  assert.deepEqual(s.events, []);
  assert.equal(s.entry.lastActivity, new Date(posted).toISOString());
  s.registry.update(s.entry, { keepOpen: undefined });
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'reaped');
});

test('idle: a revived hand counts from its revival, not from its last post', async () => {
  const before = Date.now() - 200 * HOUR;
  const fresh = setup({ spawnedAt: ago(2 * HOUR), lastActivity: ago(2 * HOUR) }, async () => before);
  await fresh.reaper.sweep();
  assert.equal(fresh.entry.status, 'alive');
  const old = setup({ spawnedAt: ago(30 * HOUR), lastActivity: ago(30 * HOUR) }, async () => before);
  await old.reaper.sweep();
  assert.equal(old.entry.status, 'reaped');
  assert.match(old.events.at(-1)!, /^💤 \*\*scout\*\* closed after 30 hours without work\./);
});

test('idle: a post that arrives during the lookup keeps the hand', async () => {
  const s = setup({}, async () => {
    s.registry.update(s.entry, { lastActivity: ago(0) });
    return undefined;
  });
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
});

test('idle: the notice follows a confirmed kill, so a failing one is not announced every sweep', async () => {
  const s = setup();
  s.state.killFails = true;
  await s.reaper.sweep();
  await s.reaper.sweep();
  assert.equal(s.entry.status, 'alive');
  assert.deepEqual(s.events, []);
  s.state.killFails = false;
  await s.reaper.sweep();
  assert.equal(s.events.length, 2);
  assert.equal(s.events[0], 'killed');
  assert.equal(s.events[1], '💤 **scout** closed after 2 days without work. Its conversation and files are kept.\n- `spawn claude-opus-5-5 name=scout`: bring it back');
});

for (const engine of ['claude', 'codex'] as const) test(`idle: the notice for a ${engine} hand counts from its last post, also when the turn that made it ended just after; not when it worked on`, async () => {
  const DAYS = 11 * 24;
  for (const [minutes, told] of [[0.1, '11 days'], [4, '11 days'], [7, '24 hours'], [60 * 24, '24 hours']] as const) {
    const s = setup({ engine, spawnedAt: ago(20 * 24 * HOUR), lastActivity: ago(DAYS * HOUR) });
    const end = DAYS - minutes / 60;
    // Codex: the time of the file; Claude: the times in it, with the post as a tool call.
    write(s.log, engine === 'codex' ? end : 0, jsonl([at(DAYS + 0.001, call('t1', 'send_message')), at(end, result('t1')), at(end, words)]));
    await s.reaper.sweep();
    assert.match(s.events[1], new RegExp(`closed after ${told} without work\\.`), `${minutes} min after the post`);
  }
});

integrationTest('real tmux and a Zulip stand-in: only the idle, unmarked hand is closed', async () => {
  const dir = tmp();
  const sock = join(dir, 'tmux.sock');
  const host = new LocalHost();
  const tmux = new Tmux(host, sock);
  const registry = new Registry(join(dir, 'registry.json'));
  const names = ['idle', 'busy', 'asking', 'marked', 'posting', 'lost'];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const me = Buffer.from(req.headers.authorization!.slice(6), 'base64').toString().split(':')[0];
    const narrow = JSON.parse(url.searchParams.get('narrow') ?? '[]') as { operator: string; operand: string }[];
    const sender = narrow.find((t) => t.operator === 'sender')?.operand;
    const known = names.some((n) => `${n}-bot@example.org` === sender);
    const body = url.pathname.endsWith('/bots') ? { result: 'success', bots: names.map((n) => ({ username: `${n}-bot@example.org`, api_key: 'fake' })) }
      : !known ? { result: 'error', msg: `Invalid narrow operator: unknown user ${sender}`, code: 'BAD_NARROW' }
      : { result: 'success', messages: me === 'posting-bot@example.org' && narrow.length === 2 ? [{ timestamp: Math.floor(Date.now() / 1000) - 60 }] : [] };
    res.writeHead(body.result === 'success' ? 200 : 400, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const posts: string[] = [];
  const notifier = { postHome: async (e: { topic: string }) => { posts.push(e.topic); return 1; }, reply: async () => {}, dm: async () => {} };
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir }, () => 'spawner');
  const progress = new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs: 0 });
  const provisioner = new Provisioner(new ZulipClient({ email: 'owner@example.org', key: 'fake', site }));
  try {
    for (const name of names) {
      const e = hand({ suffix: name, tmuxSession: `cc-${name}`, botEmail: `${name}-bot@example.org`, topic: name, ...(name === 'marked' ? { keepOpen: true } : name === 'asking' ? { pendingQuestion: QUESTION } : {}) });
      registry.add(e);
      if (name !== 'lost') write(watcher.transcriptPath(e.sessionId), 0, jsonl(name === 'busy' ? [at(1, call('t1')), at(1, result('t1'))] : OLD));
      await tmux.newSession(e.tmuxSession, dir, 'exec sleep 600', { cols: 100, rows: 50 });
    }
    const reaper = new Reaper(registry, tmux, notifier, { inactivityMs: 24 * HOUR },
      (e) => provisioner.lastPostOf(e.botEmail, (c) => new ZulipClient(c)), (e, ms) => progress.worked(e, ms));
    await reaper.sweep();
    assert.deepEqual(registry.alive().map((e) => e.suffix), ['busy', 'asking', 'marked', 'posting', 'lost']);
    assert.deepEqual((await tmux.listSessions()).sort(), ['cc-asking', 'cc-busy', 'cc-lost', 'cc-marked', 'cc-posting']);
    assert.deepEqual(posts, ['idle']);
  } finally {
    server.close();
    await host.exec('tmux', ['-S', sock, 'kill-server']).catch(() => {});
  }
});
