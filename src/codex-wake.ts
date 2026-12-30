import { inHome, type BotEntry, type Registry } from './registry.js';
import type { IncomingMessage } from './mcpl-client.js';
import type { Notifier } from './notifier.js';
import { QUEUE_FAILURE } from './codex.js';

/** Engines whose hands are woken by the spawner (no MCPL push channel). */
export type WakeEngine = 'codex' | 'agy';

/**
 * Is this message, in the hand's home (its room, or one thread), addressed to the hand the spawner wakes (Codex, agy)? Its intentional
 * mentions say so; a client that sends none (old clients) names the hand's id
 * or display name at a word boundary — the rule matrix-mcp applies for a
 * Claude hand. The spawner reads the message decrypted, as a room member.
 */
export function addressed(e: BotEntry, m: IncomingMessage, displayName?: string, engine: WakeEngine = 'codex'): boolean {
  if (e.engine !== engine || e.status !== 'alive' || !inHome(e, m) || m.sender === e.botUserId || m.undecryptable || m.editOf) return false;
  if (m.mentionedUserIds !== undefined) return m.mentionedUserIds.includes(e.botUserId);
  const text = m.body.toLowerCase();
  const local = e.botUserId.slice(1, e.botUserId.indexOf(':'));
  return [e.botUserId, local, displayName ?? ''].some((name) => name !== '' &&
    new RegExp(`(?<![\\w@])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`).test(text));
}
const MAX_PENDING = 20;
const NOTICE_INTERVAL_MS = 60_000;

export class CodexWake {
  private startup = new Map<BotEntry, { promise: Promise<void>; resolve: () => void }>();

  /** Release startup intake only after the session id and boundary are durable. */
  ready(e: BotEntry): void {
    this.startup.get(e)?.resolve();
    this.startup.delete(e);
  }

  private candidates = new Map<BotEntry, IncomingMessage[]>();
  private checks = new Map<BotEntry, Promise<void>>();
  private pending = new Map<BotEntry, number>();
  private tails = new Map<BotEntry, Promise<void>>();
  private lastNotice = new WeakMap<BotEntry, number>();
  private notifying = new WeakSet<BotEntry>();
  constructor(private registry: Registry, private notifier: Notifier,
    private displayName: (e: BotEntry) => string | undefined,
    private queue: (e: BotEntry, text: string) => Promise<void>,
    private delay = () => new Promise<void>((r) => setTimeout(r, 1000)),
    private now = Date.now,
    /** Same predicate, queue and notices for agy hands (one instance per engine). */
    private engine: WakeEngine = 'codex',
    private failure = QUEUE_FAILURE) {}

  private get tag(): string {
    return `[${this.engine} wake]`;
  }

  onMessage(m: IncomingMessage): void {
    for (const e of [...this.registry.alive(), ...(this.registry.provisioning?.() ?? [])]) {
      if (e.engine !== this.engine || m.roomId !== e.roomId || m.sender === e.botUserId) continue;
      // A hand still starting has its old home on record: addressed() decides once it is up.
      if (e.status === 'alive' && !inHome(e, m)) continue;
      if (e.status === 'provisioning' && !this.startup.has(e)) {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => { resolve = r; });
        this.startup.set(e, { promise, resolve });
      }
      let candidates = this.candidates.get(e);
      if (!candidates) {
        candidates = [];
        this.candidates.set(e, candidates);
      }
      // Retain the newest candidates, so a burst of ambient messages cannot
      // reserve all intake slots against the next mention. Addressing is
      // decided after startup: overload must never post to chat.
      if (candidates.length >= MAX_PENDING) {
        candidates.shift();
        console.warn(`${this.tag} addressing intake full; dropped oldest candidate`);
      }
      candidates.push(m);
      if (!this.checks.has(e)) {
        const check = Promise.resolve().then(async () => {
          try {
            await this.startup.get(e)?.promise;
            while (candidates.length && e.status === 'alive') {
              const candidate = candidates.shift()!;
              if (candidate.timestampMs <= (e.codexCatchupThrough ?? 0)) continue;
              if (addressed(e, candidate, this.displayName(e), this.engine)) await this.admit(e, candidate);
            }
          } finally {
            this.candidates.delete(e);
            this.checks.delete(e);
          }
        });
        this.checks.set(e, check);
      }
    }
  }

  /** Only confirmed addressed messages may consume wake slots or post errors. */
  private async admit(e: BotEntry, own: IncomingMessage): Promise<void> {
    if ((this.pending.get(e) ?? 0) >= MAX_PENDING) {
      await this.notice(e);
      return;
    }
    this.pending.set(e, (this.pending.get(e) ?? 0) + 1);
    const next = (this.tails.get(e) ?? Promise.resolve()).then(async () => {
      if (e.status !== 'alive') return;
      if (!e.sessionId) throw new Error(`missing ${this.engine === 'codex' ? 'Codex' : 'agy'} session id`);
      // Its matrix-mcp has no live session to follow the thread: the message says where to answer.
      const thread = own.threadId ? `, thread ${own.threadId}${own.threadName ? ` "${own.threadName}"` : ''}; answer there: thread_id "${own.threadId}"` : '';
      await this.queue(e, `From ${own.senderName} (${own.sender}) in "${e.roomName}" (${e.roomId}${thread}), message ${own.messageId}:\n${own.body}`);
      await this.delay();
    }).catch(async (err) => {
      console.error(this.tag, err);
      await this.notice(e);
      await this.delay();
    }).finally(() => {
      this.pending.set(e, (this.pending.get(e) ?? 1) - 1);
      if (this.tails.get(e) === next) { this.tails.delete(e); this.pending.delete(e); }
    });
    this.tails.set(e, next);
  }

  private async notice(e: BotEntry): Promise<void> {
    const now = this.now();
    const last = this.lastNotice.get(e);
    if (this.notifying.has(e) || (last !== undefined && now - last < NOTICE_INTERVAL_MS)) return;
    this.lastNotice.set(e, now);
    this.notifying.add(e);
    try { await this.notifier.postHome(e, this.failure); }
    catch (err) { console.error(`${this.tag} notice failed`, err); }
    finally { this.notifying.delete(e); }
  }

  async drain(): Promise<void> {
    // Checks can add wake tasks; wait for both stages, including work admitted
    // while an earlier drain snapshot was pending.
    while (this.checks.size || this.tails.size) {
      await Promise.all([...this.checks.values(), ...this.tails.values()]);
    }
  }
}
