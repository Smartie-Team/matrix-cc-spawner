/**
 * matrix-cc-spawner daemon — spawns, tracks and reaps Claude Code and Codex
 * hands on command from Matrix. See README.md.
 *
 *  - The appservice token (`hands` appservice, namespace @cc-.*) creates the
 *    spawner's own user and every hand's user and device (provision.ts).
 *  - The spawner listens and speaks through its own matrix-mcp session
 *    (mcpl-client.ts): an E2EE device of its own, cross-signed, that joins a
 *    room only on an allowed user's invitation.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { AbsentMentions } from './absent.js';
import { SpawnerActions } from './actions.js';
import { AGY_FAILURE, AgyRuntime } from './agy.js';
import { queueCodex } from './codex.js';
import { CodexWake } from './codex-wake.js';
import { handInviteFrom, loadConfig, REGISTRY_PATH, STALL_NOTICE_DEFAULT_MS, STATE_DIR, type SpawnerConfig } from './config.js';
import { MatrixControl } from './control.js';
import { makeHost } from './host.js';
import { ClaudeLauncher } from './launcher.js';
import { loadAppservice, MatrixApi, type DeviceCreds } from './matrix.js';
import { McplLink, type McplChildSpec } from './mcpl-client.js';
import { matrixDisplayName } from './names.js';
import { MatrixNotifier, type MatrixSender } from './notifier.js';
import { ProgressWatch } from './progress.js';
import { Provisioner } from './provision.js';
import { Reaper } from './reaper.js';
import { Registry } from './registry.js';
import { termsOf } from './terms.js';
import { Tmux } from './tmux.js';
import { TranscriptWatcher } from './transcript-watch.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [spawner] ${msg}`);

/** One daemon per state dir: two would race on tmux and the registry. */
function acquireLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          /* gone */
        }
      };
    } catch {
      const pid = Number(existsSync(path) ? readFileSync(path, 'utf8').trim() : NaN);
      let alive = false;
      try {
        if (Number.isInteger(pid) && pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        /* not running */
      }
      if (alive) throw new Error(`another spawner is running (pid ${pid}, lock ${path})`);
      unlinkSync(path); // stale
    }
  }
  throw new Error(`could not take the lock ${path}`);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The spawner's own user and device: created/logged in with the appservice token, kept in the state dir. */
export async function spawnerDevice(api: MatrixApi, cfg: SpawnerConfig, path: string): Promise<DeviceCreds> {
  const userId = api.userId(cfg.spawnerLocalpart);
  await api.register(cfg.spawnerLocalpart);
  if ((await api.displayName(userId)) !== cfg.spawnerDisplayName) await api.setDisplayName(userId, cfg.spawnerDisplayName);
  let recorded: DeviceCreds | undefined;
  if (existsSync(path)) recorded = JSON.parse(readFileSync(path, 'utf8')) as DeviceCreds;
  if (recorded && recorded.user_id === userId && recorded.homeserver === api.homeserver) {
    const who = await api.whoami(recorded.access_token);
    if (who?.user_id === userId && who.device_id === recorded.device_id) return recorded;
  }
  // Same device id when there is one: its keys are in the same store.
  const creds = await api.login(userId, recorded?.user_id === userId ? recorded.device_id : 'SPAWNER', cfg.spawnerDisplayName);
  writeFileSync(path, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  return creds;
}

/** The spawner's matrix-mcp: listener with raw content, invitations from allowed users only, few tools. */
export function spawnerChild(cfg: SpawnerConfig, stateDir: string): McplChildSpec {
  return {
    command: cfg.matrixMcpBin,
    args: ['serve'],
    env: {
      HOME: process.env.HOME ?? cfg.agentsHome,
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      MATRIX_MCP_CONFIG: join(stateDir, 'spawner-matrix.json'),
      MATRIX_MCP_DATA_DIR: join(stateDir, 'spawner-store'),
      MATRIX_MCPL_STATE_DIR: join(stateDir, 'spawner-listener'),
      MATRIX_MCPL_INVITE_FROM: handInviteFrom({ allowedUsers: cfg.allowedUsers, allowedResidents: cfg.allowedResidents }).join(','),
      MATRIX_MCPL_RAW_CONTENT: '1',
      // The spawner says itself where each post goes, and lists rooms, not threads.
      MATRIX_MCPL_THREAD_CHANNELS: '0',
      MATRIX_MCPL_FOLLOW_THREADS: '0',
      MATRIX_MCP_TOOLS: 'matrix_whoami,matrix_send_message,matrix_create_dm,matrix_get_room_info,matrix_share_room_history',
      // Earlier room keys go only to users of the hands' namespace (MSC4268 bundles).
      ...(cfg.spawnerUserId ? { MATRIX_MCP_SHARE_HISTORY_TO: `@${escapeRe(cfg.handPrefix)}.*:${escapeRe(cfg.spawnerUserId.slice(cfg.spawnerUserId.indexOf(':') + 1))}` } : {}),
      ...(cfg.botUsers ? { MATRIX_MCPL_BOT_USERS: cfg.botUsers } : {}),
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const release = acquireLock(join(STATE_DIR, 'spawner.lock'));

  const api = new MatrixApi(loadAppservice(config.appserviceFile));
  const me = await spawnerDevice(api, config, join(STATE_DIR, 'spawner-matrix.json'));
  log(`spawner user ${me.user_id}, device ${me.device_id}`);
  config.spawnerUserId = me.user_id;

  const registry = new Registry(REGISTRY_PATH);
  registry.load();
  const host = makeHost(config.agentsUser);
  const tmux = new Tmux(host, config.tmuxSocket);
  const provisioner = new Provisioner(api, me.user_id);
  const launcher = new ClaudeLauncher(config, tmux);

  let control: MatrixControl | undefined;
  let codexWake: CodexWake | undefined;
  let agy: AgyRuntime | undefined;
  const link = new McplLink(spawnerChild(config, STATE_DIR), (messages) => {
    // Every post counts as an agy hand's answer, also past the bot-to-bot cap (which stops wakes only).
    for (const m of messages) agy?.onMessage(m);
    control?.onIncoming(messages);
  });
  const sender: MatrixSender = {
    async send(roomId, body, opts = {}) {
      const r = await link.callTool('matrix_send_message', {
        room_id: roomId, body, ...(opts.threadId ? { thread_id: opts.threadId } : {}), mentions: opts.mentions ?? [],
      });
      if (typeof r.event_id !== 'string') throw new Error('matrix_send_message returned no event id');
      return r.event_id;
    },
    async serverTime(roomId, eventId) {
      return (await api.event(me.user_id, roomId, eventId)).origin_server_ts;
    },
    async directRoom(userId) {
      const r = await link.callTool('matrix_create_dm', { user_id: userId, encrypted: true });
      if (typeof r.room_id !== 'string') throw new Error('matrix_create_dm returned no room id');
      return r.room_id;
    },
  };
  const notifier = new MatrixNotifier(sender, termsOf(config));
  const watcher = new TranscriptWatcher(
    registry,
    host,
    tmux,
    notifier,
    { agentsHome: config.agentsHome, projectDir: config.projectDir, claudeConfigDir: config.claudeConfigDir },
    () => control?.name ?? config.spawnerDisplayName,
    { rows: config.paneRows, maxRows: config.paneMaxRows },
  );
  const agyHands = agy = new AgyRuntime({ cfg: config, registry, notifier, host });
  const progress = new ProgressWatch({
    registry, host, tmux, notifier, watcher, agy: agyHands, agentsHome: config.agentsHome, stallMs: config.stallNoticeMs ?? STALL_NOTICE_DEFAULT_MS,
  });
  const reaper = new Reaper(registry, tmux, notifier, config, (e) => provisioner.lastPostOf(e.botUserId), (e, ms) => progress.worked(e, ms), agyHands);
  codexWake = new CodexWake(registry, notifier, (e) => matrixDisplayName(e), (e, text) => queueCodex(host, config, e.sessionId, text));
  // agy hands: same addressing predicate and queue bound; a wake is one ACP turn.
  const agyWake = new CodexWake(registry, notifier, (e) => matrixDisplayName(e), (e, text) => agyHands.prompt(e, text),
    undefined, undefined, 'agy', AGY_FAILURE);
  const actions = new SpawnerActions({
    config,
    registry,
    host,
    tmux,
    provisioner,
    launcher,
    notifier,
    watcher,
    realm: api.serverName,
    codexWake,
    prepareDevice: async (p) => {
      await host.exec('env', [`HOME=${config.agentsHome}`, `MATRIX_MCP_CONFIG=${p.matrixConfig}`, `MATRIX_MCP_DATA_DIR=${p.storeDir}`,
        `MATRIX_MCP_HISTORY_FROM=${me.user_id}`, config.matrixMcpBin, 'e2ee', 'setup', '--cross-sign']);
    },
    shareHistory: async (roomId, userId, deviceId) => {
      const r = await link.callTool('matrix_share_room_history', { room_id: roomId, user_id: userId, device_ids: [deviceId] });
      return { shared: r.shared === true, sessions: typeof r.sessions === 'number' ? r.sessions : undefined, reason: typeof r.reason === 'string' ? r.reason : undefined };
    },
    agy: agyHands,
    agyWake,
    codexBoundary: async (e) => {
      // The newest message in the home room, by server time: the hand's own catch-up ends there.
      const { chunk } = await api.recentEvents(me.user_id, e.roomId, 1);
      return chunk[0]?.origin_server_ts ?? Date.now();
    },
  });
  const handName = (userId: string) => {
    const entry = registry.currentHands().find((e) => e.botUserId === userId);
    return entry ? matrixDisplayName(entry) : undefined;
  };
  control = new MatrixControl(
    { userId: me.user_id, displayName: config.spawnerDisplayName },
    actions,
    notifier,
    config,
    () => link.connectedAt,
    (roomId) => link.roomLabel(roomId),
    handName,
    { onMessage: (m) => { codexWake?.onMessage(m); agyWake.onMessage(m); } },
    new AbsentMentions(registry, notifier, (userId) => api.joinedRooms(userId)),
  );

  await actions.enqueue(() => reaper.reconcile());
  await link.start();
  log(`listening as ${me.user_id} in ${link.channels.size} room(s)`);

  const timers = [
    setInterval(() => void actions.enqueue(() => reaper.sweep()), config.reapIntervalMs),
    setInterval(() => void actions.enqueue(() => watcher.sweep()), config.watchIntervalMs),
  ];
  // Not on that queue: a slow look at a log or a screen must not hold up dialogs and commands.
  const stopProgress = progress.start(config.watchIntervalMs);

  const shutdown = (sig: string) => {
    log(`${sig} — shutting down (hands keep running)`);
    for (const t of timers) clearInterval(t);
    stopProgress();
    link.stop();
    registry.save();
    // agy children belong to this process; they are restored (session/load) on the next start.
    void agyHands.shutdown().finally(() => {
      release();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`${new Date().toISOString()} [spawner] fatal: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
