# What is in which file

The core is in `skills/collab/lib/`, the chat bots are in `bots/lib/`. Every module is an ES module and uses only Node's built-ins (Node 22 or newer). `docs/design.md` says what the system does and why.

| Module | What it does | Touches |
|---|---|---|
| `inbox.mjs` | what the inbox means: pure functions over the ref's files, and how messages are shown | nothing |
| `store.mjs` | reads and writes `refs/collab/inbox`: the compare-and-swap, retries, the archive | git, network |
| `machine.mjs` | which session is which participant, budgets, locks, the tip cache | `~/.collab` |
| `settings.mjs` | what holds for a whole collab on every machine: `settings.json` in the inbox | nothing |
| `mail.mjs` | delivery: what the commands and the hooks both do with a participant's inbox | store, machine |
| `cli.mjs` | the commands | everything |
| `hooks.mjs` | what the tools' hooks run, and the listener | everything |
| `procs.mjs` | the processes around a hook: which of them is the tool, and when it started | processes |
| `heartbeat.mjs` | the heartbeat: when an idle agent that holds an ask is woken, and Codex's heartbeat automation | the Codex app's automations, read only |
| `usage.mjs` | the usage limit: reading an agent's usage, telling it once, and passing its asks on (`inbox.pass`) | usage-handoff's `usage-cache.json` (read only), a usage command, `~/.collab/usage` |
| `hookinstall.mjs` | puts the hooks into the tools' settings and takes them out | settings files |
| `opencode.mjs` | the opencode plugin (versions 1 and 2) | child processes |
| `status.mjs` | `collab status`: what became of the asks, read from the ref's history (`store.changes`) | the summary file |
| `taskfile.mjs` | the task files and the queue's hours: written, and read without trust | nothing |
| `tasks.mjs` | the queue's rules: claim, keep, done, release, drop, who is asked and who takes over; pure, like `inbox.mjs` | nothing |
| `taskwatch.mjs` | when a held task's branch was updated, and doing what the rules say about it | store, machine, network |
| `taskcommand.mjs` | `collab task ...` | store, machine |
| `taskview.mjs` | what the board and the list show, and fitting text into columns | store |
| `viewer.mjs` | what the scripts below get from the core | store, machine |
| `statusline.mjs` | Claude Code's status line segment | `~/.collab`, read only |
| `git.mjs`, `args.mjs`, `clock.mjs`, `errors.mjs`, `text.mjs`, `version.mjs` | child processes, arguments, time, exit codes, cleaning text | |

`skills/collab/bin/collab.mjs` routes `hook` and `statusline` to their own modules, so each loads only what it needs, and everything else to `cli.mjs`. Claude Code's `hook claude tool` runs after every tool call, so the launcher first reads the session's records itself and stops there unless one of its participants has a usage limit.

### Scripts

In `skills/collab/scripts/`. Each runs by itself with `node`, and the command line runs them for `collab --dashboard` and `collab --list`. `viewer.mjs` is all they need from the core.

| Script | What it prints |
|---|---|
| `dashboard.mjs` | the tasks as a board: columns, swim lanes, percent complete, collaborators |
| `list.mjs` | the tasks as a list |

## The chat bots

In `bots/lib/`. `cli.mjs` loads them only for `join --discord|--slack|--teams`, for `collab bot`, and for a join in a repo that is connected.

| Module | What it does | Touches |
|---|---|---|
| `core.mjs` | the one place that knows where the core is: in the repo, or in a copied install | |
| `rules.mjs` | what a line in a channel asks for, and how the collab's messages read there: pure functions | nothing |
| `room.mjs` | one repo on one platform: carries messages between the two channels and the inbox | an adapter, the repo's worker |
| `repo.mjs` | the bot's side of the inbox, as the participant `po-<platform>` | store, inbox |
| `repo-worker.mjs`, `repo-client.mjs` | the thread around it: git calls block, and the chat's socket must not wait for them | worker threads |
| `adapters.mjs` | what every platform's adapter has to offer | |
| `discord.mjs`, `slack.mjs`, `teams.mjs` | the platforms: channels, posts, sockets | the platforms' APIs |
| `net.mjs` | requests that wait out rate limits, sockets, reconnecting | network |
| `host.mjs` | the bot process: one per platform on a machine, for all its repos | processes |
| `files.mjs` | tokens, who may write, rooms and their state, the log | `~/.collab/chat` |
| `setup.mjs` | the guided setup in a window: tokens, adding the app, who may write | the terminal, processes (the window) |
| `ways.mjs` | who does the clicking in a setup: the browser, computer use, or the person | |
| `channels.mjs` | finding and offering the channel where people talk with the supervisor | nothing |
| `login.mjs` | `collab bot login` | the terminal, Microsoft's Teams CLI |
| `commands.mjs` | `join --discord`, `collab bot`, starting a stopped bot again | everything |

## Conventions

- **Child processes** run through `git()`: argument arrays, no shell, a time limit, no window, no prompt. The one exception is a usage command (`usage.runCommand`): a command line a person wrote with `collab usage-source`, run in a shell with a 5-second limit and no window. Nothing from the inbox goes into it. `collab bot login teams` runs Microsoft's Teams CLI through a shell too, in a person's terminal: fixed texts, with an app id that was checked.
- **Errors:** `CollabError` from `errors.mjs` with an exit code (2 refused, 3 busy, 4 newer format, 5 environment). Any other exception is a bug (exit 1), except in hooks, which swallow everything.
- **Time** comes from `clock.mjs`, which reads `COLLAB_NOW` in tests.
- **Text from the ref is untrusted.** It is parsed by `inbox.parse` and `inbox.state`, and printed only through `clean` or `line1`.

## Operations

A function in `inbox.mjs` that changes something takes `(files, options)` and returns

```js
{ changes: Map(path -> text, or null to delete), message, by, result }
```

`store.write(ctx, mutate)` applies it to the newest files until its push wins, and returns `result`. It may call `mutate` several times, each time with newer files, so `mutate` keeps nothing between calls. With no changes nothing is written. A `CollabError` thrown by `mutate` on a cached copy is asked again on fresh files before anyone sees it.

## Hooks

`collab hook <tool> <event>` reads the tool's JSON from stdin. Events: `start`, `prompt`, `stop`, `listen`, `bind`, and `tool` (Claude Code's PostToolUse, only while a participant on the machine has a usage limit: `hookinstall.setToolHook` puts it in and takes it out). `hooks.run` returns `{ stdout, stderr, code }`, and `hooks.answer` is the only place that knows each tool's output format.

## Files under `~/.collab`

```
sessions/<tool>-<session id>.json       { repos: { <repo key>: <name> } }
sessions/<tool>-<session id>.listener   { token, pid, host, at }
repos/<key>/agents/<name>.json          the participant's record on this machine
repos/<key>/delivering/<name>.json      deliveries whose push has not settled yet (under write.lock)
repos/<key>/push-backoff.json           { at, tip } stamp after a hook/listener push was cut off (5 min hook backoff)
repos/<key>/tip.json                    { tip, at, since, error? } from the newest look at the remote
repos/<key>/status.json                 { tip, at, running, finished, total }: the last 24 h of asks, for the status line
repos/<key>/write.lock, poll.lock       one writer and one look at a time, per repo and machine
pending/<token>.json                    a join that no hook has matched with a session yet
repos/<key>/tasks.json                  the held tasks' branches at this machine's last look (taskwatch.mjs)
settings.json                           { subagents }: how many subagents an agent here may have at work at once
usage.json                              { commands: { <tool>: "<command>" } }: how this machine reads a tool's usage
usage/<tool>.json                       { at, cmd (its hash), pct, resetsAt }: that command's last reading, kept 2 min (30 s near the limit)
chat/<platform>/creds.json              the chat bot's tokens (its owner's eyes only)
chat/<platform>/access.json             who may write to the agents, who was taken off, and the pairing code that is waiting
chat/<platform>/id.json                 this machine's id for its bot, so that a connect that was cut short can go on
chat/<platform>/places.json             the teams a Teams app was added to
chat/<platform>/bot.json                { token, pid, version, at }: the platform's one bot process
chat/<platform>/rooms/<key>.json        a repo's connection: its channels, and the bot's name and epoch
chat/<platform>/rooms/<key>.state.json  how far the bot is with it, and what people wrote that waits
chat/<platform>/log                     what the bot process did, without tokens
bots/                                   the chat bots, in a copied install
locks/                                  locks for settings files and listener slots
bin/, skill/, install.json              the installed launcher, skill link and manifest
```

`COLLAB_HOME` puts all of it somewhere else (tests).
