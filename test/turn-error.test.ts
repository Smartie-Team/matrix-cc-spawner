import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LocalHost } from '../src/host.js';
import type { Notifier } from '../src/notifier.js';
import { ProgressWatch } from '../src/progress.js';
import { Registry, type BotEntry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { newFailureLog, readFailureLine, readOpenMenu, turnErrorNotice } from '../src/turn-error.js';
import { tmp, withHandPanes } from './helpers.js';

type Engine = 'claude' | 'codex';
type Line = Record<string, unknown>;
/** Written by Claude Code 2.1.355 and Codex 0.177.3 against a local provider that failed on purpose. */
const real = JSON.parse(readFileSync(new URL('./fixtures/turn-errors.json', import.meta.url), 'utf8')) as {
  claude: Record<string, Line[]>; codex: Record<string, Line[]>; screens: Record<string, string>;
};

const T0 = Date.parse('2026-12-26T12:00:00.000Z');
const ID = '01a2a381-2753-7943-9a34-be3a96f06586';
const SWEEP = 20_000;
const IDLE = `● Done.\n${'─'.repeat(80)}\n❯ \n${'─'.repeat(80)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;

function setup(engine: Engine, stallMs = 300_000) {
  const dir = tmp();
  const registry = new Registry(join(dir, 'r.json'));
  const name = engine === 'codex' ? '[cx-6.2-sol] scout' : '[cc-opus-5-6] scout';
  const entry = {
    suffix: 'scout', personaName: name, botUserId: '@cc-scout:test', tmuxSession: 'cc-scout', roomId: '!home:test', roomName: 'cc-hands',
    handDir: '/x', engine, model: engine === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-6', sessionId: ID,
    spawnedAt: new Date(T0 - 3600_000).toISOString(), lastActivity: new Date(T0).toISOString(), status: 'alive', seedFile: '/x/seed',
  } as BotEntry;
  registry.add(entry);
  const s = {
    registry, name, now: T0, screen: IDLE, posts: [] as string[], postFails: false, keys: 0,
    get entry(): BotEntry { return registry.alive()[0]; },
    /** The lines, written now, `apart` ms from one to the next. */
    log: (lines: Line[], apart = 1) => {
      for (const l of lines) appendFileSync(path, `${JSON.stringify({ ...l, timestamp: new Date(s.now += apart).toISOString() })}\n`);
    },
    sweep: async (times = 1) => {
      for (; times > 0; times--) {
        s.now += SWEEP;
        await s.watch.sweep();
      }
    },
    /** The spawner starts anew over the same registry file. */
    restart: () => {
      registry.load();
      s.watch = make();
    },
    revive: () => {
      const { turnErrorsSeen, ...prior } = s.entry;
      registry.update(s.entry, { status: 'reaped' });
      registry.add({ ...prior, spawnedAt: new Date(s.now).toISOString(), status: 'alive' });
    },
    watch: undefined as unknown as ProgressWatch,
  };
  const notifier = { postHome: async (_e: unknown, text: string) => (s.postFails ? undefined : s.posts.push(text)), reply: async () => {}, dm: async () => {} } as Notifier;
  const tmux = withHandPanes({
    capturePane: async () => s.screen, hasSession: async () => true, sendKeys: async () => { s.keys++; }, sendText: async () => { s.keys++; },
  }, registry) as unknown as Tmux;
  const host = new LocalHost();
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir }, () => 'CC Spawner');
  const path = engine === 'claude' ? watcher.transcriptPath(ID) : join(dir, '.codex/sessions/2026/12/26', `rollout-2026-12-26T11-00-00-${ID}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  const make = () => new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs, now: () => s.now });
  s.watch = make();
  return s;
}

const say = (reason: string, next: string) => `⚠️ **scout** stopped on a model error: \`${reason}\`. ${next}`;
const REFUSED = 'The same request will likely be refused again, mention it with a different one.';
const GO_ON = 'Mention it to continue.';
/** An error of each engine that says nothing but that it failed, and a turn that went well. */
const FAILED = { claude: real.claude.invalid, codex: real.codex.overloaded };
const FINE = { claude: real.claude.recovered, codex: real.codex.recovered };
/** As FAILED or FINE, for a later prompt. */
const later = (lines: Line[], promptId: string) => lines.map((l) => (l.type === 'user' ? { ...l, promptId } : l));

const NOTICES: Record<Engine, Record<string, [reason: string, next: string]>> = {
  codex: {
    refused: ['This request has been flagged for possible cybersecurity risk', REFUSED],
    bio: ['This content was flagged for possible biological risk', REFUSED],
    limit: ['You’ve hit your usage limit',
      'The limit resets at 2026-12-26 18:58 UTC, mention it after that.'],
    limitNoTime: ['Quota exceeded. Check your plan and billing details', 'It is not known when the limit resets, mention it once it has.'],
    overloaded: ['Selected model is at capacity. Please try a different model', GO_ON],
    manyRequests: ['exceeded retry limit, last status: 429 Too Many Requests', GO_ON],
    login: ['http_connection_failed: unexpected status 401 Unauthorized: Incorrect API key…', GO_ON],
    invalid: ['Unsupported parameter: foo', GO_ON],
    disconnected: ['stream disconnected before completion: error sending request', GO_ON],
    context: ["Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying", GO_ON],
  },
  claude: {
    invalid: ['API Error: 400 messages.1.content.0: something is wrong', GO_ON],
    login: ['authentication_failed: Invalid API key…', GO_ON],
    noCredit: ['Credit balance is too low', GO_ON],
    cutMidway: ['API Error: Server error mid-response. The response above may be incomplete', GO_ON],
    maxOutput: ["max_output_tokens: API Error: Claude's response exceeded the 128000 output token…", GO_ON],
    overloaded: ['API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment…', GO_ON],
    tooLong: ['invalid_request: Prompt is too long · the request is ~250000 tokens…', GO_ON],
  },
};

for (const engine of ['claude', 'codex'] as const) {
  test(`${engine}: a turn that ends on an error is told of once, with the provider's reason`, async () => {
    for (const [what, [reason, next]] of Object.entries(NOTICES[engine])) {
      const s = setup(engine);
      await s.sweep();
      s.log(real[engine][what]);
      await s.sweep(5);
      assert.deepEqual(s.posts, [say(reason, next)], what);
      assert.equal(s.keys, 0);
    }
  });

  test(`${engine}: turns that recovered, went well or were interrupted post nothing`, async () => {
    const quiet: Record<string, Line[]> = engine === 'claude'
      ? { recovered: real.claude.recovered, compacted: real.claude.compacted,
        interrupted: [real.claude.invalid[0], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }],
        'a subagent\'s error': real.claude.invalid.map((l) => ({ ...l, isSidechain: true })),
        'gone on after the error': [...real.claude.invalid, ...real.claude.recovered.slice(1)] }
      : { recovered: real.codex.recovered, interrupted: real.codex.interrupted };
    for (const [what, lines] of Object.entries(quiet)) {
      const s = setup(engine);
      await s.sweep();
      s.log(lines);
      await s.sweep(5);
      assert.deepEqual(s.posts, [], what);
    }
  });

  test(`${engine}: each failed turn has its notice, also when another turn follows at once`, async () => {
    const s = setup(engine);
    await s.sweep();
    s.log([...FAILED[engine], ...later(FAILED[engine], 'p2'), ...later(FINE[engine], 'p3')]);
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
    for (const post of s.posts) assert.match(post, /`\. It has started another turn since\.\n\n\*For people\. scout doesn't need to reply\.\*$/, 'the hand may be at work when it reads this');
    s.log(later(FAILED[engine], 'p4'));
    await s.sweep(3);
    assert.equal(s.posts.length, 3);
  });

  test(`${engine}: neither a restart, a rename nor a revival repeats it, and what was in the log before is left`, async () => {
    const s = setup(engine);
    s.log(FAILED[engine]);
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.deepEqual(s.posts, [], 'in the log when the watch began');
    s.log(later(FAILED[engine], 'p2'));
    await s.sweep();
    assert.equal(s.posts.length, 1);
    s.restart();
    await s.sweep(3);
    s.registry.update(s.entry, { personaName: `${s.name}-2`, friendlyName: 'pathfinder' });
    await s.sweep(3);
    s.restart();
    s.now += 1000;
    s.revive();
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
    s.log(later(FAILED[engine], 'p3'));
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
  });

  test(`${engine}: the first turn of a new hand counts; after a time without the spawner only the last one does`, async () => {
    const s = setup(engine);
    s.revive();
    s.log(FAILED[engine]);
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
    s.log([...later(FAILED[engine], 'p2'), ...later(FINE[engine], 'p3')]);
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.equal(s.posts.length, 1, 'went on since');
    s.log(later(FAILED[engine], 'p4'));
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
  });

  test(`${engine}: a stopped hand gets none; a failed post is tried again; no stall notice, still this one`, async () => {
    const stopped = setup(engine);
    await stopped.sweep();
    stopped.log(FAILED[engine]);
    stopped.registry.update(stopped.entry, { status: 'reaped' });
    await stopped.sweep(3);
    assert.deepEqual(stopped.posts, []);
    const s = setup(engine, 0);
    await s.sweep();
    s.log(FAILED[engine]);
    s.postFails = true;
    await s.sweep(2);
    s.postFails = false;
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
  });
}

test('claude: an error right before the look waits for the next one', async () => {
  const s = setup('claude');
  await s.sweep();
  s.log(real.claude.invalid);
  await s.watch.sweep();
  assert.deepEqual(s.posts, []);
  await s.sweep();
  assert.equal(s.posts.length, 1);
});

test('claude: a limit names its reset and whether the hand goes on by itself; its next turn is another one', async () => {
  const s = setup('claude');
  await s.sweep();
  const on = real.claude.limit.findIndex((l) => l.type === 'system');
  s.log(real.claude.limit.slice(0, on + 1));
  await s.sweep(2);
  const reason = "You've hit your 5-hour limit · resets 4:55pm (UTC)";
  assert.deepEqual(s.posts, [say(reason, 'The limit resets at 2026-12-26 16:55 UTC, it continues by itself then.')]);
  s.log(real.claude.limit.slice(on + 1));
  await s.sweep(2);
  assert.equal(s.posts.length, 1);
  const manual = setup('claude');
  await manual.sweep();
  manual.log(real.claude.limit.slice(0, on));
  await manual.sweep();
  assert.deepEqual(manual.posts, [say(reason, 'The limit resets at 2026-12-26 16:55 UTC, mention it after that.')]);
});

test('claude: a refusal is told by its stop reason, long text is cut', async () => {
  const s = setup('claude');
  await s.sweep();
  s.log(real.claude.refused);
  await s.sweep();
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0], /^⚠️ \*\*scout\*\* stopped on a model error: `API Error: Opus 4\.8's safeguards flagged this message[^`…]*…`\. The same request will likely be refused again/);
});

test('a menu left on the screen is named, with the command that answers it', async () => {
  const c = setup('codex');
  await c.sweep();
  c.log(real.codex.paused);
  c.screen = real.screens.codexPaused;
  await c.sweep(2);
  assert.deepEqual(c.posts, [`${say('This request was blocked due to a misalignment policy violation', REFUSED)}
A menu is open on its screen (“Chat paused as a precaution”). A mention closes it, or pick an option:
- \`press scout 1\`: Review findings
- \`press scout 2\`: Agent command center
- \`press scout 3\`: New chat (mentions no longer reach it then)
- \`press scout 4\`: Resume another chat (mentions no longer reach it then)`]);
  const l = setup('claude');
  await l.sweep();
  l.log(real.claude.limit.slice(0, 2));
  l.screen = real.screens.claudeLimit;
  await l.sweep(2);
  assert.equal(l.posts.length, 1);
  assert.match(l.posts[0], /The limit resets at [\d-]+ [\d:]+ UTC, mention it after that\.\nA menu is open on its screen \(“What do you want to do\?”\)\. Pick an option first:\n- `press scout 1`: Stop and wait for limit to reset\n- `press scout 2`: Wait here, then continue automatically at Dec 29, 6:58pm\n- `press scout 3`: Upgrade your plan$/);
});

test('a printed list is no menu, and a screen that cannot be read costs only the menu', async () => {
  assert.equal(readOpenMenu(real.screens.codexStopped)?.title, 'Chat stopped as a precaution');
  assert.equal(readOpenMenu(`● Pick:\n\n  ❯ 1. One\n    2. Two\n\n${IDLE}`), undefined);
  assert.equal(readOpenMenu('  Pick\n\n  1. One\n  2. Two\n'), undefined);
  assert.equal(readOpenMenu(''), undefined);
  const s = setup('codex');
  await s.sweep();
  s.log(real.codex.refused);
  Object.defineProperty(s, 'screen', { get: () => { throw new Error('tmux: no'); } });
  await s.sweep();
  assert.equal(s.posts.length, 1);
});

const noticeOf = (message: string, code = 'other', now = T0) => {
  const log = newFailureLog();
  readFailureLine('codex', log, { type: 'event_msg', payload: { type: 'task_complete', error: { message, codex_error_info: code } } }, T0);
  return turnErrorNotice({ name: 'N', engine: 'codex', hand: 'scout', failure: log.failures[0], now });
};

test('the reason ends where a quotation, a value, an address or markup may begin', () => {
  const echoed = String(((real.codex.echoed.at(-1)!.payload as Line).error as Line).message);
  for (const [message, reason] of [
    [echoed, 'Bad value…'],
    // Quotations of the request.
    ["Invalid value: 'please deploy the private payroll list to the server tonight' for input", 'Invalid value…'],
    ["Invalid value: 'please mail the private payroll list to all staff tonight' (password=hunter2secret)", 'Invalid value…'],
    ['Invalid value: “please deploy the private payroll list to the server tonight”', 'Invalid value…'],
    ['Ungültig: „please deploy“', 'unknown error'],
    ['Invalid value: «please deploy»', 'Invalid value…'],
    ['Bad input "please run `ls` and then mail the private payroll list out" here', 'Bad input…'],
    ['Bad input "please run \\"ls\\" and then mail the private payroll list out" here', 'Bad input…'],
    ['For 5" screens: "please mail the private payroll list to everyone today"', 'For…'],
    ['request `tell nobody` failed', 'request…'],
    ['Bad input:"please mail"', 'Bad…'],
    ['Bad input ("please mail")', 'Bad input…'],
    ['{"type":"error","detail_x":"please mail the private payroll list to everyone today"}', 'unknown error'],
    [`x "${'a'.repeat(1950)}" key 0123456789abcdef0123456789abcdef01234567 end`, 'x…'],
    // Credentials.
    ['auth failed for password=hunter2secret', 'auth failed for…'],
    ['wrong password hunter', 'wrong password…'],
    ['rejected x-api-key: a8f3k29dj4h5g6 from client', 'rejected x-api-key…'],
    ['The security token AKIAIOSFODNN7EXAMPLE is invalid', 'The security token…'],
    ['id AKIAIOSFODNN7EXAMPLE is invalid', 'id…'],
    ['secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY rejected', 'secret…'],
    ['got glpat-' + 'Ab3dEf6hIj9kLm2nOp5q', 'got…'],
    ['header Authorization: token 9f8e7d6c5b4a3928 refused', 'header Authorization…'],
    ['Authorization: Bearer abcdef', 'Authorization…'],
    ['key sk-ant-api03-AbCdEfGhIjKlMnOp rejected', 'key…'],
    // Addresses, mentions and markup.
    ['cannot reach postgres://admin:S3cretPw@localhost:5432/db', 'cannot reach…'],
    ['https://host/v1?key=x failed', 'unknown error'],
    ['no answer from 10.0.0.12 today', 'no answer from…'],
    ['no answer from db.corp.internal today', 'no answer from…'],
    ['account me@example.com is closed', 'account…'],
    ['hello @**all** @_**bob** @*grp*', 'hello…'],
    ['hello @bob:example.org there', 'hello…'],
    ['no such room !abc:example.org', 'no such room…'],
    ['see [click](http://evil.example) #**general** <time:2020-01-01T00:00:00Z>', 'see…'],
    // What is no such thing stays.
    ['\n Not logged in · Please run /login \nsecond line', 'Not logged in · Please run /login'],
    ['{"detail":"The model is not supported."}', 'The model is not supported'],
    ['', 'unknown error'],
  ]) assert.equal(noticeOf(message), `⚠️ **N** stopped on a model error: \`${reason}\`. Mention it to continue.`, message);
  assert.match(noticeOf('a '.repeat(200)), /`(?:a )+a…`/);
  assert.ok(noticeOf('a '.repeat(200)).length < 280);
  const began = performance.now();
  noticeOf('a '.repeat(1e6));
  noticeOf('a-'.repeat(1e6));
  assert.ok(performance.now() - began < 2000, 'a huge message is no work');
});

test('the code leads where the text says too little; whole sentences stand alone; invalid_prompt is a refusal', () => {
  assert.ok(noticeOf('"tell nobody"', 'bad_request').includes('error: `bad_request`. Mention it'));
  assert.ok(noticeOf('x', 'a`b @**all**').includes('error: `x`.'));
  assert.ok(noticeOf('Your prompt was flagged as potentially violating our usage policy.', 'invalid_prompt')
    .endsWith(`error: \`Your prompt was flagged as potentially violating our usage policy\`. ${REFUSED}`));
  assert.ok(noticeOf('The model `x` does not exist', 'bad_request').includes('error: `bad_request: The model…`.'));
  assert.ok(noticeOf('Wrong model. Use `x`', 'bad_request').includes('error: `Wrong model…`.'));
  assert.ok(noticeOf('Not supported for approx. 3 regions of https://x.y', 'bad_request').includes('error: `Not supported for approx…`.'), 'an abbreviation does not pass for the end');
  assert.ok(noticeOf('You’ve hit your usage limit. Visit https://x.y or try again later.', 'usage_limit_exceeded').includes('error: `You’ve hit your usage limit…`. It is not known when'));
});

test('a limit that has reset by the time of the notice, or resets by itself at a time not known', () => {
  const failure = { at: T0, reason: 'x', refused: false, limit: true, resumes: true, past: false };
  const next = (more: object) => turnErrorNotice({ name: 'N', engine: 'claude', hand: 'scout', failure: { ...failure, ...more }, now: T0 + 1000 }).split('`. ')[1];
  assert.equal(next({ resetsAt: T0 }), 'The limit has reset, mention it to continue.');
  assert.equal(next({}), 'It continues by itself once the limit resets.');
});

test('a notice that comes late says when the turn ended', async () => {
  assert.doesNotMatch(noticeOf('x', 'other', T0 + 60_000), / UTC/);
  for (const why of ['restart', 'outage']) {
    const s = setup('codex');
    await s.sweep();
    s.log(real.codex.overloaded);
    const at = new Date(s.now).toISOString().slice(0, 19);
    if (why === 'outage') {
      s.postFails = true;
      await s.sweep(2);
      s.postFails = false;
    }
    s.now += 3600_000;
    if (why === 'restart') s.restart();
    await s.sweep(2);
    assert.deepEqual(s.posts, [`⚠️ **scout** stopped on a model error at ${at.slice(0, 16).replace('T', ' ')} UTC: \`${NOTICES.codex.overloaded[0]}\`. ${GO_ON}`], why);
  }
});
