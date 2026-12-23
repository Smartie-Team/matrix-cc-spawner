import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SpawnerActions } from '../src/actions.js';
import type { SpawnerConfig } from '../src/config.js';
import { ControlState, ZulipControl } from '../src/control.js';
import { ZulipNotifier } from '../src/notifier.js';
import type { ZulipClient } from '../src/zulip.js';

/**
 * Gives a fake tmux its `sessionPanes`: every session is one pane, its id is
 * the session's name (so a fake's screens and keys stay keyed by session), and
 * tmux's record of what it was started with names the conversation of every
 * hand in `registry` — as the launcher starts a hand's pane. `sendIfAlone`
 * goes to the fake's own sendText and sendKeys.
 */
export function withHandPanes<T extends object>(tmux: T, registry: { all(): readonly { sessionId: string; seedFile?: string }[] }): T {
  const fake = tmux as T & { capturePane?: (pane: string, lines?: number, styled?: boolean) => Promise<string>; sessionPanes?: unknown;
    sendKeys?: (pane: string, ...keys: string[]) => Promise<void>; sendText?: (pane: string, text: string) => Promise<void>; sendIfAlone?: (pane: string, ...args: string[]) => Promise<boolean> };
  fake.sendIfAlone ??= async (pane: string, ...args: string[]) => {
    await (args[0] === '-l' ? fake.sendText!(pane, args[2]) : fake.sendKeys!(pane, ...args));
    return true;
  };
  if (typeof fake.sessionPanes === 'function') return tmux; // a real Tmux, or a fake with panes of its own
  fake.sessionPanes = async (name: string, capture?: string, styled?: boolean) => ({
    panes: [{ id: name, dead: false, synchronized: false, command: registry.all().map((e) => `test -r '${e.seedFile}' && exec env claude --resume '${e.sessionId}'`).join('; ') }],
    ...(capture !== undefined ? { screen: await fake.capturePane!(capture, 0, styled) } : {}),
  });
  return tmux;
}

export function tmp(prefix = 'ccsp-'): string {
  // Short base: tmux sockets have a ~104-byte path limit on macOS.
  return mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), prefix));
}

/**
 * A stand-in for `claude`: records argv and the env vars we care about into
 * <dir>/<session-or-resume id>.json, optionally shows a startup screen first
 * (waiting for one keypress), then shows the ready status line and idles.
 */
export function fakeClaude(dir: string, screen: 'none' | 'api-key' | 'api-key-arrows' | 'bypass' = 'none'): string {
  const path = join(dir, 'fake-claude');
  const screens: Record<string, string> = {
    none: '',
    'api-key': `printf 'Detected a custom API key in your environment\\n Do you want to use this API key?\\n   1. Yes\\n ❯ 2. No (recommended)\\n'; IFS= read -r -n 1 k; echo "picked=$k" >> "${dir}/keys"; clear`,
    // 2.1.312: no digits; read keys until Enter, record them.
    'api-key-arrows': `printf 'Detected a custom API key in your environment\\n Do you want to use this API key?\\n   Yes\\n ❯ No (recommended)\\n Enter to confirm · Esc to cancel\\n'; ks=""; while IFS= read -r -s -n 1 k; do [ -z "$k" ] && break; ks="$ks$k"; done; printf '%s' "$ks" | od -An -c | tr -s ' ' >> "${dir}/keys"; clear`,
    bypass: `printf 'WARNING: Claude Code running in Bypass Permissions mode\\n ❯ 1. No, exit\\n   2. Yes, I accept\\n'; sleep 60`,
  };
  writeFileSync(
    path,
    `#!/usr/bin/env bash
id=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--session-id" ] || [ "$prev" = "--resume" ]; then id="$a"; fi
  prev="$a"
done
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1], JSON.stringify({argv: process.argv.slice(2), env: {MCPL_BRIDGE_CONFIG: process.env.MCPL_BRIDGE_CONFIG, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, ANTHROPIC_CUSTOM_HEADERS: process.env.ANTHROPIC_CUSTOM_HEADERS, CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL}}))' "${dir}/run-$id.json" "$@"
${screens[screen]}
printf '\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\n'
sleep 600
`,
  );
  chmodSync(path, 0o755);
  return path;
}

export function testConfig(dir: string, overrides: Partial<SpawnerConfig> = {}): SpawnerConfig {
  const envFile = join(dir, 'agents.env');
  writeFileSync(envFile, 'ANTHROPIC_API_KEY=gate-token-from-env-file\nCLAUDE_CODE_EFFORT_LEVEL=low\n');
  return {
    spawnerRc: join(dir, 'spawner.zuliprc'),
    adminRc: join(dir, 'admin.zuliprc'),
    allowedStreams: ['cc-hands'],
    allowedUsers: [1],
    allowedGroups: [],
    allowedResidents: [],
    devMode: true,
    tmuxSocket: join(dir, 'tmux.sock'),
    maxSessions: 5,
    inactivityMs: 24 * 3600_000,
    reapIntervalMs: 600_000,
    watchIntervalMs: 20_000,
    paneRows: 50,
    paneMaxRows: 1000,
    projectDir: dir,
    agentsHome: join(dir, 'home'),
    handsDir: join(dir, 'hand-files'),
    agentsEnvFile: envFile,
    claudeBin: overrides.claudeBin ?? fakeClaude(dir),
    nodeBin: 'node',
    zulipMcp: '/opt/zulip_mcp/build/index.js',
    bridgePlugin: 'mcpl-bridge@mcpl-bridge-dev',
    attributionHeaders: { 'x-origin': 'cc-spawner', 'x-channel': '{hand}', 'x-counterparty': '{spawnedBy}' },
    handDmAllowlist: [],
    catchupLimit: 500,
    ...overrides,
  };
}

/** Real-tmux integration is opt-in. Default npm test must be offline-only. */
export const integrationEnabled = process.env.CC_SPAWNER_INTEGRATION === '1';
export const integrationTest: typeof test = integrationEnabled ? test : test.skip;

/** Mention the spawner in #cc-hands > home and return what it posts there: the
 *  message goes in as a Zulip event and the reply out through the real control
 *  loop, command parser, actions and notifier. Only the Zulip API is a fake. */
export async function sayInTopic(actions: SpawnerActions, config: SpawnerConfig, text: string, userId = 1): Promise<string> {
  let posted: (content: string) => void = () => {};
  const reply = new Promise<string>((r) => { posted = r; });
  const message = { id: 1, type: 'stream', sender_id: userId, sender_full_name: 'Tester', sender_email: '', content: `@**CC Spawner** ${text}`,
    display_recipient: 'cc-hands', stream_id: 7, subject: 'home', timestamp: 1 };
  const batches = [[{ id: 1, type: 'message', flags: ['mentioned'], message }]];
  const client = {
    me: async () => ({ user_id: 42, full_name: 'CC Spawner', email: '', is_bot: true, role: 400 }),
    register: async () => ({ queue_id: 'q', last_event_id: -1, max_message_id: 0 }),
    user: async (id: number) => ({ user: { user_id: id, full_name: 'Tester', email: '', is_bot: false, is_active: true } }),
    events: async () => {
      if (!batches.length) await new Promise((r) => setTimeout(r, 20));
      return { events: batches.shift() ?? [] };
    },
    sendStream: async (stream: string, topic: string, content: string) => { posted(`#${stream} > ${topic}\n${content}`); return 2; },
  } as unknown as ZulipClient;
  const control = new ZulipControl(client, actions, new ZulipNotifier(client), config, new ControlState(join(tmp(), 'state.json')));
  await control.start();
  try {
    const [where, ...rest] = (await reply).split('\n');
    if (where !== '#cc-hands > home') throw new Error(`posted to ${where}`);
    return rest.join('\n');
  } finally {
    control.stop();
  }
}

/** What a note in a hand's topic must be, for a hand that reads it later.
 *  `caller`: it is a command's reply, which starts with their silent mention. */
export function assertNoteForPeople(posted: string, name: string, caller?: string): void {
  const silent = caller ? `@_**${caller}** ` : '';
  assert.ok(posted.startsWith(silent), posted);
  const text = posted.slice(silent.length);
  assert.match(text, /^ℹ️ Automatic status note for people — at <time:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ>, /, 'says what it is, and when');
  assert.ok(text.endsWith(`**${name}** has nothing to do or answer here.`), text);
  assert.doesNotMatch(text, /@/, 'wakes nobody');
  assert.doesNotMatch(text, /\b(you|your|yours|please)\b/i, 'speaks to no hand');
  assert.doesNotMatch(text, /\b(is|are) (stuck|running|working|making)\b/i, 'reports what was observed, not what is');
  // Commands are only ever offered to people.
  for (const sentence of text.split(/(?<=\.)\s/)) if (/`(peek|interrupt|answer|press)/.test(sentence)) assert.match(sentence, /^People (can|who)/, sentence);
  assert.ok(text.length < 520, `${text.length} characters`);
}
