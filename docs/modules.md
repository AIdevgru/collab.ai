# What is in which file

Every module is in `skills/collab/lib/`, is an ES module and uses only Node's built-ins (Node 22 or newer). `docs/design.md` says what the system does and why.

| Module | What it does | Touches |
|---|---|---|
| `inbox.mjs` | what the inbox means: pure functions over the ref's files, and how messages are shown | nothing |
| `store.mjs` | reads and writes `refs/collab/inbox`: the compare-and-swap, retries, the archive | git, network |
| `machine.mjs` | which session is which participant, budgets, locks, the tip cache | `~/.collab` |
| `mail.mjs` | delivery: what the commands and the hooks both do with a participant's inbox | store, machine |
| `cli.mjs` | the commands | everything |
| `hooks.mjs` | what the tools' hooks run, and the listener | everything |
| `heartbeat.mjs` | the heartbeat: when an idle agent that holds an ask is woken, and Codex's heartbeat automation | the Codex app's automations, read only |
| `usage.mjs` | the usage limit: reading an agent's usage, telling it once, and passing its asks on (`inbox.pass`) | usage-handoff's `usage-cache.json` (read only), a usage command, `~/.collab/usage` |
| `hookinstall.mjs` | puts the hooks into the tools' settings and takes them out | settings files |
| `opencode.mjs` | the opencode plugin (versions 1 and 2) | child processes |
| `status.mjs` | `collab status`: what became of the asks, read from the ref's history (`store.changes`) | the summary file |
| `statusline.mjs` | Claude Code's status line segment | `~/.collab`, read only |
| `git.mjs`, `args.mjs`, `clock.mjs`, `errors.mjs`, `version.mjs` | child processes, arguments, time, exit codes | |

`skills/collab/bin/collab.mjs` routes `hook` and `statusline` to their own modules, so each loads only what it needs, and everything else to `cli.mjs`. Claude Code's `hook claude tool` runs after every tool call, so the launcher first reads the session's records itself and stops there unless one of its participants has a usage limit.

## Conventions

- **Child processes** run through `git()`: argument arrays, no shell, a time limit, no window, no prompt. The one exception is a usage command (`usage.runCommand`): a command line a person wrote with `collab usage-source`, run in a shell with a 5-second limit and no window. Nothing from the inbox goes into it.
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
usage.json                              { commands: { <tool>: "<command>" } }: how this machine reads a tool's usage
usage/<tool>.json                       { at, cmd (its hash), pct, resetsAt }: that command's last reading, kept 2 min (30 s near the limit)
locks/                                  locks for settings files and listener slots
bin/, skill/, install.json              the installed launcher, skill link and manifest
```

`COLLAB_HOME` puts all of it somewhere else (tests).
