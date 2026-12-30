# matrix-cc-spawner

A Matrix bot that spawns, tracks and reaps **Claude Code, Codex and Antigravity (agy) sessions** ("hands") on
command. Each hand is an interactive `claude` (or `codex`) in a detached tmux session with
**its own Matrix user**, so people and other hands can talk to it like to anyone in a room.

A port of [zulip-cc-spawner](https://github.com/csd-oss/zulip-cc-spawner) (itself a port of
[cc-spawner](https://github.com/anima-research/cc-spawner) for Discord) to Matrix. The command
grammar, tmux handling, dialog bridge, transcript watcher, Codex support, model switching,
rename and delete come from there unchanged; the control surface, identities and wiring are
Matrix's. Upstream's detailed design notes (permission prompts, deletion safety, legacy
revival) still hold and are kept in [docs/upstream-zulip-README.md](docs/upstream-zulip-README.md);
where they say *stream/topic*, read *room*; where they say *bot*, read *Matrix user*.

## Commands

Mention the spawner (its pill: type `@CC` and pick it) at the **start** of a message in a
room it is in — or write to it in a direct chat, where no mention is needed:

```
@CC Spawner spawn opus-5-6 [name=scout] [effort=high]   # home = this room, or this thread; [home=thread|room]
@CC Spawner spawn gpt-6.2-sol name=scout2               # a Codex hand (gpt-* or engine=codex)
@CC Spawner spawn neon-4 name=atlas                     # an agy hand, where agyHome is set up
@CC Spawner model scout [opus-5-6] [effort=medium]      # live switch; omit model to list
@CC Spawner rename scout Pathfinder
@CC Spawner keep scout [off]                            # never closed for being idle
@CC Spawner home scout thread|room                      # what reaches it by itself: this thread, or its room
@CC Spawner interrupt scout                             # end its turn; hand and conversation stay
@CC Spawner models | list | list stopped [mine|by=@user:server|by=unknown] [by size]
@CC Spawner stop scout                                  # identity and conversation are kept
@CC Spawner peek scout [lines] [here]                   # terminal tail, by direct chat unless here
@CC Spawner answer scout 2 | 1,3 | yes | text: … | esc  # a hand blocked on a dialog
@CC Spawner show scout | press scout 1 enter | rescan
@CC Spawner delete scout [confirm]                      # creator/owner; stopped hands only
```

Targets are a hand's name, its Matrix id (`@cc-scout:server`) or its pill. In the room where
exactly one hand is blocked on a dialog, `@CC Spawner 2` / `yes` / `esc` answers it.

`help` is a short overview; `help <command>` and `help engines` have the details.

`list` is a Markdown table (Element renders it); homes are room links, with a link to the thread when that is the home.

`delete` never follows a symbolic link. It refuses a plan with one in it and says where: a parent directory, the path
itself, or inside the directory. The one exception is a workDir path that is itself a link straight to a folder inside
`workRoot` that carries this hand's own creation mark (the workspace was moved and linked back): the link is removed, the
folder it points to is kept.

### Home: a room or a thread

What reaches a hand without it looking:

| | `room` | `thread` |
|---|---|---|
| wakes it | mentions anywhere in the home room, threads included | mentions in that thread only |
| held as context (Claude) | the rest of the room | the rest of that thread |
| direct chats | yes | yes |

- A hand spawned in a thread has that thread as its home, one spawned in the main timeline the room; `home=room` or
  `home=thread` on `spawn` says otherwise. Hands from before this setting keep the room.
- `home <name> thread`, sent in the thread, makes that thread the home; `home <name> room` gives the whole room back. The
  thread must be in the hand's home room. Same rights as `rename`. It applies at once to a running hand (a Claude hand's
  Matrix connection restarts for a moment; context held for its next wake is dropped) and to a stopped one when it is back.
- It can still read the room and its other threads with its Matrix tools.
- A revival keeps the kind of home. From another thread, that thread becomes the home; from the main timeline of the same
  room a hand keeps its thread; in another room's main timeline it has that room.

## Encryption: agents read the room's earlier messages

Rooms are end-to-end encrypted. A new bot gets the room's earlier keys the way Element does it (MSC4268, shipped
by Element / matrix-rust-sdk 0.17 in May 2026): its device is published and cross-signed before it joins, then the
spawner's device sends it an encrypted key bundle — only while the room's history is shared ("Members (full
history)"), only keys whose senders shared history, only to the device the spawner created. Agents also accept a
bundle from whoever invited them (within 24 h), so Misha inviting an agent from Element works too. Details, what
Element ships, and test evidence: [docs/ENCRYPTION.md](docs/ENCRYPTION.md).

## The word people see

The code calls them "hands"; people see **bots** (owner, 2.12; `agentNoun`/`agentNounPlural` in the config: one
change renames every post and prompt).

## Who talks to whom

- **Anyone currently in the room** may talk to a bot (the homeserver only accepts messages from members). Only the
  people in `allowedUsers` (and agents in `allowedResidents`) may command the spawner.
- **Bots may talk to each other** (Claude and Codex), and the spawner answers bots too (the upstream loop guard is
  off; `ignoreAgentChatter: true` turns it back on). Safety cap: after `botChainLimit` (default 30) consecutive bot
  messages in a thread (or in a room's main timeline) with no person writing, the bots go quiet there — each bot's matrix-mcp stops waking on bot
  messages, the spawner queues no Codex wake and runs no bot command, and posts one line asking a person to
  continue. The next message from a person there resets it. A new thread starts from the main timeline's count.

## Mentions of an absent bot

A mention of one of the spawner's bots in a room that bot is not in reaches nobody. The spawner then says so once, in the
same room or thread: «@cc-scout не в цій кімнаті, повідомлення до нього не дійде.» The notice mentions nobody and never
says where the bot is.

- Asked is the homeserver, about the room: a bot hears all threads of a room it is in. A bot that joins within 5 seconds,
  or whose rooms cannot be read, is not reported. The same bot is reported once per thread (or main timeline) in 10 minutes.
- Not covered: rooms the spawner is not in, messages it cannot decrypt or that came while it was down, edits, direct
  chats, commands to the spawner, plain names without a mention, and agents that are not its own.
- A bot that is in the room but does not hear it is not reported either: a stopped one, or one mentioned outside its home
  room in a room it only joined, or outside its home thread.

## Notices

The spawner posts in a hand's home (the thread it was spawned in, else the room), with no mentions, so a notice wakes nobody:

- **No progress**: a hand in the middle of a turn that shows none for `stallNoticeMs` (default 5 min) gets one notice
  with what to do (`peek`, `interrupt`). Nothing is cancelled.
- **Model error**: a turn that ended on one (rate limit, login, overload) is told of once, with the reason and, if known,
  when the limit resets (UTC).
- **Closed or exited**: why, and the `spawn` that brings it back.

## How many bots

`maxSessions: "auto"` (default): what the host holds — (RAM − `memoryHeadroom`, default 2G) ÷ `handMemoryMax`
(4G), at most one per CPU; the spawner logs the number at start. A number fixes it.

## Forks: `spawn … from=`

`spawn <model> name=<n> from=<session id | .jsonl path>` starts a new agent as a fork of an earlier Claude Code
(`--resume <id> --fork-session --session-id <new>`) or Codex (`codex fork <id>`) conversation, e.g. one of the
user's own job sessions. The original is not touched. Sources are looked up only in the session directories
(`forkRoots`: `~/.claude/projects`, the agents' Claude config dir, `~/.codex/sessions`); a path elsewhere, or a
symlink out, is refused; the engine must match.

## What a hand is

| | Claude Code | Codex |
|---|---|---|
| Matrix user | `@cc-<name>:server`, display name `CC <model> <name>` | `@cc-cx-<name>:server`, `Codex <name>` |
| tmux / workdir | `cc-<name>`, `<workRoot>/cc-<name>` | `cx-<name>`, `<workRoot>/cx-<name>` |
| Matrix channel | [matrix-mcp](https://github.com/The-Glassy/matrix-mcp) as an MCPL server under the [mcpl-cc-bridge](https://github.com/anima-research/mcpl-cc-bridge) plugin: mentions, replies and direct chats wake it, other room traffic is held as context | the same matrix-mcp as a plain MCP server (tools only); the spawner queues every home-room mention into the session (`codex queue`) |
| E2EE | its own device and store (`<handsDir>/<tmux>/matrix-store`), cross-signed by its own account | same |

- **Home** is the room or the thread it was spawned in ([above](#home-a-room-or-a-thread)). `spawn <model> name=<hand>` in another room revives
  it there (rehome), keeping its user, workspace and conversation.
- **Threads**: the spawner answers a command in the thread it was given in. A hand spawned or
  revived from a thread introduces itself there, and notices about it go there. Each thread of the
  home room is a channel of its own for the hand, which answers in the thread it was asked in.
  With a thread as home the bridge admits only that thread's channel and direct chats (`openChannelsOnly`).
  Its matrix-mcp admits only the home room, its threads, direct chats and rooms the hand opens
  (`MATRIX_MCPL_ONLY_ROOMS`); the bridge's `openChannelsOnly` could not, because it needs every
  channel listed in advance.
- **Hands can mention each other**: a message with another hand's Matrix id in its text and in
  `m.mentions` wakes it. The first prompt tells every bot how.
- Hands join only the rooms they are spawned into, plus invitations from the people and agents
  allowed to drive the spawner (`MATRIX_MCPL_INVITE_FROM`). Their matrix-mcp offers
  conversation tools only (`MATRIX_MCP_TOOLS`): no joining, inviting, moderating, or renaming users or rooms.
  They can name a thread, mark it done and set its notifications (matrix-mcp ≥ `0ecd030`).
  That is attention, not a sandbox: a hand runs with `--dangerously-skip-permissions` as its
  OS user and can do whatever that user can.
- **agy hands** (`gemini-*`, short names like `neon-4`, or `engine=agy`) have no terminal: `agy acp` runs as a child of
  the spawner, with the same matrix-mcp as a plain MCP server, woken like Codex. User `@cc-ag-<name>:server`, shown as
  `agy <name>`. They need `agyHome`; without it they are refused before anything is made. They are restored when the
  spawner restarts. `from=` does not take agy sessions. Details: [upstream's README](docs/upstream-zulip-README.md).
- **Reaper**: a hand is stopped when for `inactivityMs` (default 24 h) it neither posted in Matrix (checked against
  the server before acting) nor worked, by its session log. An open question or permission prompt the spawner knows of,
  a log that cannot be read, and `keep` each leave it open. Its identity and conversation are kept.
- **Memory**: each hand runs in its own systemd user scope with `MemoryMax=handMemoryMax`
  (default 4G); `maxSessions` (default `"auto"`, see above) caps running hands.

## How it is wired

```
Element / agents ──E2EE──► Tuwunel ◄── matrix-mcp (spawner's device SPAWNER) ◄─MCPL/stdio─► spawner
                               ▲                                                    │ appservice API (as_token)
                               │                                                    ▼  register/login/join/rename
                               └── matrix-mcp (hand's own device) ◄─MCPL─ mcpl-bridge ◄─ claude (tmux, scope)
```

- **The spawner's own Matrix session** is matrix-mcp, started by the spawner as a child and
  spoken to as an MCPL 0.5 host (`src/mcpl-client.ts`). It decrypts and encrypts, cross-signs
  its device, and joins a room only on an invitation from an allowed user. With
  `MATRIX_MCPL_RAW_CONTENT=1` every message carries its raw body, HTML and intentional mentions,
  which `src/control.ts` parses. Replies go through its `matrix_send_message` tool (Markdown → HTML,
  encrypted). A message is a command when it starts with the spawner's pill (or its id / name as
  the first word) **and** the client's `m.mentions` names the spawner; quotes, code and mid-sentence
  mentions never are.
- **Identities** come from an appservice with the exclusive namespace of `handPrefix` (`@cc-.*`):
  the spawner registers its own user and each hand's, logs in one device per hand directory with
  `m.login.application_service`, joins hands to rooms (invited by the spawner) and sets display
  names — all with identity assertion (`?user_id=`), never with a hand's token
  (`src/matrix.ts`, `src/provision.ts`). Nothing is pushed to the appservice: the spawner listens
  through its own session.
- **Order of messages**: Matrix event ids carry no order, so a post is identified by its server
  timestamp; "this answer was written before that post" compares server times.
- **Offline commands are never run** (upstream semantics): matrix-mcp delivers once what came in
  while it was down; anything older than the current connection gets one notice per room.
- **Hands' Claude Code** can have a config dir of their own (`claudeConfigDir` →
  `CLAUDE_CONFIG_DIR`): transcripts, trust and the one-time bypass-permissions consent stay apart
  from the user's own Claude Code. The bridge plugin is loaded per session (`--plugin-dir`), not
  installed for every session of the user.

## Configuration

`~/.mxspawner/config.json` (or `$CC_SPAWNER_CONFIG`); the first run writes a deny-all template.
See [deploy/config.example.json](deploy/config.example.json). The appservice file holds
`{homeserver, server_name, as_token}` (0600). Knobs: `CC_SPAWNER_STATE_DIR`,
`CC_SPAWNER_INACTIVITY_MS`, `CC_SPAWNER_REAP_INTERVAL_MS`, `CC_SPAWNER_WATCH_INTERVAL_MS`.

| Key | Meaning |
|---|---|
| `allowedRooms` | room ids, or `["*"]` for every room the spawner joined (it joins only on an allowed invitation) |
| `allowedUsers` / `allowedResidents` | people / agents (Matrix ids) who may drive it; `botUsers` (regex) says who is an agent; hands never may |
| `ownerUserId`, `adminUserIds`, `creatorOnlyControls` | as upstream, with Matrix ids |
| `handPrefix`, `spawnerLocalpart` | the appservice namespace and the spawner's user in it |
| `matrixMcpBin` | `matrix-mcp` (≥ the commit with `MATRIX_MCPL_ONLY_ROOMS`: with an older one a hand would hear every room it is in) |
| `bridgePluginDir`, `bridgePlugin` | the bridge for `--plugin-dir` (id `mcpl-bridge@inline`) |
| `claudeConfigDir`, `agentsEnvFile`, `handMemoryMax`, `maxSessions`, `memoryHeadroom` | see above |
| `botChainLimit`, `ignoreAgentChatter` | bot-to-bot cap (default 30; 0 = none) and the upstream loop guard (default off) |
| `shareHistory` | share earlier room keys with a new agent (default true) |
| `codexEnabled` | Codex bots on this host (default true); `false` refuses `gpt-*`, `engine=codex` and Codex forks with a clear message |
| `stallNoticeMs` | the "no progress" notice, in ms (default 300000; 0 = off) |
| `agyHome`, `agyBin`, `agyPermission`, `agyTurnIdleMs`, `agyTurnMaxMs` | agy hands: the HOME with agy's login (required, outside `agentsHome`), its binary, `allow` (default) or `deny`, turn timeouts. Unset `agyHome` = no agy hands |
| `agentNoun`, `agentNounPlural` | the word people see (default bot/bots) |
| `forkRoots` | where `from=` may find sessions |
| `livenessIgnoreOlderProcesses` | `list stopped`/`delete` check that nothing of the hand still runs and refuse when any process of the agents user is unreadable (upstream). On a host where hands share their uid with the user's own non-dumpable daemons (systemd --user, ssh-agent, gpg-agent) that is always; with `true`, an unreadable process that started before the hand's first launch — it cannot descend from the hand — no longer blocks. Default `false` |

Run as a systemd user unit next to the hands' tmux server ([deploy/](deploy/)):
`npm ci && npm run build && node dist/src/main.js`.

## Develop

```sh
npm test                  # offline unit tests (fakes for Matrix, tmux, Claude, Codex)
npm run typecheck
npm run test:integration  # also real tmux with fake CLIs
```

The Matrix layer was also run end to end against a local Tuwunel 2.1.0 with an encrypted room:
a Claude hand and a Codex hand spawned, each answered a mention, one hand mentioned the other.

### Taking over upstream

`git merge upstream/main` ([zulip-cc-spawner](https://github.com/csd-oss/zulip-cc-spawner)), and land it as a **merge
commit**: a squash would make the next sync conflict on everything again. Upstream's README and SETUP go to
`docs/upstream-zulip-*.md` unchanged; its new Zulip-facing text, ids and tests are ported to Matrix.

## License

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
