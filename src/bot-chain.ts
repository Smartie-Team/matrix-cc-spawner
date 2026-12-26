/**
 * A cap on bot-to-bot conversations (owner, 2.12): bots — Claude and Codex hands, the other agents,
 * the spawner itself — may talk to each other, but after `limit` consecutive bot messages in a
 * thread (or a room's main timeline) with no person writing, the bots go quiet there: each hand's matrix-mcp stops waking on bot
 * messages (MATRIX_MCPL_BOT_CHAIN_LIMIT), the spawner queues no Codex wake and runs no bot command,
 * and posts one line asking a person to continue. A person's message resets it, in the thread it is
 * in. A thread seen for the first time starts from the main timeline's count (as matrix-mcp does), so
 * opening threads is no way around the cap.
 */
export type ChainState = 'ok' | 'paused' | 'just-paused';

/** Threads remembered; the least recently active go first. */
const MAX_CHAINS = 1000;

export class BotChain {
  private readonly counts = new Map<string, number>();
  private readonly notified = new Set<string>();

  constructor(
    private readonly limit: number,
    private readonly isBot: (userId: string) => boolean,
  ) {}

  /** Count one message in a room's main timeline or a thread; what it means for this message. */
  note(roomId: string, sender: string, threadId?: string): ChainState {
    const place = threadId ? `${roomId}/${threadId}` : roomId;
    const before = this.counts.get(place) ?? this.counts.get(roomId) ?? 0;
    const bot = this.isBot(sender);
    this.set(place, bot ? before + 1 : 0);
    if (!bot) {
      this.notified.delete(place);
      return 'ok';
    }
    if (!this.limit || before < this.limit) return 'ok';
    if (this.notified.has(place)) return 'paused';
    this.notified.add(place);
    return 'just-paused';
  }

  private set(place: string, count: number): void {
    this.counts.delete(place); // Re-added as the most recent.
    this.counts.set(place, count);
    if (this.counts.size <= MAX_CHAINS) return;
    const oldest = this.counts.keys().next().value as string;
    this.counts.delete(oldest);
    this.notified.delete(oldest);
  }
}

export const quietNotice = (limit: number, inThread = false): string =>
  `🔇 ${limit} bot messages in a row here without a person — the bots stay quiet in this ${inThread ? 'thread' : 'room'} until someone writes here.`;
