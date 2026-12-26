import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import type { AgyRuntime } from '../src/agy.js';
import { codexCommand } from '../src/codex.js';
import { readCodexPrompt, RELEASE_LINE, releaseCodexQueue } from '../src/codex-release.js';
import { LocalHost } from '../src/host.js';
import type { Notifier } from '../src/notifier.js';
import { ProgressWatch, readWorkScreen, stallNotice } from '../src/progress.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { Tmux, type SessionPane } from '../src/tmux.js';
import { HandPaneError, ownCodexPane, TranscriptWatcher, type OwnTerminal } from '../src/transcript-watch.js';
import { assertNoteForPeople, integrationTest, sayInTopic, testConfig, tmp, withHandPanes } from './helpers.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-23T15:00:00.000Z');
const RULE = '─'.repeat(80);
type Engine = 'claude' | 'codex';

// Screens as Claude Code 2.1.355 and Codex 0.177.3 draw them.
const PANE_ROWS = 30;
const pane = (rows: string[]) => [...rows, ...Array<string>(Math.max(0, PANE_ROWS - rows.length)).fill(''), ''].join('\n');
const claude = (rows: string[], status: string | undefined, footer = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt', input = '') =>
  pane([...rows, ...(status ? [status] : []), RULE, `❯ ${input}`, RULE, footer]);
const claudeTool = (s: number, extra: string[] = []) => claude(
  ['❯ go on', '✻ Brewed for 3s · done 3:20 PM', '❯ clone it', ...extra, `${s % 2 ? '●' : ' '} Cloning · ${s}s`, `  ⎿  $ git clone (${s}s)`, '     (ctrl+b to run in background)'],
  `${'·✢✳✶'[s % 4]} Brewing… (${s}s · ↓ ${s * 3} tokens)`);
const CLAUDE_IDLE = claude(['❯ clone it', '● Done.', '✻ Brewed for 9s · done 3:20 PM'], undefined, '  ⏵⏵ bypass permissions on (shift+tab to cycle)');
const CLAUDE_ASK = ['❯ ask', RULE, '  Ask · Pick', '  Which one?', '  ❯ 1. One', '       first', '    2. Two', '       second', '    3. Type something else',
  '  ↑/↓ to navigate · enter to select · esc to cancel', ''].join('\n');
const codex = (rows: string[], status?: string) => pane([...rows, ...(status ? [status] : []), RULE, '› Ask Codex to do anything', RULE, '  GPT-6.2-Sol default · /w', '  ← for agents · ? for shortcuts']);
const codexTool = (s: number, extra: string[] = []) => codex(['› clone it', ...extra, '    ▸ Running git clone'], `${s % 2 ? '•' : '◦'} Working (${s}s • esc to interrupt) · 1 background terminal running · /ps to vie…`);
const CODEX_IDLE = codex(['› clone it', '• Done.', '  Worked for 9s • 15:24']);
const busy = { claude: claudeTool, codex: codexTool };
const idle = { claude: CLAUDE_IDLE, codex: CODEX_IDLE };

// Log lines as those versions write them.
const user = (text: string) => ({ type: 'user', isSidechain: false, message: { role: 'user', content: text } });
const LOG = {
  claude: {
    start: [user('clone it'), { type: 'api-request' }],
    tool: [{ type: 'assistant', isSidechain: false, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git clone' } }] } }, { type: 'last-prompt' }, { type: 'mode' }],
    result: [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } }],
    end: [{ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }, { type: 'system', subtype: 'turn_duration', durationMs: 9 }, { type: 'last-prompt' }],
    noise: [{ type: 'api-request' }, { type: 'queue-operation', operation: 'enqueue' }, { type: 'system', subtype: 'api_error' }],
  },
  codex: {
    start: [{ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } }, { type: 'response_item', payload: { type: 'message', role: 'user' } }],
    tool: [{ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_1', name: 'exec', input: '' } }, { type: 'token_usage_record' }],
    result: [{ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_1' } }],
    end: [{ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } }],
    noise: [{ type: 'event_msg', payload: { type: 'token_count' } }],
  },
};
const CLAUDE_API_ERROR = { type: 'assistant', isApiErrorMessage: true, message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 400' }] } };
const CLAUDE_ESC = { type: 'user', interruptedMessageId: 'm', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } };
const CODEX_ESC = { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } };
const FOR_PEOPLE = "\n\n*For people. scout doesn't need to reply.*";
const CODEX_ID = '01a2a381-2753-7943-9a34-be3a96f06586';

function setup(engine: Engine, stallMs = 5 * MIN) {
  const dir = tmp();
  const cfg = testConfig(dir, { allowedUsers: [1, 2], creatorOnlyControls: true });
  const registry = new Registry(join(dir, 'r.json'));
  const name = engine === 'codex' ? '[cx-6.2-sol] scout' : 'Claude-Code-opus-5-6-scout';
  registry.add({
    suffix: 'scout', personaName: name, botUserId: 100, botEmail: 'b@x', tmuxSession: 'cc-scout', streamName: 'cc-hands', streamId: 7, topic: 'home',
    handDir: '/x', engine, model: engine === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-6', sessionId: CODEX_ID, spawnedBy: { userId: 1, username: 'Tester' },
    spawnedAt: new Date(T0 - MIN).toISOString(), lastActivity: new Date(T0).toISOString(), status: 'alive', seedFile: '/x/seed',
  } as BotEntry);
  const s = {
    dir, registry, name, now: T0, screen: idle[engine] as string, posts: [] as string[], keys: [] as string[][], postFails: false, captures: 0,
    reads: [] as { from: number; bytes: number }[], onKey: () => {}, targets: [] as string[],
    /** Awaited in every look at the size of the log, and at the screen. */
    onSize: async () => {}, onCapture: async () => {},
    /** Awaited in every post, before it is made. */
    onPost: async () => {},
    get entry(): BotEntry { return registry.all()[0]; },
    log: (...lines: object[]) => appendFileSync(path, lines.map((l) => `${JSON.stringify({ ...l, timestamp: new Date(s.now).toISOString() })}\n`).join('')),
    /** Move on in steps of a sweep, the screen's timers running. */
    pass: async (ms: number, screen?: (sec: number) => string) => {
      for (const end = s.now + ms; s.now < end;) {
        s.now += 20_000;
        if (screen) s.screen = screen(Math.round((s.now - T0) / 1000));
        await s.watch.sweep();
      }
    },
    watch: undefined as unknown as ProgressWatch,
    watcher: undefined as unknown as TranscriptWatcher,
    /** The spawner starts anew over the same registry file. */
    restart: () => { registry.load(); s.watch = make(); },
    /** A command, and the reply as it is posted in the topic. */
    run: (text: string, userId = 1) => sayInTopic(actions, cfg, text, userId),
    actions: undefined as unknown as SpawnerActions,
    agy: { interrupt: async () => ({ outcome: 'no-turn', graceMs: 30_000 }) } as Pick<AgyRuntime, 'interrupt'>,
  };
  const notifier = { postHome: async (_e: unknown, text: string) => { await s.onPost(); if (s.postFails) return undefined; s.posts.push(text); return s.posts.length; }, reply: async () => {}, dm: async () => {} } as Notifier;
  const tmux = withHandPanes({
    capturePane: async (p: string) => { s.captures++; s.targets.push(p); const seen = s.screen; await s.onCapture(); return seen; },
    hasSession: async () => true,
    sessionUptime: async () => 60,
    sendKeys: async (p: string, ...keys: string[]) => { s.targets.push(p); s.keys.push(keys); s.onKey(); },
  }, registry) as unknown as Tmux;
  class CountingHost extends LocalHost {
    override async size(p: string) {
      await s.onSize();
      return super.size(p);
    }
    override async readFrom(p: string, offset: number) {
      const chunk = await super.readFrom(p, offset);
      s.reads.push({ from: offset, bytes: chunk.length });
      return chunk;
    }
  }
  const host = new CountingHost();
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir }, () => 'CC Spawner');
  s.watcher = watcher;
  const path = engine === 'claude' ? watcher.transcriptPath(CODEX_ID) : join(dir, '.codex/sessions/2026/12/23', `rollout-2026-12-23T15-00-00-${CODEX_ID}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  const make = () => new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs, now: () => s.now });
  s.watch = make();
  const actions = new SpawnerActions({ config: cfg, registry, host, tmux, notifier, watcher, agy: { interrupt: (key: string) => s.agy.interrupt(key) }, groupCheck: async () => false, realm: 'x' } as never);
  s.actions = actions;
  return { ...s, path, tmux, raw: s } as typeof s & { path: string; tmux: Tmux; raw: typeof s };
}

/** `setup`, with a tool call under way since T0 and seen by the watch. */
async function working(engine: Engine, stallMs?: number) {
  const made = setup(engine, stallMs);
  const s = Object.assign(made.raw, { path: made.path, tmux: made.tmux });
  await s.watch.sweep();
  s.log(...LOG[engine].start, ...LOG[engine].tool);
  s.screen = busy[engine](1);
  await s.watch.sweep();
  return s;
}

for (const engine of ['claude', 'codex'] as const) {
  test(`${engine}: one notice per silent stretch; timers are no progress; nothing is sent to the hand`, async () => {
    const s = await working(engine);
    await s.pass(5 * MIN - 20_000, busy[engine]);
    assert.deepEqual(s.posts, []);
    s.log(...LOG[engine].noise);
    await s.pass(40_000, busy[engine]);
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0], `⏳ **scout** has shown no progress for 5 min while running \`${engine === 'claude' ? 'Bash' : 'exec'}\`. It may be stuck, or the command is just long.
- \`peek scout\`: see its screen
- \`interrupt scout\`: stop this turn, the conversation is kept${FOR_PEOPLE}`);
    await s.pass(60 * MIN, busy[engine]);
    assert.equal(s.posts.length, 1);
    // Progress in the log, then silence again.
    s.log(...LOG[engine].result);
    await s.pass(4 * MIN, busy[engine]);
    assert.equal(s.posts.length, 1);
    await s.pass(2 * MIN, busy[engine]);
    assert.equal(s.posts.length, 2);
    assert.match(s.posts[1], /^⏳ \*\*scout\*\* has shown no progress for 5 min\. It may be stuck, or just busy with something long\.\n/);
    // Progress on the screen alone.
    const more = (sec: number) => busy[engine](sec, ['  Receiving objects: 45%']);
    await s.pass(4 * MIN, more);
    assert.equal(s.posts.length, 2);
    await s.pass(2 * MIN, more);
    assert.equal(s.posts.length, 3);
    // A later turn.
    s.log(...LOG[engine].end);
    await s.pass(60 * MIN, () => idle[engine]);
    assert.equal(s.posts.length, 3);
    s.log(...LOG[engine].start, ...LOG[engine].tool);
    await s.pass(6 * MIN, busy[engine]);
    assert.equal(s.posts.length, 4);
    assert.deepEqual(s.keys, []);
  });

  test(`${engine}: a spawner restart neither repeats a notice nor makes one early`, async () => {
    const s = await working(engine);
    await s.pass(4 * MIN, busy[engine]);
    s.restart();
    await s.pass(4 * MIN, busy[engine]);
    assert.deepEqual(s.posts, [], 'what the screen did before the restart is not known');
    await s.pass(2 * MIN, busy[engine]);
    assert.equal(s.posts.length, 1);
    assert.match(s.posts[0], /no progress for at least 5 min/);
    s.restart();
    await s.pass(30 * MIN, busy[engine]);
    assert.equal(s.posts.length, 1);
    // The hand went on while the spawner was away.
    s.log(...LOG[engine].result);
    s.restart();
    await s.pass(6 * MIN, busy[engine]);
    assert.equal(s.posts.length, 2);
  });

  test(`${engine}: no notice without a running turn, or when that cannot be told`, async () => {
    const L = LOG[engine];
    const cases: Record<string, (s: Awaited<ReturnType<typeof working>>) => ((sec: number) => string)> = {
      'turn ended': (s) => { s.log(...L.result, ...L.end); return () => idle[engine]; },
      'turn ended, screen looks busy': (s) => { s.log(...L.result, ...L.end); return busy[engine]; },
      'ended by an error': (s) => { s.log(engine === 'claude' ? CLAUDE_API_ERROR : L.end[0]); return busy[engine]; },
      'interrupted': (s) => {
        s.log(...L.result, engine === 'claude' ? CLAUDE_ESC : CODEX_ESC);
        // Codex reports an item after the abort.
        if (engine === 'codex') s.log({ type: 'event_msg', payload: { type: 'item_completed' } });
        return busy[engine];
      },
      'interrupted before the first token (no marker)': () => () => idle[engine],
      'end marker renamed': (s) => { s.log({ type: 'system', subtype: 'turn_took' }, { type: 'event_msg', payload: { type: 'turn_finished' } }); return () => idle[engine]; },
      'screen not recognised': () => () => 'something else entirely\nesc to interrupt\n',
      'open question': (s) => { s.registry.update(s.entry, { pendingQuestion: { sig: 'x', postedAt: '', questions: [] } as never }); return busy[engine]; },
      'stopped': (s) => { s.registry.update(s.entry, { status: 'reaped' }); return busy[engine]; },
      'log gone': (s) => { s.registry.update(s.entry, { sessionId: '99999999-2753-7943-9a34-be3a96f06586' }); s.restart(); return busy[engine]; },
      'revived after a stop': (s) => { s.registry.update(s.entry, { spawnedAt: new Date(s.now + 1000).toISOString() }); s.restart(); return busy[engine]; },
      'lines of an unknown kind only': (s) => {
        s.registry.update(s.entry, { spawnedAt: new Date(s.now + 1000).toISOString() });
        s.restart();
        s.now += 2000;
        s.log({ type: 'turn-begin' }, { type: 'event_msg', payload: { type: 'turn_begin' } });
        return busy[engine];
      },
      ...(engine === 'claude' ? { 'dialog on screen': () => () => CLAUDE_ASK } : {}),
    };
    for (const [what, arrange] of Object.entries(cases)) {
      const s = await working(engine);
      await s.pass(60 * MIN, arrange(s));
      assert.deepEqual(s.posts, [], what);
      assert.deepEqual(s.keys, [], what);
    }
  });

  test(`${engine}: interrupt sends Esc to a running turn only, and says what came of it`, async () => {
    const s = await working(engine);
    s.onKey = () => { s.screen = idle[engine]; };
    assert.match(await s.run('interrupt scout', 2), /^@_\*\*Tester\|2\*\* Only this hand's creator/);
    assert.deepEqual(s.keys, []);
    const done = await s.run('interrupt scout');
    assert.match(done, /\*\*scout\*\*: turn stopped\..* The conversation is kept, mention it to continue\./);
    assert.deepEqual(s.keys, [['Escape']]);
    const none = await s.run('interrupt scout');
    assert.match(none, /shows no running turn, so nothing was stopped\./);
    s.registry.update(s.entry, { pendingQuestion: { sig: 'x', postedAt: '', questions: [] } as never });
    const asked = await s.run('interrupt scout');
    assert.match(asked, /is waiting for an answer, so nothing was stopped\./);
    assert.deepEqual(s.keys, [['Escape']]);
    s.registry.update(s.entry, { pendingQuestion: undefined });
    s.screen = busy[engine](9);
    s.onKey = () => {};
    const still = await s.run('interrupt scout');
    assert.match(still, /was told to stop, but its screen still shows a running turn\./);
    for (const reply of [done, none, asked, still]) assertNoteForPeople(reply, 'scout', 'Tester|1');
  });
}

test('interrupt: a dialog on the screen gets no Esc, posted or not; an unreadable pane neither', async () => {
  const s = await working('claude');
  s.screen = CLAUDE_ASK;
  const reply = await s.run('interrupt scout');
  assert.match(reply, /is waiting for an answer/);
  assertNoteForPeople(reply, 'scout', 'Tester|1');
  assert.match(await s.run('interrupt nobody'), /^@_\*\*Tester\|1\*\* No running hand matches/);
  s.screen = claudeTool(3);
  s.watcher.handPane = async () => { throw new HandPaneError('its own pane is gone', 'its own pane is gone'); };
  const lost = await s.run('interrupt scout');
  assert.match(lost, /The terminal of \*\*scout\*\* is out of reach \(its own pane is gone\), so nothing was stopped\.\n/);
  assertNoteForPeople(lost, 'scout', 'Tester|1');
  assert.deepEqual(s.keys, []);
});

test('the notice is a note for people, also when the hand reads it later', () => {
  for (const tool of [undefined, 'Bash', 'mcp__zulip__send_message', 'Run `x`\n@**all**', 'curl -H "Authorization: Bearer s3cret"', 'TOKEN=s3cret', 'https://x/s3cret']) {
    const text = stallNotice({ entry: { suffix: 'scout', engine: 'agy', model: 'neon-4' } as BotEntry, hand: 'scout', silentMs: 36 * MIN, tool });
    assert.match(text, /has shown no progress for 36 min/);
    assertNoteForPeople(text, 'scout');
    assert.match(text, /`peek scout`: see its latest output/);
    assert.equal(text.includes(`while running \`${tool}\``), tool === 'Bash' || tool === 'mcp__zulip__send_message', 'a tool name, or nothing');
    assert.doesNotMatch(text, /s3cret/);
  }
});

test('a notice that could not be posted is tried again; 0 turns the watch off', async () => {
  const s = await working('claude');
  s.postFails = true;
  await s.pass(6 * MIN, claudeTool);
  s.postFails = false;
  await s.pass(20_000, claudeTool);
  assert.equal(s.posts.length, 1);
  const off = await working('claude', 0);
  await off.pass(60 * MIN, claudeTool);
  assert.deepEqual([off.posts.length, off.captures], [0, 0]);
});

test('a resized terminal is no progress; a line of an unknown kind only delays the notice', async () => {
  const s = await working('claude');
  await s.pass(6 * MIN, claudeTool);
  assert.equal(s.posts.length, 1);
  await s.pass(20 * MIN, (sec) => `❯ an older row\n● wrapped other\n${claudeTool(sec)}`);
  assert.equal(s.posts.length, 1);
  const t = await working('claude');
  await t.pass(3 * MIN, claudeTool);
  t.log({ type: 'brand-new-kind' });
  await t.pass(4 * MIN, claudeTool);
  assert.equal(t.posts.length, 0);
  await t.pass(2 * MIN, claudeTool);
  assert.equal(t.posts.length, 1);
  t.log({ type: 'brand-new-kind' });
  await t.pass(20 * MIN, claudeTool);
  assert.equal(t.posts.length, 1);
});

test('claude: a subagent at work in its own log is no silence', async () => {
  const s = await working('claude');
  const dir = join(s.watcher.transcriptPath(CODEX_ID).replace(/\.jsonl$/, ''), 'subagents');
  mkdirSync(dir, { recursive: true });
  const agent = join(dir, 'agent-a.jsonl');
  writeFileSync(agent, '{}\n');
  await s.pass(20 * MIN, claudeTool);
  assert.deepEqual(s.posts, []);
  // It stops growing. The age of a file goes by the real clock, not the test's.
  utimesSync(agent, new Date(), new Date(Date.now() - 6 * MIN));
  await s.pass(4 * MIN, claudeTool);
  assert.deepEqual(s.posts, [], 'silence is counted from when it was last seen at work');
  await s.pass(2 * MIN, claudeTool);
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0], /no progress for at least 5 min/);
});

test('a long log is read once from near its end, then only where it grew', async () => {
  for (const engine of ['claude', 'codex'] as const) {
    const s = setup(engine);
    const filler = `${JSON.stringify({ type: 'attachment', timestamp: new Date(T0).toISOString(), x: 'y'.repeat(1000) })}\n`;
    writeFileSync(s.path, filler.repeat(12_000));
    s.raw.log(...LOG[engine].start, ...LOG[engine].tool);
    await s.raw.pass(6 * MIN, busy[engine]);
    assert.equal(s.raw.posts.length, 1);
    assert.equal(s.raw.reads.length, 1);
    assert.ok(s.raw.reads[0].bytes <= 4 * 1024 * 1024);
    s.raw.log(...LOG[engine].result);
    await s.raw.pass(40_000, busy[engine]);
    assert.equal(s.raw.reads.length, 2);
    assert.ok(s.raw.reads[1].bytes < 1000);
  }
});

test('the working screen of Claude: footer hint or live status row, never quoted words', () => {
  const plain = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
  const running = (text: string) => readWorkScreen('claude', text).running;
  assert.equal(running(claude(['❯ x'], '✽ Crunching… (10s · ↓ 9 tokens)', plain, 'half typed words')), true);
  assert.equal(running(claude(['❯ x', '● Hello part 0', '  part 1'], undefined)), true);
  assert.equal(running(claude(['❯ x'], '✻ 500 mock broken · retrying in 16s · attempt 6/10')), true);
  assert.equal(running(claude(['● Press esc to interrupt … (3s)', '✻ Cogitated for 29s · done 3:24 PM · 1 shell still running'], undefined, '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage')), false);
  assert.equal(running(claude(['● Agent(sub job)', '✻ Waiting for 1 background agent to finish'], undefined, plain)), false);
  assert.equal(readWorkScreen('codex', codex(['• The row reads "Working (3s • esc to interrupt)" while it works.'])).running, false);
  assert.equal(readWorkScreen('codex', codex(['› x'], '◦ Reconnecting... 3/5 (1m 02s • esc to interrupt)')).running, true);
  // Rows as the two draw them (2.1.355, 0.177.3) for a turn that printed a status row and ended.
  const row = '✻ Brewing… (12s · ↓ 9 tokens)';
  const quoted = ['❯ x', `● ${row}`, '', `  ${row}`, '  esc to interrupt', '', `  - ${row}`, '', '✻ Baked for 0s · done 3:48 PM', '', `! printf`, `  ⎿  ${row}`, `     ${row}`, '', '● Done.', '✻ Brewed for 0s · done 3:48 PM', ''];
  assert.equal(running(claude(quoted, undefined, plain)), false);
  assert.equal(running(claude(['● Example:', row, '✻ Brewed for 3s · done 3:20 PM'], undefined, plain)), false, 'not the last row at the left edge');
  assert.equal(running(claude(quoted, `✶ Garnishing… (3s · ↓ 9 tokens)\n  ⎿  Tip: Start small\n${' '.repeat(60)}◐ medium · /effort`, plain, 'half typed')), true);
  const cxRow = '• Working (12s • esc to interrupt)';
  const cxQuoted = ['› x', cxRow, '', '  Working (12s • esc to interrupt)', '', '  Worked for <1s • 15:48', ''];
  const cx = (rows: string[], status?: string) => readWorkScreen('codex', codex(rows, status)).running;
  assert.equal(cx(cxQuoted), false, 'a message that reads like the status row looks just like it');
  assert.equal(cx([...cxQuoted, '› y', cxRow, '', '■ Conversation interrupted - use /feedback if something went wrong']), false);
  assert.equal(cx([...cxQuoted, '› y'], '◦ Working (1s • esc to interrupt)'), true);
  for (const head of ['Queued follow-up inputs', 'Messages to be submitted after next tool call', 'Messages to be submitted at end of turn']) {
    assert.equal(cx([...cxQuoted, '› y'], `${cxRow}\n\n• ${head}\n  ↳ next one\n    shift+← edit last queued message`), true, head);
  }
  // An attempt counter is part of the status row.
  assert.deepEqual(readWorkScreen('claude', claude(['❯ x'], '✻ 500 broken · retrying in 16s · attempt 6/10')).rows, readWorkScreen('claude', claude(['❯ x'], '✻ 500 broken · retrying in 2s · attempt 7/10')).rows);
});

test('interrupt, as posted in the topic: the whole text of every outcome, for every engine', async () => {
  const lead = '@_**Tester|1** ';
  const look = '- `peek scout`: see its screen';
  const again = '- `interrupt scout`: try again';
  for (const engine of ['claude', 'codex'] as const) {
    const s = await working(engine);
    const wake = engine === 'codex' ? ['- `press scout hello enter`: wake it up if it ignores mentions, but only when its screen shows an empty input box and no running turn'] : [];
    const says = async (...lines: string[]) => {
      const text = await s.run('interrupt scout');
      assertNoteForPeople(text, 'scout', 'Tester|1');
      assert.equal(text, lead + lines.join('\n') + FOR_PEOPLE);
    };
    await says('⏳ **scout** was told to stop, but its screen still shows a running turn. It may need a moment, or a waiting message has started the next turn.',
      look, again, ...wake);
    s.onKey = () => { s.screen = idle[engine]; };
    await says(`⏹️ **scout**: turn stopped.${engine === 'codex' ? ' A command it started may still be running.' : ''} The conversation is kept, mention it to continue.`);
    await says('ℹ️ **scout** shows no running turn, so nothing was stopped.', look, '- `press scout esc`: stop it anyway, if its screen shows a turn', ...wake);
    s.registry.update(s.entry, { pendingQuestion: { sig: 'x', postedAt: '', questions: [] } as never });
    await says('ℹ️ **scout** is waiting for an answer, so nothing was stopped.',
      '- `show scout`: post the question again', '- `answer scout <choice>`: answer it', '- `answer scout esc`: dismiss it');
    s.registry.update(s.entry, { pendingQuestion: undefined });
    s.screen = busy[engine](9);
    const { sendIfAlone } = s.tmux;
    s.tmux.sendIfAlone = async () => { throw new Error('tmux: s3cret'); };
    await says('⚠️ **scout** may still be working, it is not certain that the stop reached it.', look, again, ...wake);
    s.tmux.sendIfAlone = sendIfAlone;
    const { handPane } = s.watcher;
    s.watcher.handPane = async () => { throw new HandPaneError('x', 'its tmux session is gone'); };
    await says('⚠️ The terminal of **scout** is out of reach (its tmux session is gone), so nothing was stopped.', '- fix that in tmux, then `interrupt scout`: try again',
      `- or \`stop scout\`, then in its home topic \`spawn ${s.entry.model} name=scout\`: restart it, the conversation is kept`);
    s.watcher.handPane = async () => { throw new HandPaneError('the panes changed'); };
    await says('⚠️ The terminal of **scout** is out of reach, so nothing was stopped.', again);
    s.watcher.handPane = handPane;
    s.onCapture = async () => { throw new Error('tmux: s3cret'); };
    await says('⚠️ The screen of **scout** could not be read, so nothing was stopped.', again);
    assert.equal(s.keys.length, 2);
  }
  const s = setup('claude').raw;
  s.registry.update(s.entry, { engine: 'agy', personaName: '[ag-gemini-4-neon] scout', friendlyName: 'ranger' });
  const later = 'asked to stop, but its turn has not ended yet. If it does not end within 30 s of the request, the spawner tries to stop its process, and a note in its home topic says how to bring it back.\n- `peek ranger`: see its latest output';
  for (const [outcome, text] of [
    ['no-turn', 'ℹ️ **ranger** has no turn running, so nothing was stopped.'],
    ['ended', '⏹️ **ranger**: turn stopped. The conversation is kept, mention it to continue.'],
    ['asked', `⏳ **ranger** was ${later}`],
    ['already-asked', `⏳ **ranger** was already ${later}`],
  ] as const) {
    s.agy = { interrupt: async () => ({ outcome, graceMs: 30_000 }) };
    const posted = await s.run('interrupt ranger');
    assertNoteForPeople(posted, 'ranger', 'Tester|1');
    assert.equal(posted, `${lead}${text}\n\n*For people. ranger doesn't need to reply.*`);
  }
  assert.match(await s.run('interrupt scout', 2), /^@_\*\*Tester\|2\*\* Only this hand's creator/);
});

// ── a Codex hand that only asks whether its command has finished ──

const cxCall = (id: string, name: string, args: object | string) => ({ type: 'response_item', payload: typeof args === 'string'
  ? { type: 'custom_tool_call', call_id: id, name, input: args } : { type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) } });
const cxAnswer = (id: string, ...parts: string[]) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: parts.length === 1 ? parts[0] : parts.map((text) => ({ type: 'input_text', text })) } });
const cxNote = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] } });
const CELL = 'Script running with cell ID 6\nWall time 60.0 seconds\nOutput:\n';
const DONE = 'Script completed\nWall time 1.2 seconds\nOutput:\n';
const DIRECT = 'Chunk ID: c3f0f0\nWall time: 60.0019 seconds\nProcess running with session ID 31\nOriginal token count: 0\nOutput:\n';
const cxResult = (r: object) => JSON.stringify({ chunk_id: '7f964e', wall_time_seconds: 60.0, original_token_count: 0, output: '', ...r });
const ASK_SCRIPT = '// @exec: {"yield_time_ms": 1000}\nlet r; do {r=await tools.write_stdin({session_id:31,chars:"",yield_time_ms:60000});} while(r.session_id); text(r);\n';

test('codex: asking after a silent command is no progress; the notice names the tool that started it', async () => {
  // As 0.177.3 writes them: scripts (code mode), and the tools called directly.
  const flows = {
    exec: {
      start: [cxCall('c0', 'exec', 'text(await tools.exec_command({cmd:`sleep 900`,tty:true,yield_time_ms:1000}))'), cxAnswer('c0', DONE, cxResult({ session_id: 31 })), cxNote('<command_sessions>running 31</command_sessions>')],
      asks: [
        [cxCall('a', 'exec', ASK_SCRIPT), cxAnswer('a', CELL), cxNote('<command_sessions>running 31 (in use)</command_sessions>')],
        [cxCall('b', 'wait', { cell_id: '6', yield_time_ms: 60000 }), cxAnswer('b', CELL)],
        [{ type: 'response_item', payload: { type: 'reasoning', summary: [] } }, { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning' } } }, cxCall('c', 'wait', { cell_id: '6' }), cxAnswer('c', DONE, cxResult({ session_id: 31 }))],
        [cxCall('e', 'exec', 'const id = 31;\ntext(await tools.write_stdin({\n  session_id: id,\n  chars: "",\n  yield_time_ms: 60 * 1000,\n}))'), cxAnswer('e', CELL)],
        [cxCall('f', 'exec', 'text(await tools.write_stdin({session_id:31}))'), cxAnswer('f', CELL)],
        [cxCall('d', 'exec', 'text((await tools.write_stdin({session_id:31, "chars": \'\'})).output)'), cxAnswer('d', DONE, '')],
      ],
    },
    exec_command: {
      start: [cxCall('c0', 'exec_command', { cmd: 'sleep 900' }), cxAnswer('c0', DIRECT)],
      asks: [[cxCall('a', 'write_stdin', { session_id: 31, chars: '' }), cxAnswer('a', DIRECT)]],
    },
  };
  const wait = (sec: number) => codex(['› clone it', '    ▸ Running sleep 900'], `${sec % 2 ? '•' : '◦'} Waiting for background terminal (${Math.floor(sec / 60)}m ${sec % 60}s • esc to interrupt) · 1 background te…\n  └ sleep 900\n    Tip: one`);
  for (const [tool, flow] of Object.entries(flows)) {
    const s = setup('codex').raw;
    await s.watch.sweep();
    s.log(...LOG.codex.start, ...flow.start);
    s.screen = wait(1);
    await s.watch.sweep();
    const ask = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        const [call, ...answer] = flow.asks[i % flow.asks.length];
        s.log(call);
        await s.pass(40_000, wait);
        s.log(...answer);
        await s.pass(20_000, wait);
      }
    };
    await ask(4);
    assert.deepEqual(s.posts, [], tool);
    await ask(12);
    assert.equal(s.posts.length, 1, tool);
    assert.match(s.posts[0], new RegExp(`has shown no progress for 5 min while running \`${tool}\``));
    // Something new, then nothing again.
    const news = {
      'new output': [cxCall('n', 'write_stdin', { session_id: 31, chars: '' }), cxAnswer('n', `${DIRECT}45%\n`)],
      'new output of a script': [cxCall('n', 'wait', { cell_id: '6' }), cxAnswer('n', DONE, cxResult({ session_id: 31, output: '45%' }))],
      'input for the command': [cxCall('n', 'write_stdin', { session_id: 31, chars: 'y\n' }), cxAnswer('n', DIRECT)],
      'input from a script': [cxCall('n', 'exec', ASK_SCRIPT.replace('""', '"y"')), cxAnswer('n', CELL)],
      ...Object.fromEntries([
        '{session_id:31, chars: "" + "y\\n", yield_time_ms:60000}', '{session_id:31,chars:"".concat("y")}', '{session_id:31,chars:"" || a}', '{session_id:31,chars:""/**/+"y"}',
        '{session_id:31,chars:``+"y"}', '{session_id:31,chars:("","y")}', '{session_id:31,chars}', '{session_id:31,["chars"]:"y"}', '{session_id:31,"ch\\u0061rs":"y"}', '{session_id:31,chars:"",chars:"y"}',
        '{session_id:31,chars:"",...more}', '{session_id:31,...load("a")}', 'load("a")', 'Object.assign({session_id:31,chars:""},load("a"))', '{session_id:31,chars:" "}',
      ].map((args) => [`input that may not be empty: ${args}`, [cxCall('n', 'exec', `text(await tools.write_stdin(${args}))`), cxAnswer('n', CELL)]])),
      'a script that does more': [cxCall('n', 'exec', `${ASK_SCRIPT}text(await tools.exec_command({cmd:"ps"}))`), cxAnswer('n', CELL)],
      'a message': [{ type: 'response_item', payload: { type: 'message', role: 'assistant' } }],
      'the end of the command': [cxCall('n', 'wait', { cell_id: '6' }), { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution' } } }, cxAnswer('n', DONE, '')],
      'its exit code': [cxCall('n', 'wait', { cell_id: '6' }), cxAnswer('n', DONE, cxResult({ exit_code: 0 }))],
      'a failed question': [cxCall('n', 'wait', { cell_id: '6' }), cxAnswer('n', 'Script failed\nWall time 0.0 seconds\nOutput:\n', 'exec cell 6 not found')],
    };
    for (const [what, lines] of Object.entries(news)) {
      const before: number = s.posts.length;
      s.log(...lines);
      await ask(4);
      assert.equal(s.posts.length, before, `${tool}, ${what}: counted anew`);
      await ask(3);
      assert.equal(s.posts.length, before + 1, `${tool}, ${what}: told of the next silence`);
    }
  }
});

// ── a Codex hand takes up its queue again after Esc ──

/** Codex 0.177.3 as far as `interrupt` meets it: its screen, its input box, and what it was sent. */
function fakeCodex() {
  const t = {
    turn: 'running' as 'running' | 'interrupted' | 'ended' | 'odd', box: '', submitted: [] as string[], keys: [] as string[], menu: false,
    /** Enters that are taken for a line break of a paste. */
    swallow: 0, afterEsc: 'interrupted' as 'running' | 'interrupted' | 'ended' | 'odd', onText: () => {}, onEsc: () => {}, onTakeBack: () => {},
    /** Its window has synchronize-panes on. */
    shared: false,
    screen: (styled = false) => {
      const sgr = (code: string, text: string) => (styled ? `\x1b[${code}m${text}\x1b[0m` : text);
      const over = { running: '◦ Working (3s • esc to interrupt) · 1 background terminal running', interrupted: '■ Conversation interrupted - use /feedback if something went wrong\n\n  1 background terminal running · /ps to view · /stop to close',
        ended: '• Done.\n\n  Worked for 9s • 15:24', odd: '• Something new' }[t.turn];
      if (t.menu) return pane(['› x', over, '', '  Select Model and Effort', '› 1. GPT-6.2-Sol (current)', '  2. GPT-6-Luna', '', '  enter select · esc back']);
      // Wrapped at words, as the box does it.
      const rows = t.box.split('\n').flatMap((l) => l.match(/.{1,76}(?: |$)/g) ?? ['']);
      const box = t.box ? rows.map((l, i) => `${i ? ' ' : sgr('1', '›')} ${l}`) : [`${sgr('1', '›')} ${sgr('2', 'Ask Codex to do anything')}`];
      return pane(['› x', '', over, '', sgr('38;5;244', RULE), ...box, sgr('38;5;244', RULE), '  GPT-6.2-Sol default · /w · hello there', `  ${sgr('2', '← for agents')}`]);
    },
    tmux: {
      capturePane: async (_p: string, _n?: number, styled?: boolean) => t.screen(styled),
      sendText: async (_p: string, text: string) => { t.keys.push('text'); t.box += text; t.onText(); },
      sendKeys: async (_p: string, key: string) => {
        t.keys.push(key);
        if (key === 'Escape') { t.turn = t.afterEsc; t.onEsc(); }
        if (key === 'C-u') { t.box = t.box.replace(/\n?[^\n]*$/, ''); t.onTakeBack(); }
        if (key !== 'Enter') return;
        if (t.swallow-- > 0) t.box += '\n';
        else { t.submitted.push(t.box.trim()); t.box = ''; t.turn = 'running'; }
      },
    },
  };
  return t;
}

/** That Codex as `releaseCodexQueue` has it; `own` false: its pane cannot be proven. */
const terminalOf = (t: ReturnType<typeof fakeCodex>, own = () => true): OwnTerminal => {
  const proven = <T>(then: () => T): T => { if (!own()) throw new HandPaneError('synchronized'); return then(); };
  return {
    look: async () => proven(() => t.screen(true)),
    send: async (...args) => proven(() => (args[0] === '-l' ? t.tmux.sendText('', args[2]) : t.tmux.sendKeys('', args[0]))),
  };
};

test('codex: the line after Esc goes only into an empty box of an interrupted, idle Codex, and is seen to be sent', async () => {
  type Tui = ReturnType<typeof fakeCodex>;
  const cases: [what: string, arrange: (t: Tui) => void, released: string, submitted: boolean, box: string, keys: string[]][] = [
    ['held', () => {}, 'sent', true, '', ['text', 'Enter']],
    ['Enter swallowed twice', (t) => { t.swallow = 2; }, 'sent', true, '', ['text', 'Enter', 'Enter', 'Enter']],
    ['Enter always swallowed', (t) => { t.swallow = 9; }, 'unsure', false, `${RELEASE_LINE}\n\n\n`, ['text', 'Enter', 'Enter', 'Enter']],
    ['a draft', (t) => { t.box = 'half typed'; }, 'draft', false, 'half typed', []],
    ['a draft of two lines', (t) => { t.box = 'one\ntwo'; }, 'draft', false, 'one\ntwo', []],
    ['a draft that reads like the placeholder', (t) => { t.box = 'Ask Codex to do anything'; }, 'draft', false, 'Ask Codex to do anything', []],
    ['ended by itself', (t) => { t.turn = 'ended'; }, 'not-held', false, '', []],
    ['a new turn', (t) => { t.turn = 'running'; }, 'new-turn', false, '', []],
    ['a menu', (t) => { t.menu = true; }, 'unread', false, '', []],
    ['a screen not known', (t) => { t.turn = 'odd'; }, 'unread', false, '', []],
    ['a new turn while typing', (t) => { t.onText = () => { t.turn = 'running'; }; }, 'new-turn', false, '', ['text', 'C-u']],
    ['someone types as well', (t) => { t.onText = () => { t.box += ' and me'; }; }, 'unsure', false, `${RELEASE_LINE} and me`, ['text']],
    ['a menu while typing', (t) => { t.onText = () => { t.menu = true; }; }, 'unsure', false, RELEASE_LINE, ['text']],
  ];
  for (const [what, arrange, released, submitted, box, keys] of cases) {
    const t = fakeCodex();
    t.turn = 'interrupted';
    arrange(t);
    assert.equal(await releaseCodexQueue(terminalOf(t), async () => {}), released, what);
    assert.deepEqual([t.submitted, t.box, t.keys], [submitted ? [RELEASE_LINE] : [], box, keys], what);
  }
  const gone = fakeCodex();
  gone.turn = 'interrupted';
  gone.onText = () => { throw new Error('tmux'); };
  assert.equal(await releaseCodexQueue(terminalOf(gone), async () => {}), 'unsure');
  assert.match(RELEASE_LINE, /last turn was interrupted on request\. Do not take it up again.*may still be running/);
  assert.doesNotMatch(RELEASE_LINE, /[\n/!@$#]/, 'nothing for the input box to act on');
});

test('codex: once the pane cannot be proven, no key follows, at whichever look or key that is', async () => {
  // The outcome by the keys that had been sent.
  const flows: { arrange: (t: ReturnType<typeof fakeCodex>) => void; by: Record<string, string> }[] = [
    { arrange: () => {}, by: { '': 'unproven', text: 'typed', 'text,Enter': 'unsure' } },
    { arrange: (t) => { t.swallow = 1; }, by: { '': 'unproven', text: 'typed', 'text,Enter': 'unsure', 'text,Enter,Enter': 'unsure' } },
    { arrange: (t) => { t.onText = () => { t.turn = 'running'; }; }, by: { '': 'unproven', text: 'typed', 'text,C-u': 'typed-new-turn' } },
  ];
  for (const { arrange, by } of flows) {
    const seen = new Set<string>();
    let whole = false;
    for (let steps = 0; !whole; steps++) {
      const t = fakeCodex();
      t.turn = 'interrupted';
      arrange(t);
      let [left, sent] = [steps, ''];
      let lost = false;
      const got = await releaseCodexQueue(terminalOf(t, () => {
        if (left-- > 0) return true;
        if (!lost) sent = t.keys.join();
        return !(lost = true);
      }), async () => {});
      if (!lost) { whole = true; break; }
      assert.equal(t.keys.join(), sent, 'nothing after that');
      // The key that takes the line back is itself refused: the line is there.
      const want = got === 'typed-new-turn' && sent === 'text' ? got : by[sent];
      assert.equal(got, want, `${steps} steps, sent: ${sent}`);
      seen.add(sent);
    }
    assert.deepEqual([...seen], Object.keys(by));
  }
});

test('codex: the box is told from a placeholder by its dimness, colours aside', () => {
  const box = (row: string) => readCodexPrompt(`› x\n■ Conversation interrupted\n${RULE}\n${row}\n${RULE}\n  footer`);
  assert.deepEqual(box('\x1b[1m\x1b[39m›\x1b[0m \x1b[2mAsk Codex\x1b[0m'), { running: false, outcome: 'interrupted', input: '' });
  assert.equal(box('› \x1b[38;5;2mgreen\x1b[0m').input, 'green', 'a 2 inside a colour is not dim');
  assert.equal(box('› \x1b[2mdim\x1b[22m not').input, 'not');
  assert.equal(box('! ls').input, undefined, 'shell mode');
  // A steering message after which the turn was cut off; an older interrupt.
  assert.equal(readCodexPrompt(`› x\n› more\n■ Conversation interrupted\n${RULE}\n› y\n${RULE}\n`).outcome, 'interrupted');
  assert.equal(readCodexPrompt(`› x\n■ Conversation interrupted\n› z\n• Hm\n${RULE}\n› y\n${RULE}\n`).outcome, undefined);
  assert.equal(readCodexPrompt(`› x\n■ mock broken\n${RULE}\n› y\n${RULE}\n`).outcome, 'ended');
});

test('codex: interrupt, as posted in the topic: what became of the queue', async () => {
  const ended = 'turn stopped. A command it started may still be running.';
  const next = 'turn stopped. It has already started the next one, a mention comes after that. A command from before may still be running.';
  const look = '- `peek scout`: see its screen';
  const lost = 'Its terminal is out of reach (its pane is gone, or synchronize-panes is on)';
  const restart = '- or `stop scout`, then in its home topic `spawn gpt-6.2-sol name=scout`: restart it, the conversation is kept';
  const works = `${ended} The conversation is kept, mention it to continue.`;
  type Tui = ReturnType<typeof fakeCodex>;
  const cases: [(t: Tui) => void, ...string[]][] = [
    [() => {}, works],
    [(t) => { t.afterEsc = 'ended'; }, works],
    [(t) => { t.box = 'half typed'; }, `${ended} Its input box holds unsent text, and it takes no mentions until that is sent.`, look, '- `press scout enter`: send the text'],
    [(t) => { t.onEsc = () => { t.menu = true; }; }, `${ended} It may not take mentions yet, its screen could not be read.`, look,
      '- `press scout hello enter`: wake it up if it ignores mentions, but only when its screen shows an empty input box and no running turn'],
    [(t) => { t.onText = () => { t.turn = 'running'; }; }, next, '- `interrupt scout`: stop that one too'],
    [(t) => { t.onText = () => { t.box += 'x'; }; }, `${ended} It may not take mentions yet.`, look, '- `press scout enter`: wake it up, if its input box holds an “Automatic message”'],
    [(t) => { t.onEsc = () => { t.shared = true; }; }, `${ended} ${lost}, so it takes no mentions.`, '- fix that in tmux, then `peek scout`: see its screen',
      '- `press scout hello enter`: wake it up if it ignores mentions, but only when its screen shows an empty input box and no running turn', restart],
    [(t) => { t.onText = () => { t.shared = true; }; }, `${ended} ${lost}, so it takes no mentions.`, '- fix that in tmux, then `press scout enter`: wake it up', restart],
    [(t) => { t.onText = () => { t.turn = 'running'; }; t.onTakeBack = () => { t.shared = true; }; }, `${next} ${lost}, and an “Automatic message” may be left in its input box.`,
      '- fix that in tmux, then `press scout ctrl-u`: clear the box'],
  ];
  await Promise.all(cases.map(async ([arrange, ...lines]) => {
    const s = await working('codex');
    const t = fakeCodex();
    arrange(t);
    Object.assign(s.tmux, t.tmux, { sessionPanes: async () => ({ panes: [cxPane('%7', CX_HAND, { synchronized: t.shared })], screen: t.screen(true) }) });
    const posted = await s.run('interrupt scout');
    assertNoteForPeople(posted, 'scout', 'Tester|1');
    assert.equal(posted, `@_**Tester|1** ⏹️ **scout**: ${lines.join('\n')}${FOR_PEOPLE}`);
    assert.equal(t.keys[0], 'Escape');
  }));
  // No turn was running, or it did not end: no line.
  for (const [turn, keys] of [['ended', []], ['running', ['Escape']]] as const) {
    const s = await working('codex');
    const t = fakeCodex();
    t.turn = turn;
    t.afterEsc = 'running';
    Object.assign(s.tmux, t.tmux);
    await s.run('interrupt scout');
    assert.deepEqual(t.keys, keys);
  }
});

// ── the pane of a Codex hand ──

const cxPane = (id: string, command: string, more: Partial<SessionPane> = {}): SessionPane => ({ id, dead: false, synchronized: false, command, ...more });
const CX_HAND = `"set -a && . '/e' && set +a && test -r '/x/seed' && exec env HOME='/h' CODEX_HOME='/h/.codex' 'codex' '--' \\"$(cat '/x/seed')\\""`;

test('codex: the pane of a hand is the one started with its seed file, or the only one if it was started as such a hand', () => {
  const entry = { tmuxSession: 'cx-scout', seedFile: '/x/seed' };
  const own = (...panes: SessionPane[]) => ownCodexPane(panes, entry);
  const shell = cxPane('%1', '');
  assert.equal(own(cxPane('%0', CX_HAND)), '%0');
  assert.equal(own(shell, cxPane('%0', CX_HAND)), '%0');
  // Another hand's, and panes that only open the file.
  assert.equal(own(cxPane('%2', CX_HAND.replaceAll('/x/seed', '/x/seed2')), cxPane('%3', `"vim '/x/seed'"`), cxPane('%0', CX_HAND)), '%0');
  // A path that does not read back as written.
  assert.equal(ownCodexPane([cxPane('%0', CX_HAND.replaceAll('/x/seed', '/x/a\\\\$b'))], { ...entry, seedFile: '/x/a$b' }), '%0');
  // A path that the launcher has to quote, as tmux prints it and as it is written.
  const quoted = { ...entry, seedFile: "/x/agent's home/seed" };
  const written = codexCommand(testConfig(tmp()), { personaName: 'x', model: 'gpt-6.2-sol', sessionId: '', resume: false, tmuxSession: 'cx-scout',
    bridgeConfig: '/x/b.json', seedFile: quoted.seedFile, spawnedBy: 'x', streamName: 'cc-hands', topic: 'home' });
  const printed = `"${written.replace(/[\\"]/g, '\\$&')}"`;
  for (const command of [written, printed]) {
    assert.equal(ownCodexPane([shell, cxPane('%0', command)], quoted), '%0');
    for (const other of [command.replaceAll('home/seed', 'home/seed2'), command.replace('test -r', 'cat'), command.replace('&& exec env', '; env')]) {
      assert.throws(() => ownCodexPane([shell, cxPane('%0', other)], quoted), HandPaneError, other);
    }
  }
  for (const [what, panes] of Object.entries({
    'only a split is left': [shell],
    'started by hand': [cxPane('%0', '"codex resume"')],
    'none of several': [shell, cxPane('%2', CX_HAND.replaceAll('/x/seed', '/x/seed2'))],
    'two of them': [cxPane('%0', CX_HAND), cxPane('%2', CX_HAND)],
    'dead': [cxPane('%0', CX_HAND, { dead: true })],
    'synchronized': [cxPane('%0', CX_HAND, { synchronized: true }), shell],
    'no pane': [],
  })) assert.throws(() => own(...panes), HandPaneError, what);
});

test('codex: interrupt, press and peek use the pane of the hand, whichever is selected; with none known they send nothing', async () => {
  const s = await working('codex');
  let panes = [cxPane('%7', CX_HAND), cxPane('%8', '')];
  Object.assign(s.tmux, { sessionPanes: async () => ({ panes, screen: s.screen }) });
  s.targets.length = 0;
  s.onKey = () => { s.screen = CODEX_IDLE; };
  assert.match(await s.run('interrupt scout'), /turn stopped\./);
  await s.run('press scout esc');
  await s.run('peek scout here');
  assert.deepEqual([...new Set(s.targets)], ['%7']);
  s.keys.length = s.targets.length = 0;
  s.screen = codexTool(5);
  for (const [none, why] of [
    [[cxPane('%8', '')], /\(its own pane is gone\), so nothing was stopped\./],
    [[cxPane('%8', ''), cxPane('%9', '')], /\(its own pane is gone\), so nothing was stopped\./],
    [[cxPane('%7', CX_HAND), cxPane('%9', CX_HAND)], /\(2 panes were started as this hand\), so nothing was stopped\./],
    [[cxPane('%7', CX_HAND, { synchronized: true }), cxPane('%8', '')], /\(synchronize-panes is on in its window\), so nothing was stopped\./],
  ] as const) {
    panes = [...none];
    const reply = await s.run('interrupt scout');
    assert.match(reply, why);
    assertNoteForPeople(reply, 'scout', 'Tester|1');
    assert.match(await s.run('press scout esc'), /No keys sent to/);
    assert.match(await s.run('peek scout here'), /Cannot show .*'s screen/);
  }
  assert.deepEqual([s.keys, s.targets], [[], []]);
});

integrationTest('codex: Esc goes to the pane the launcher started, in a real tmux: alone, split with the other selected, synchronized, gone', async () => {
  const dir = tmp();
  const cfg = testConfig(dir, { allowedUsers: [1], agentsHome: dir });
  const host = new LocalHost();
  const sock = join(dir, 't.sock');
  const tmux = new Tmux(host, sock);
  const raw = async (...args: string[]) => (await host.exec('tmux', ['-S', sock, ...args])).stdout.trim();
  // Shows a running turn, records what it is sent, and then shows none.
  const tui = (name: string) => {
    const file = join(dir, name);
    writeFileSync(join(dir, `${name}.screen`), codex(['› x'], '• Working (12s • esc to interrupt)').trimEnd());
    writeFileSync(file, `#!/bin/bash\nstty raw -echo\nwhile :; do clear; sed 's/$/\\r/' '${file}.screen'; IFS= read -r -N 1 k; printf '%s' "$k" >> '${file}.got'; clear; sleep 1; done\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const got = (name: string) => (existsSync(join(dir, `${name}.got`)) ? readFileSync(join(dir, `${name}.got`)).length : 0);
  const seed = join(dir, 'seed.md');
  writeFileSync(seed, 'hello');
  const registry = new Registry(join(dir, 'r.json'));
  registry.add({ suffix: 'scout', personaName: '[cx-6.2-sol] scout', botUserId: 100, botEmail: 'b@x', tmuxSession: 'cx-scout', streamName: 'cc-hands', streamId: 7, topic: 'home',
    handDir: dir, engine: 'codex', model: 'gpt-6.2-sol', sessionId: '', spawnedAt: new Date().toISOString(), lastActivity: '', status: 'alive', seedFile: seed } as BotEntry);
  const watcher = new TranscriptWatcher(registry, host, tmux, {} as Notifier, { agentsHome: dir, projectDir: dir }, () => 'CC Spawner');
  const actions = new SpawnerActions({ config: cfg, registry, host, tmux, watcher, notifier: {}, groupCheck: async () => false, realm: 'x' } as never);
  const shows = async (pane: string) => {
    for (let i = 0; i < 100 && !readWorkScreen('codex', await tmux.capturePane(pane)).running; i++) await new Promise((r) => setTimeout(r, 50));
  };
  const interrupt = async () => { const text = await sayInTopic(actions, cfg, 'interrupt scout'); assertNoteForPeople(text, 'scout', 'Tester|1'); return text; };
  try {
    const command = codexCommand({ ...cfg, codexBin: tui('hand') }, { personaName: 'x', model: 'gpt-6.2-sol', sessionId: '', resume: false, tmuxSession: 'cx-scout',
      bridgeConfig: join(dir, 'b.json'), seedFile: seed, spawnedBy: 'x', streamName: 'cc-hands', topic: 'home' });
    await tmux.newSession('cx-scout', dir, command, { cols: 100, rows: 40 });
    const hand = await raw('display-message', '-p', '-t', '=cx-scout:', '#{pane_id}');
    await shows(hand);
    assert.match(await interrupt(), /turn stopped\./);
    assert.equal(got('hand'), 1);
    await raw('split-window', '-d', '-t', hand, tui('other'));
    const other = (await raw('list-panes', '-t', hand, '-F', '#{pane_id}')).split('\n').find((id) => id !== hand)!;
    await raw('select-pane', '-t', other);
    await shows(hand);
    await shows(other);
    assert.match(await interrupt(), /turn stopped\./);
    assert.deepEqual([got('hand'), got('other')], [2, 0]);
    await shows(hand);
    await raw('set-option', '-w', '-t', hand, 'synchronize-panes', 'on');
    assert.match(await interrupt(), /synchronize-panes is on.*\), so nothing was stopped/);
    await raw('set-option', '-w', '-t', hand, 'synchronize-panes', 'off');
    await raw('kill-pane', '-t', hand);
    assert.match(await interrupt(), /\(its own pane is gone\), so nothing was stopped/);
    assert.deepEqual([got('hand'), got('other')], [2, 0]);
  } finally {
    await raw('kill-server').catch(() => undefined);
  }
});

integrationTest('codex: in a real tmux, panes synchronized at any point of an interrupt: from then on neither pane gets a key', async () => {
  const dir = tmp();
  const cfg = testConfig(dir, { allowedUsers: [1], agentsHome: dir });
  const host = new LocalHost();
  const sock = join(dir, 't.sock');
  const tmux = new Tmux(host, sock);
  const raw = async (...args: string[]) => (await host.exec('tmux', ['-S', sock, ...args])).stdout.trim();
  const seed = join(dir, 'seed.md');
  writeFileSync(seed, 'hello');
  // An input box like Codex's, on a turn that Esc cuts off and Enter starts.
  const tui = (name: string) => {
    const file = join(dir, `${name}.cjs`);
    writeFileSync(file, `#!${process.execPath}
const fs = require('fs'); let running = true, box = '';
const show = () => process.stdout.write('\\x1b[2J\\x1b[H' + ['› x', running ? '• Working (3s • esc to interrupt)' : '■ Conversation interrupted', '${RULE}',
  ...(box ? box.match(/.{1,76}(?: |$)/g).map((l, i) => (i ? '  ' : '› ') + l) : ['› \\x1b[2mAsk Codex\\x1b[0m']), '${RULE}', '  footer'].join('\\r\\n'));
process.stdin.setRawMode(true); show();
process.stdin.on('data', (d) => { fs.appendFileSync('${join(dir, name)}.got', d);
  for (const c of String(d)) { if (c === '\\x1b') running = false; else if (c === '\\r') { running = true; box = ''; } else if (c === '\\x15') box = ''; else box += c; } show(); });
`, { mode: 0o755 });
    return file;
  };
  const got = (name: string) => (existsSync(join(dir, `${name}.got`)) ? readFileSync(join(dir, `${name}.got`), 'utf8') : '');
  const registry = new Registry(join(dir, 'r.json'));
  const watcher = new TranscriptWatcher(registry, host, tmux, {} as Notifier, { agentsHome: dir, projectDir: dir }, () => 'CC Spawner');
  const actions = new SpawnerActions({ config: cfg, registry, host, tmux, watcher, notifier: {}, groupCheck: async () => false, realm: 'x' } as never);
  const send = tmux.sendIfAlone.bind(tmux);
  // `just before` a key: after the last look, so tmux itself has to refuse it.
  const cases: [when: string, at: number, before: boolean, got: string, reply: RegExp][] = [
    ['never', 9, false, `\x1b${RELEASE_LINE}\r`, /conversation is kept, mention it to continue/],
    ['just before Esc', 0, true, '', /synchronize-panes is on.*\), so nothing was stopped/],
    ['after Esc', 0, false, '\x1b', /out of reach .*`press scout\d hello enter`/s],
    ['just before the line', 1, true, '\x1b', /out of reach .*`press scout\d hello enter`/s],
    ['after the line', 1, false, `\x1b${RELEASE_LINE}`, /out of reach .*`press scout\d enter`/s],
    ['just before Enter', 2, true, `\x1b${RELEASE_LINE}`, /out of reach .*`press scout\d enter`/s],
  ];
  try {
    for (const [i, [when, at, before, keys, reply]] of cases.entries()) {
      const tmuxSession = `cx-${i}`;
      registry.add({ suffix: `scout${i}`, personaName: `[cx-6.2-sol] scout${i}`, botUserId: 100 + i, botEmail: `b${i}@x`, tmuxSession, streamName: 'cc-hands', streamId: 7, topic: 'home',
        handDir: dir, engine: 'codex', model: 'gpt-6.2-sol', sessionId: '', spawnedAt: new Date().toISOString(), lastActivity: '', status: 'alive', seedFile: seed } as BotEntry);
      await tmux.newSession(tmuxSession, dir, codexCommand({ ...cfg, codexBin: tui(`hand${i}`) }, { personaName: 'x', model: 'gpt-6.2-sol', sessionId: '', resume: false, tmuxSession,
        bridgeConfig: join(dir, 'b.json'), seedFile: seed, spawnedBy: 'x', streamName: 'cc-hands', topic: 'home' }), { cols: 100, rows: 40 });
      const hand = await raw('display-message', '-p', '-t', `=${tmuxSession}:`, '#{pane_id}');
      const other = await raw('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', hand, tui(`other${i}`));
      for (const pane of [hand, other]) for (let n = 0; n < 100 && !readWorkScreen('codex', await tmux.capturePane(pane)).running; n++) await new Promise((r) => setTimeout(r, 50));
      let n = 0;
      const sync = () => raw('set-option', '-w', '-t', hand, 'synchronize-panes', 'on');
      tmux.sendIfAlone = async (pane, ...args) => {
        const now = n++ === at;
        if (now && before) await sync();
        const sent = await send(pane, ...args);
        if (now && !before) await sync();
        return sent;
      };
      const posted = await sayInTopic(actions, cfg, `interrupt scout${i}`);
      assert.match(posted, reply, when);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual([got(`hand${i}`), got(`other${i}`)], [keys, ''], when);
    }
    // A pane, and then a server, that is gone.
    const last = await raw('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', '=cx-0:', 'sleep 60');
    await raw('kill-pane', '-t', last);
    assert.equal(await send(last, 'Enter'), false);
    await raw('kill-server');
    assert.equal(await send(last, 'Enter'), false);
  } finally {
    await raw('kill-server').catch(() => undefined);
  }
});

integrationTest('codex: a seed path that needs quoting is told in a split window of a real tmux', async () => {
  const dir = tmp();
  const cfg = testConfig(dir, { agentsHome: dir });
  const host = new LocalHost();
  const sock = join(dir, 't.sock');
  const tmux = new Tmux(host, sock);
  const bin = join(dir, 'hand');
  writeFileSync(bin, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  try {
    for (const [i, part] of ["agent's home", 'a "b" c', 'a\\b'].entries()) {
      const seedFile = join(dir, part, 'seed');
      mkdirSync(dirname(seedFile));
      writeFileSync(seedFile, 'hello');
      const tmuxSession = `cx-${i}`;
      await tmux.newSession(tmuxSession, dir, codexCommand({ ...cfg, codexBin: bin }, { personaName: 'x', model: 'gpt-6.2-sol', sessionId: '', resume: false, tmuxSession,
        bridgeConfig: join(dir, 'b.json'), seedFile, spawnedBy: 'x', streamName: 'cc-hands', topic: 'home' }), { cols: 100, rows: 40 });
      const [hand] = (await tmux.sessionPanes(tmuxSession)).panes;
      await host.exec('tmux', ['-S', sock, 'split-window', '-t', hand.id, 'sleep 60']);
      const { panes } = await tmux.sessionPanes(tmuxSession);
      assert.equal(panes.length, 2);
      assert.equal(ownCodexPane(panes, { seedFile, tmuxSession }), hand.id, part);
    }
  } finally {
    await host.exec('tmux', ['-S', sock, 'kill-server']).catch(() => undefined);
  }
});

// ── slow and hanging reads ──

/** A promise and what settles it. */
function gate() {
  let open: () => void = () => {};
  const shut = new Promise<void>((r) => { open = r; });
  return { shut, open };
}

test('a check that hangs holds up no command and no other hand, and is not started again', async () => {
  const s = await working('claude');
  // A second hand, of agy: its check reads nothing.
  s.registry.add({ ...s.entry, engine: 'agy', suffix: 'atlas', personaName: 'atlas', tmuxSession: 'ag-atlas', botUserId: 101, botEmail: 'c@x' });
  const agy = { turnInFlight: (key: string) => (key === 'ag-atlas' ? { startedAt: T0, lastProgressAt: T0, tools: ['execute'], cancelling: false } : undefined) };
  let sizes = 0;
  const { shut, open } = gate();
  s.onSize = () => { sizes++; return shut; };
  s.now += 6 * MIN;
  const host = new LocalHost();
  Object.assign(host, { size: async () => { await s.onSize(); return undefined; } });
  const watch = new ProgressWatch({ registry: s.registry, host, tmux: s.tmux, watcher: s.watcher, agy, agentsHome: s.dir, stallMs: 5 * MIN, now: () => s.now,
    notifier: { postHome: async (_e: unknown, text: string) => s.posts.push(text) } as unknown as Notifier });
  const stop = watch.start(5);
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sizes, 1, 'one check under way, no pile');
    // The queue of commands and dialog sweeps goes on.
    assert.match(await s.run('interrupt scout'), /was told to stop/);
    let swept = false;
    await s.actions.enqueue(async () => { swept = true; });
    assert.ok(swept);
    assert.equal(sizes, 1);
    assert.equal(s.posts.length, 1);
    assert.match(s.posts[0], /\*\*atlas\*\* has shown no progress for .* while running `execute`\..*`peek atlas`: see its latest output/s);
    // It comes back: the hand is looked at again.
    open();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(sizes > 1);
  } finally {
    stop();
    open();
  }
});

test('once the watch is stopped, a check that was waiting posts nothing and writes nothing', async () => {
  const cases: Record<string, (s: Awaited<ReturnType<typeof working>>, wait: () => Promise<void>) => void> = {
    'size of the log': (s, wait) => { s.onSize = wait; },
    'screen': (s, wait) => { s.onCapture = wait; },
    'work after a notice': (s, wait) => {
      s.registry.update(s.entry, { stallNotice: { at: new Date(T0).toISOString() } });
      s.log(...LOG.claude.result);
      s.onSize = wait;
    },
    'post': (s, wait) => { s.onPost = wait; },
  };
  for (const [what, arrange] of Object.entries(cases)) {
    const s = await working('claude');
    await s.pass(5 * MIN - 20_000, claudeTool);
    s.now += 20_000;
    const { shut, open } = gate();
    let waiting = () => {};
    const reached = new Promise<void>((r) => { waiting = r; });
    arrange(s, () => { waiting(); return shut; });
    const stop = s.watch.start(60 * MIN);
    const check = s.watch.sweep();
    await reached;
    // Returns although the read hangs.
    stop();
    const before = s.posts.length;
    const saved = readFileSync(join(s.dir, 'r.json'), 'utf8');
    let writes = 0;
    const update = s.registry.update.bind(s.registry);
    s.registry.update = (...args) => { writes++; return update(...args); };
    open();
    await check;
    await s.watch.sweep();
    assert.equal(writes, 0, what);
    assert.equal(readFileSync(join(s.dir, 'r.json'), 'utf8'), saved, what);
    // Only a post that had begun is made.
    assert.equal(s.posts.length - before, what === 'post' ? 1 : 0, what);
  }
});

test('no notice on what is no longer so: the hand was stopped, asked something or ended its turn while the check was reading', async () => {
  for (const engine of ['claude', 'codex'] as const) {
    const meanwhile: Record<string, (s: Awaited<ReturnType<typeof working>>) => void> = {
      'stopped': (s) => s.registry.update(s.entry, { status: 'reaped' }),
      'asked': (s) => s.registry.update(s.entry, { pendingQuestion: { sig: 'x', postedAt: '', questions: [] } as never }),
      'turn ended': (s) => s.log(...LOG[engine].result, ...LOG[engine].end),
      'interrupted': (s) => { s.screen = idle[engine]; },
      'went on': (s) => s.log(...LOG[engine].result),
      'slow, no telling': (s) => { s.now += 10_000; },
    };
    for (const [what, happen] of Object.entries(meanwhile)) {
      // In the first look at the screen, and — but for what only a later
      // screen would show — in the last one.
      for (const look of what === 'interrupted' ? [1] : [1, 2]) {
        const s = await working(engine);
        await s.pass(5 * MIN - 20_000, busy[engine]);
        s.now += 20_000;
        let looks = 0;
        s.onCapture = async () => { if (++looks === look) happen(s); };
        await s.watch.sweep();
        assert.ok(looks >= look, `${engine}, ${what}: ${looks} looks`);
        // Slow once, then quick: facts are read anew and the notice is right.
        assert.deepEqual(s.posts.length, what === 'slow, no telling' && look === 1 ? 1 : 0, `${engine}, ${what}, look ${look}`);
      }
    }
  }
});

// ── logs that are cut, replaced or half written ──

for (const engine of ['claude', 'codex'] as const) {
  const filler = Array.from({ length: 20 }, () => LOG[engine].noise[0]);

  test(`${engine}: a log cut or replaced after a notice: not told again of the same silence, told of the next`, async () => {
    const s = setup(engine);
    const r = s.raw;
    r.log(...filler, ...LOG[engine].start, ...LOG[engine].tool);
    await r.pass(7 * MIN, busy[engine]);
    assert.equal(r.posts.length, 1);
    // The same silence in a shorter log, seen by this run and by the next.
    writeFileSync(s.path, readFileSync(s.path, 'utf8').split('\n').slice(filler.length).join('\n'));
    await r.pass(20 * MIN, busy[engine]);
    r.restart();
    await r.pass(20 * MIN, busy[engine]);
    assert.equal(r.posts.length, 1);
    // Replaced by a shorter one with a later turn in it, silent as well.
    writeFileSync(s.path, '');
    r.log(LOG[engine].start[0], LOG[engine].tool[0]);
    await r.pass(4 * MIN, busy[engine]);
    assert.equal(r.posts.length, 1);
    await r.pass(20 * MIN, busy[engine]);
    assert.equal(r.posts.length, 2);
    // Emptied: nothing tells of a turn. Then a turn in it.
    writeFileSync(s.path, '');
    await r.pass(20 * MIN, busy[engine]);
    assert.equal(r.posts.length, 2);
    r.log(...LOG[engine].start, ...LOG[engine].tool);
    await r.pass(20 * MIN, busy[engine]);
    assert.equal(r.posts.length, 3);
  });

  test(`${engine}: a line is read once it is whole`, async () => {
    const last = { ...LOG[engine].end[engine === 'claude' ? 1 : 0], note: 'дроп ✻' };
    const line = Buffer.from(`${JSON.stringify({ ...last, timestamp: new Date(T0 + 4 * MIN).toISOString() })}\n`);
    const cut = line.indexOf(Buffer.from('✻')) + 1; // inside a character
    const s = await working(engine);
    await s.pass(4 * MIN, busy[engine]);
    appendFileSync(s.path, line.subarray(0, cut));
    await s.pass(20_000, busy[engine]);
    appendFileSync(s.path, line.subarray(cut));
    await s.pass(60 * MIN, busy[engine]);
    assert.deepEqual(s.posts, [], 'the end of the turn was read');
    // Never finished, also when it is there at first sight: the turn still runs.
    const t = await working(engine);
    appendFileSync(t.path, line.subarray(0, cut));
    t.restart();
    await t.pass(7 * MIN, busy[engine]);
    assert.equal(t.posts.length, 1);
  });
}
