/**
 * After Esc has interrupted a Codex turn, Codex holds back its queue — what
 * `codex queue` put there before and what it puts there later — until a turn is
 * started by hand. So a short line is typed for it, and only then: the turn was
 * interrupted (the screen says so), none is running, and the input box is there
 * and empty. A draft is neither sent along nor touched. (Codex 0.177.3.)
 */
import { readWorkScreen } from './progress.js';
import { HandPaneError, type OwnTerminal } from './transcript-watch.js';

/** One paragraph, and no `/`, `!`, `@` or `$` for the input box to act on. */
export const RELEASE_LINE = 'Automatic message: the last turn was interrupted on request. Do not take it up again unless asked. ' +
  'A command it started may still be running in the background. Answer only OK, here in the terminal; messages that were waiting come next.';

/**
 *  - `sent`: the line went out; the queue goes on after its turn.
 *  - `not-held`: the turn was not cut off by Esc, so nothing is held back.
 *  - `draft`: the input box holds text; nothing was typed.
 *  - `new-turn`: another turn began first; the queue goes on after that one.
 *  - `unread`: the screen did not show how the turn ended, or no input box;
 *    nothing was typed.
 *  - `unsure`: the line was typed, and whether it was sent is not known.
 *
 *  The pane could not be proven the hand's any more, or not alone, and no key
 *  was sent from then on:
 *  - `unproven`: before the line; nothing was typed.
 *  - `typed`: after the line was typed and before any Enter.
 *  - `typed-new-turn`: the same, and another turn had begun: the line was to
 *    be taken out again, and was not seen to be.
 */
export type Released = 'sent' | 'not-held' | 'draft' | 'new-turn' | 'unread' | 'unsure' | 'unproven' | 'typed' | 'typed-new-turn';

export interface CodexPrompt {
  running: boolean;
  /** How the last turn went, if the screen says so. */
  outcome?: 'interrupted' | 'ended';
  /** What is in the input box, '' for none; undefined without a box. */
  input?: string;
}

const RULE_RE = /^─{10,}/;
const SGR_RE = /\x1b\[([\d;:]*)m/g;

/** The text of a line without its attributes, and without what is dim: the
 *  input box shows its placeholder so, and a draft never. */
function undimmed(line: string): string {
  let dim = false;
  let at = 0;
  let text = '';
  const upTo = (end: number) => { if (!dim) text += line.slice(at, end); };
  for (const m of line.matchAll(SGR_RE)) {
    upTo(m.index);
    at = m.index + m[0].length;
    const codes = m[1].split(';');
    for (let i = 0; i < codes.length; i++) {
      if (codes[i] === '' || codes[i] === '0' || codes[i] === '22') dim = false;
      else if (codes[i] === '2') dim = true;
      else if (codes[i] === '38' || codes[i] === '48') i += codes[i + 1] === '5' ? 2 : 4; // a colour's own numbers
    }
  }
  upTo(line.length);
  return text;
}

/** `styled`: the screen with its attributes (capture-pane -e). */
export function readCodexPrompt(styled: string): CodexPrompt {
  const raw = styled.split('\n');
  const lines = raw.map((l) => l.replace(SGR_RE, '').trimEnd());
  const { running } = readWorkScreen('codex', lines.join('\n'));
  const rules = lines.flatMap((l, i) => (RULE_RE.test(l) ? [i] : []));
  const [top, bottom] = [rules.at(-2), rules.at(-1)];
  // Under the box there is its footer, indented; a menu takes the place of both.
  if (top === undefined || bottom === undefined || !/^›(?: |$)/.test(lines[top + 1]) || lines.slice(bottom + 1).some((l) => /^\S/.test(l))) {
    return { running };
  }
  const body = lines.slice(0, top);
  const last = (re: RegExp) => body.reduce((at, l, i) => (re.test(l) ? i : at), -1);
  // A turn that ended by itself closes with the first, or with an error.
  const over = last(/^(?: {2}Worked for |■ )/);
  const outcome = over > last(/^› /) ? (/^■ Conversation interrupted/.test(body[over]) ? 'interrupted' : 'ended') : undefined;
  const input = raw.slice(top + 1, bottom).map(undimmed).join('\n').replace(/^›/, '').trim();
  return { running, outcome, input };
}

/** The box wraps a line at words: compare without white space. */
const packed = (s: string | undefined): string | undefined => s?.replace(/\s+/g, '');
const LINE = packed(RELEASE_LINE)!;

const LOOK_MS = 250;

/**
 * Have the Codex hand in `terminal` take up its queue again. Call it once its
 * turn was seen to end after Esc. Right before the line and before each key
 * there is a look, which reads the box and proves the pane anew; a look and a
 * key are not one step, though.
 */
export async function releaseCodexQueue(
  terminal: OwnTerminal,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<Released> {
  const look = async () => readCodexPrompt(await terminal.look());
  /** Look until `done`, at most `times`; the last look. */
  const until = async (times: number, done: (now: CodexPrompt) => boolean) => {
    let now = await look();
    for (let i = 1; i < times && !done(now); i++) {
      await pause(LOOK_MS);
      now = await look();
    }
    return now;
  };
  let now: CodexPrompt;
  try {
    now = await until(4, (p) => p.running || p.outcome !== undefined);
  } catch (err) {
    if (err instanceof HandPaneError) return 'unproven';
    throw err;
  }
  if (now.running) return 'new-turn';
  if (now.input === undefined || !now.outcome) return 'unread';
  if (now.outcome === 'ended') return 'not-held';
  if (now.input !== '') return 'draft';

  /** What it comes to if the pane cannot be proven from here on. */
  let unproven: Released = 'unproven';
  try {
    await terminal.send('-l', '--', RELEASE_LINE);
    unproven = 'typed';
    // Codex takes an Enter close behind typed text for a line break of a paste:
    // hence the pause, and a second try where the line is still in the box.
    for (let tries = 0; tries < 3; tries++) {
      await pause(LOOK_MS);
      now = await until(8, (p) => packed(p.input) === LINE);
      if (packed(now.input) !== LINE) return 'unsure';
      if (now.running || now.outcome !== 'interrupted') return await takeBack();
      await terminal.send('Enter');
      unproven = 'unsure';
      now = await until(6, (p) => p.input !== undefined && !packed(p.input)!.includes(LINE));
      if (now.input !== undefined && !packed(now.input)!.includes(LINE)) return 'sent';
    }
  } catch (err) {
    if (err instanceof HandPaneError) return unproven;
    // tmux failed with the line under way.
  }
  return 'unsure';

  /** Another turn began while the line was typed: out of the box with it. */
  async function takeBack(): Promise<Released> {
    unproven = 'typed-new-turn';
    for (let i = 0; i < 3 && packed(now.input) === LINE; i++) {
      await terminal.send('C-u');
      await pause(LOOK_MS);
      now = await look();
    }
    return now.input === '' ? 'new-turn' : 'unsure';
  }
}
