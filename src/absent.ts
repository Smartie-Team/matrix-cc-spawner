/**
 * A mention of a hand that is not in the room reaches nobody, and nothing in Matrix says so: the
 * spawner, where it reads the message, says it there once.
 *
 * Membership is per room: a hand hears every thread of a room it is in, whichever thread it was
 * spawned from. So the room decides, and the thread is only where the notice goes.
 */
import type { Where } from './auth.js';
import type { IncomingMessage } from './mcpl-client.js';
import { localpart } from './matrix.js';
import { mentionedIds, type Notifier } from './notifier.js';
import type { Registry } from './registry.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [absent] ${msg}`);

/** The same hand is told of once per place in this time. */
const REPEAT_MS = 10 * 60_000;
/** A hand that is just being invited or moved here gets this long to join. */
const JOIN_GRACE_MS = 5_000;

/** Names without the server part: neither a client nor matrix-mcp turns them into a pill. */
export const absentNotice = (userIds: string[]): string =>
  `${userIds.map((u) => `@${localpart(u)}`).join(', ')} не в цій кімнаті, повідомлення до ${userIds.length === 1 ? 'нього' : 'них'} не дійде.`;

export class AbsentMentions {
  /** place + hand → when it was told of (or is being checked). */
  private readonly told = new Map<string, number>();
  private readonly checks = new Set<Promise<void>>();

  constructor(
    private readonly registry: Pick<Registry, 'currentHands'>,
    private readonly notifier: Pick<Notifier, 'reply'>,
    /** The rooms a hand has joined, by the homeserver; never shown to anyone. */
    private readonly joinedRooms: (userId: string) => Promise<string[]>,
    private readonly delay = () => new Promise<void>((r) => setTimeout(r, JOIN_GRACE_MS)),
    private readonly now = Date.now,
  ) {}

  /** A new room message that is not a command to the spawner (those name hands of other rooms on purpose). */
  onMessage(m: IncomingMessage, where: Where): void {
    if (m.isPrivate || m.editOf !== undefined || m.undecryptable) return;
    // As matrix-mcp decides who is mentioned; without intentional mentions only a full id counts here.
    const mentioned = new Set(m.mentionedUserIds ?? mentionedIds(m.body).map((id) => id.replace(/\.+$/, '')));
    const now = this.now();
    for (const [key, at] of this.told) if (now - at >= REPEAT_MS) this.told.delete(key);
    const keyOf = (userId: string) => `${m.roomId}/${m.threadId ?? ''}/${userId}`;
    // A hand still being started here joins soon and reads what was said before it came.
    const hands = this.registry.currentHands().filter((e) => e.status !== 'provisioning' || e.roomId !== m.roomId).map((e) => e.botUserId)
      .filter((id) => id !== '' && id !== m.sender && mentioned.has(id) && !this.told.has(keyOf(id)));
    if (!hands.length) return;
    for (const id of hands) this.told.set(keyOf(id), now);
    const check = this.check(m.roomId, where, hands, (id) => this.told.delete(keyOf(id)))
      .finally(() => this.checks.delete(check));
    this.checks.add(check);
  }

  private async check(roomId: string, where: Where, hands: string[], forget: (id: string) => void): Promise<void> {
    let absent = await this.absentFrom(roomId, hands);
    if (absent.length) {
      await this.delay();
      absent = await this.absentFrom(roomId, absent);
    }
    for (const id of hands) if (!absent.includes(id)) forget(id);
    if (absent.length) await this.notifier.reply(where, absentNotice(absent), []);
  }

  /** Only hands the homeserver says are not in the room; when it cannot be asked, nothing is claimed. */
  private async absentFrom(roomId: string, hands: string[]): Promise<string[]> {
    const checked = await Promise.all(hands.map(async (id) => {
      try {
        return !(await this.joinedRooms(id)).includes(roomId);
      } catch (err) {
        log(`rooms of ${id}: ${(err as Error).message}`);
        return false;
      }
    }));
    return hands.filter((_, i) => checked[i]);
  }

  async drain(): Promise<void> {
    while (this.checks.size) await Promise.all(this.checks);
  }
}
