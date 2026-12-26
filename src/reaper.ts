/**
 * Reaper (ported from cc-spawner) — periodic sweep over alive hands plus the
 * startup reconcile.
 *
 * A hand is idle when, for `inactivityMs`, it neither showed PUBLIC Zulip
 * activity (its posts/reactions) nor worked, by its session logs (Claude, Codex:
 * progress.ts, worked) or its runtime (agy). What its screen shows does not
 * count. Before reaping, Zulip itself is asked for the hand's newest message, so
 * an outage of the spawner's event queue never reaps an active hand; and a log that cannot be found or read keeps it. So does a
 * question or permission prompt the spawner knows to be open, and the mark
 * `keepOpen`. Reaping keeps the identity: the bot, its files and its transcript stay.
 *
 * Also warns once when a hand has said nothing at all since launch — the sign
 * of a hand that never connected to Zulip.
 */
import type { SpawnerConfig } from './config.js';
import { isPlausibleMessageTime } from './activity-time.js';
import { reviveCommand } from './commands.js';
import { peekLine, shortName, statusNote } from './notices.js';
import type { Notifier } from './notifier.js';
import type { BotEntry, Registry } from './registry.js';
import type { Tmux } from './tmux.js';

/** agy hands have no tmux session: the spawner's ACP runtime owns them. */
export interface AgyHands {
  owns(entry: Pick<BotEntry, 'engine'>): boolean;
  /** Respawn + session/load after a spawner restart; degrades on failure. */
  resume(entry: BotEntry): Promise<void>;
  stop(key: string): Promise<void>;
  /** Epoch ms of the last thing it did in this run; now while it has something to do. */
  lastWorkAt(key: string): number | undefined;
}

const log = (msg: string) => console.log(`${new Date().toISOString()} [reaper] ${msg}`);

/** Epoch ms of the newest message a hand's bot sent, anywhere, or undefined. */
export type LastPostLookup = (entry: Pick<BotEntry, 'botUserId' | 'botEmail'>) => Promise<number | undefined>;

/** Did a hand in tmux do anything in the last `ms`? Rejects when that cannot be told. */
export type WorkLookup = (entry: BotEntry, ms: number) => Promise<boolean>;

export const SILENCE_WARN_MS = 10 * 60_000;
/** The turn that made a hand's last post may go on for this long after it and
 *  still count as that post, when the notice tells the time without work. */
const POST_TURN_MS = 5 * 60_000;

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.floor(hours / 24)} days`;
}

export class Reaper {
  constructor(
    private readonly registry: Registry,
    private readonly tmux: Tmux,
    private readonly notifier: Notifier,
    private readonly config: Pick<SpawnerConfig, 'inactivityMs'>,
    private readonly lastPost: LastPostLookup,
    private readonly worked: WorkLookup,
    private readonly agy?: AgyHands,
  ) {}

  /** Startup: align the registry with tmux. Silent (no Zulip spam). */
  async reconcile(): Promise<void> {
    for (const entry of this.registry.provisioning()) {
      // The daemon died mid-spawn. Whatever got started is not tracked: stop it.
      log(`reconcile: ${entry.personaName} was mid-spawn — stopping whatever started`);
      this.registry.update(entry, { status: 'cleanup', endReason: 'interrupted during spawn (spawner restarted)' });
      await this.retryCleanup(entry);
    }
    for (const entry of this.registry.alive()) {
      if (this.agy?.owns(entry)) {
        // Their children died with the previous spawner run: restore each
        // session in the background (degraded with a notice if it cannot be).
        if (!entry.degraded) {
          log(`reconcile: ${entry.personaName} is an agy hand — restoring its session`);
          void this.agy.resume(entry).catch((err) => log(`reconcile: ${entry.personaName} restore failed: ${(err as Error).message}`));
        }
        continue;
      }
      if (!(await this.tmux.hasSession(entry.tmuxSession))) {
        log(`reconcile: ${entry.personaName} tmux session gone — marking died`);
        this.registry.update(entry, { status: 'reaped', endReason: 'died' });
      }
    }
    const known = new Set(this.registry.alive().map((e) => e.tmuxSession));
    for (const session of await this.tmux.listSessions()) {
      if (session.startsWith('cc-') && !known.has(session)) {
        log(`reconcile: unknown tmux session ${session} (cc- prefix, not in registry) — leaving it alone`);
      }
    }
  }

  /** Kill a cleanup-pending session; only a confirmed kill frees the name. */
  private async retryCleanup(entry: BotEntry): Promise<void> {
    try {
      if (this.agy?.owns(entry)) await this.agy.stop(entry.tmuxSession);
      else await this.tmux.killSession(entry.tmuxSession);
      this.registry.update(entry, { status: 'failed' });
    } catch (err) {
      log(`cleanup of ${entry.tmuxSession} still failing: ${(err as Error).message}`);
    }
  }

  async sweep(): Promise<void> {
    for (const entry of this.registry.cleanup()) await this.retryCleanup(entry);
    for (const entry of this.registry.alive()) {
      try {
        await this.check(entry);
      } catch (err) {
        // tmux/sudo/Zulip trouble is not evidence of death or silence — retry next round.
        log(`sweep error for ${entry.personaName}: ${(err as Error).message}`);
      }
    }
  }

  private async check(entry: BotEntry): Promise<void> {
    // agy liveness is the runtime's: it restores or degrades the hand itself.
    if (!this.agy?.owns(entry) && !(await this.tmux.hasSession(entry.tmuxSession))) {
      log(`${entry.personaName}: session died`);
      this.registry.update(entry, { status: 'reaped', endReason: 'died' });
      await this.notifier.postHome(entry, this.closed(entry, `⚠️ **${shortName(entry)}** exited on its own.`));
      return;
    }

    const sinceSpawn = Date.now() - Date.parse(entry.spawnedAt);
    if (!entry.firstPostAt && !entry.silenceWarned && sinceSpawn > SILENCE_WARN_MS) {
      // Lookup failure is uncertainty, not silence: sweep logs it and retries.
      const posted = await this.lastPost(entry);
      // Match event intake: floor spawn to Zulip's seconds so same-second
      // startup posts also count when recovered through the history fallback.
      if (isPlausibleMessageTime(posted) && posted >= Math.floor(Date.parse(entry.spawnedAt) / 1000) * 1000) {
        this.registry.update(entry, { firstPostAt: new Date(posted).toISOString() });
      } else if (!entry.firstPostAt) { // An event may have arrived during the lookup.
        this.registry.update(entry, { silenceWarned: true });
        await this.notifier.postHome(entry, statusNote(shortName(entry),
          `⚠️ **${shortName(entry)}** has not posted anything in the ${formatDuration(sinceSpawn)} since it started. It may not be connected to Zulip.\n${peekLine(entry, this.registry.commandTarget(entry))}`));
      }
    }

    const { inactivityMs } = this.config;
    const last = () => Date.parse(entry.lastActivity) || 0;
    if (Date.now() - last() <= inactivityMs) return;
    // Our own view says idle; ask Zulip before acting on it.
    const posted = await this.lastPost(entry);
    if (isPlausibleMessageTime(posted) && posted > last()) {
      this.registry.update(entry, { lastActivity: new Date(posted).toISOString() });
    }
    if (entry.keepOpen || entry.pendingQuestion || Date.now() - last() <= inactivityMs) return;
    // agy: nothing is awaited between this look and the stop, so no wake gets in between.
    if (this.agy?.owns(entry) ? Date.now() - (this.agy.lastWorkAt(entry.tmuxSession) ?? 0) <= inactivityMs : await this.worked(entry, inactivityMs)) return;
    // A post may have arrived meanwhile.
    if (Date.now() - last() <= inactivityMs) return;

    log(`${entry.personaName}: idle ${formatDuration(Date.now() - last())} — reaping`);
    const agyWorkAt = this.agy?.owns(entry) ? this.agy.lastWorkAt(entry.tmuxSession) ?? 0 : undefined;
    if (this.agy?.owns(entry)) await this.agy.stop(entry.tmuxSession);
    else await this.tmux.killSession(entry.tmuxSession);
    this.registry.update(entry, { status: 'reaped', endReason: 'reaped-idle' });
    let idleMs = Date.now() - Math.max(last(), agyWorkAt ?? 0);
    // It may have worked on after its last post: then only the limit is certain.
    if (agyWorkAt === undefined && (await this.worked(entry, idleMs - POST_TURN_MS).catch(() => true))) idleMs = inactivityMs;
    await this.notifier.postHome(entry, this.closed(entry, `💤 **${shortName(entry)}** closed after ${formatDuration(idleMs)} without work.`));
  }

  private closed(entry: BotEntry, what: string): string {
    return `${what} Its conversation and files are kept.\n- \`${reviveCommand(entry.model, entry.engine, this.registry.commandTarget(entry))}\`: bring it back`;
  }
}
