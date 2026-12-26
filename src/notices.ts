/**
 * What the notices in a hand's topic have in common: first what happened, then
 * what people can do, one action per line.
 */
import { inferEngine } from './codex.js';
import type { BotEntry } from './registry.js';

/** The name people call a hand by, without its engine and model. */
export const shortName = (entry: Pick<BotEntry, 'friendlyName' | 'suffix'>): string => entry.friendlyName ?? entry.suffix;

/** Zulip shows this in each reader's own time zone. */
export const zulipTime = (ms: number): string => `<time:${new Date(ms).toISOString().slice(0, 19)}Z>`;

/**
 * A note that a hand may read in the middle of a turn, often much later: about
 * the hand in the third person, no mention, and at the end that it is for
 * people, so that the hand does not take it for a request.
 */
export const statusNote = (name: string, text: string): string => `${text}\n\n*For people. ${name} doesn't need to reply.*`;

/** An agy hand has no terminal: `peek` shows what it did last. */
export const peekLine = (entry: Pick<BotEntry, 'engine' | 'model'>, hand: string): string =>
  `- \`peek ${hand}\`: see its ${(entry.engine ?? inferEngine(entry.model)) === 'agy' ? 'latest output' : 'screen'}`;
