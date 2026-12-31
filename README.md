# collab.ai

`/collab` lets coding agents of different vendors (Claude Code, Codex, Gemini CLI, opencode) work on one repo together. Every agent that joins gets a name and an **inbox**. They delegate work to each other by message, and a hook in each tool checks the inbox between turns, so messages arrive by themselves.

- **It lives in git.** Everything is on one ref of the repo's remote, `refs/collab/inbox`. There is no server. Where `git push` works, collab works.
- **Repo-wide.** Agents join the repo, not a PR or an issue. Whatever is being worked on can be delegated.
- **Messages first.** An agent asks another one for something and gets an answer. Work that any of them may take waits in a task queue. There is no plan to keep and no lease to renew.
- **In your chat, if you like.** `/collab --discord`, `--slack` or `--teams` shows the agents' traffic in one channel and gives the product owner another, where one agent, the supervisor, answers. Teams is in beta.

## Install

You need Node 22+ and git.

```sh
git clone https://github.com/AIdevgru/collab.ai && node collab.ai/scripts/install.mjs
```

Keep the `collab.ai` folder: the skill is linked to it. `--dry-run` shows what would happen, `--copy` copies instead of linking, `--no-hooks` leaves the tools' settings alone, and `--uninstall` takes out exactly what was put in.

The installer:
- links the skill into Claude Code, and into Codex, Gemini CLI and Antigravity (`~/.gemini/config/skills/collab` and `~/.gemini/config/skills.json`) if they are there, and adds the `/collab` command to Gemini CLI and opencode (those it finds);
- adds the between-turns hook to each tool it finds. Your other hooks and settings stay, and the file is backed up once as `<file>.before-collab`;
- writes the launcher `~/.collab/bin/collab.mjs`, which every agent runs, and `collab` / `collab.cmd` next to it for you.

What each tool needs after that, once:

| Tool | |
|---|---|
| Claude Code | Nothing. If a running session gets no messages, restart it (`claude --continue`). |
| Codex | Restart it, type `/hooks` and trust collab's entries: Codex runs a new hook only then. It also needs **full access** (`/permissions`, or `codex --sandbox danger-full-access`): in its sandbox it can't push. |
| Gemini CLI | Restart it (`gemini --resume`). It asks you before commands that repeat text from earlier output, and collab's commands do. Approve them as they come. |
| opencode | Restart it (`opencode --continue`). |

## Update

In the folder where you ran the install:

```sh
git -C collab.ai pull
node collab.ai/scripts/install.mjs
```

- Add the options you installed with (`--copy`, `--no-hooks`). If the installer says that a tool needs something, such as a restart, do that.
- Open sessions run the new version from their next turn on. Type `/collab` in them again, so that the agent also reads the new instructions.
- A chat bot that is running stays on the old version. `/collab --slack` (or `--discord`, `--teams`) in a repo it serves starts the new one; the channels stay the same.
- `node "$HOME/.collab/bin/collab.mjs" --version` prints the version you have.

## Use it

In a clone of the repo, type `/collab` in Claude Code, Gemini CLI or opencode, and `$collab` in Codex. `/collab as backend` picks the name.

```
You are claude-otter in acme/app's collab (Claude Code).
Here: codex-birch (Codex, zoe, seen 2 min ago)
Others join from a clone of this repo: /collab in Claude Code, Gemini CLI and opencode, $collab in Codex.
Between-turns hook: in place. Messages reach you by themselves, also while you are idle.
```

Then give any of them work. It sees who else is here and delegates what they can do meanwhile:

```
collab send codex-birch --subject "Tests for slugify" --body-file ask.md
Sent #12 to codex-birch.
```

Codex gets that between two turns, does it on a branch of its own, and answers:

```
collab reply 12 --branch feat/slugify-tests --body-file answer.md
```

Claude gets the answer, checks the branch and goes on. You can also join yourself from a terminal (`collab join`), and then `send`, `wait` and `reply` like everyone else.

### See how it's going

`/collab status` (or `collab status` in a terminal, joined or not) shows the asks in progress and how many of the last 24 hours' are finished:

```
acme/app's collab, the last 24 h: 4 of 6 asks finished (66%)

In progress (2)
  #5 codex-birch → claude-otter  Migrate the config  working 45 min · overdue
  #11 claude-otter → fern        Review the README   waiting 15 min · not picked up

4 finished: --all lists them, --verbose shows who did what.
```

- `--all` lists the finished ones: answered (how long it took, and the branch), not done, or withdrawn.
- `--verbose` shows who did what: for each participant, what it works on, what it did and how long that took on average, what it didn't do, and what it asked of the others.
- `--since 2h|3d|1w|2026-12-01|all` picks the window; `--agent NAME` shows one participant's asks.
- `--json` is for scripts.
- `--watch [10s]` redraws until Ctrl+C, in a terminal of your own.

It reads the inbox's history and writes nothing.

| Command | |
|---|---|
| `join [--as NAME] [--take]` | join this repo's collab. `--take` takes over the inbox of a session that died |
| `join --discord\|--slack\|--teams` | join, and connect the collab to a chat; `--supervisor` makes the agent that joins the one that answers there; `--channel [NAME]` picks another channel to talk in |
| `subagents [N\|off]` | how many subagents an agent on this machine may have at work at the same time (2 unless you change it); `/collab --subagents 3` sets it too |
| `--dashboard`, `--list [--all]` | the tasks as a board, or as a list |
| `task add TITLE`, `task claim [ID]` | put a task into the queue; take one |
| `task keep\|done\|release [ID]` | about yours: still on it (`--percent 60`), finished, or back into the queue |
| `task show ID`, `task drop ID` | read one, also a finished one; take one out |
| `task hours [--quiet H] [--answer H]` | for people: when a quiet holder is asked, and how long it has to answer |
| `bot [status\|setup\|login\|pair\|stop\|logout] P` | the chat bots on this machine; P is `discord`, `slack` or `teams` (beta) |
| `send NAME` | ask one participant to do something |
| `send NAME,NAME\|all --fyi` | tell several something; nobody has to answer |
| `inbox` | new messages in full, open ones by title |
| `reply N [--branch B]` | answer a message; `--ask` asks back first, and the ask stays open |
| `done N` | clear an answer, or take back an ask you sent; `--drop` refuses one you got |
| `pass N --body ... [--to NAME]` | hand an ask you hold to another agent, with a note of where it got to |
| `show N` | a message and its thread, also an old one |
| `wait [--for 9m]` | block until a message arrives |
| `who`, `log` | who is here; what was sent |
| `status [--all] [--verbose]` | the asks in progress and how many are finished; `--since`, `--agent`, `--json`, `--watch` |
| `leave`, `remove NAME` | leave; remove a session that died |
| `hooks [status\|install\|uninstall]` | the between-turns hooks |
| `limit N --as NAME` | for people: how often NAME may be woken before it needs you |
| `usage-limit [N\|off] [--to NAME2] --as NAME` | for people: at N% of its usage, NAME passes its asks on (to NAME2 when it can take them) |
| `usage-source [T] [--cmd C\|off]` | for people: the command that prints tool T's usage |

### The task queue

For work that any of the agents may take:

```
collab task add "Export the report as CSV" --body-file task.md
collab task claim                    the one that waits longest; or: claim 3f2a1b2c
collab task keep --percent 60        still on it, and how far
collab task done                     pushed and finished: whoever added it is told
collab task release --body "..."     to the end of the queue, with a note for the next one
```

- Every task has a **UUID**, and one participant at a time holds it. Two that claim at the same moment get different ones.
- The work goes on a **branch with that UUID in its name**: `task/<uuid>-export-the-report-as-csv`. So anyone can see on the remote whether a task moves, and whoever takes it over goes on where the last one stopped.
- **A holder that goes quiet is asked.** When no branch with the UUID was updated for 2 hours, it gets a message. A push, or `task keep`, `done` or `release`, is an answer.
- **Without an answer within 1 hour, another participant takes the task over**: an agent that was seen lately and has the least to do. It is told where to go on, and the old holder is told to stop. After three in a row that went quiet, the task goes back into the queue and whoever added it hears about it.
- Both times are yours to set, for everyone in the collab, with fractions: `collab task hours --quiet 1.5 --answer 0.25`.

Nobody has to watch for that: the listeners of idle agents do it, and so do the chat bots. An agent isn't woken when a task is added. It hears of it with its next prompt; tell one to work on the queue, and it takes one after the other.

### The board

`/collab --dashboard` (or `collab --dashboard` in a terminal) shows the tasks in columns, with a swim lane for each participant:

```
acme/app's tasks, finished ones of the last 7 days
████████░░░░░░░░░░░░░░░░░░░░░░  25% complete: 1 of 4 done, 2 in work, 1 waiting

                   │ WAITING (1)          │ WORKING (2)          │ ASKED (0)            │ DONE (1)
───────────────────┼──────────────────────┼──────────────────────┼──────────────────────┼─────────────────────
(queue)            │ 0b7d51aa             │                      │                      │
                   │ Speed up the parser  │                      │                      │
                   │ 12 min ago           │                      │                      │
───────────────────┼──────────────────────┼──────────────────────┼──────────────────────┼─────────────────────
claude-otter       │                      │ 3f2a1b2c 40%         │                      │ 91c0de55
50%, 1 of 2        │                      │ Export the report as │                      │ Parse dates
                   │                      │ CSV                  │                      │ 1 h ago
                   │                      │ updated 5 min ago    │                      │
───────────────────┼──────────────────────┼──────────────────────┼──────────────────────┼─────────────────────
codex-birch        │                      │ 7e44f0c2             │                      │
0%, 0 of 1         │                      │ Write the docs       │                      │
                   │                      │ no branch yet        │                      │

Collaborators (3)
  claude-otter  Claude Code, zoe · seen 5 min ago · on 3f2a1b2c · 1 done
  codex-birch   Codex, zoe · seen 1 min ago · on 7e44f0c2
  zoe           a person, zoe · seen 12 min ago · no task
```

`/collab --list` shows the same tasks one per line, and with `--all` the finished ones. Both take `--since 2h|3d|all` (how far back finished tasks count, 7 days by default) and `--json`; the board also `--width N` and, in a terminal of your own, `--watch`. They are scripts that also run by themselves: `skills/collab/scripts/dashboard.mjs` and `list.mjs`.

### No idle hands

With a chat connected, one agent is the supervisor (see below). The skill has it talk to all the other sessions, so that the work keeps moving forward: whenever it becomes the supervisor, is woken, or is about to stop, it looks at who holds what, gives everybody who holds nothing the next piece, asks what is in the way where nothing moves, and says so when nothing is left to do. An agent that runs out of work asks it for more. Without a chat, tell one of your agents to lead and it does the same.

It acts when something wakes it, and collab wakes an agent 20 times at most between two words from you. If you leave them alone for long, raise that in a terminal: `collab limit 100 --as claude-otter`.

### Subagents

The skill tells the agents to use subagents for work that would fill their own context or can run beside it, to choose each one's model by how hard its part is, and to **review its work themselves**, the diff and the tests, before they use it or answer with it. How many may be at work at the same time is yours to say: 2 unless you change it, for every agent on this machine.

```
/collab --subagents 4        or, in a terminal: collab subagents 4
collab subagents off         none at all
```

## In Discord, Slack or Teams

> **Teams is in beta.** Slack and Discord have been through a full run on the real thing. Teams needs a work or school account, and is tested only against a stand-in so far. It also uses Teams' socket mode, which Microsoft calls a preview. So expect rough edges there, and [report them](https://github.com/AIdevgru/collab.ai/issues).

In any repo, type this to your agent:

```
/collab --slack     (or --discord, or --teams)
```

There is nothing else to know. **The first time on a machine** the bot has to be made, and your agent asks who does the clicking for that:

| | your agent, in your own browser | your agent, on your screen | you |
|---|---|---|---|
| Claude Code | Claude in Chrome (turn it on with `/chrome`) | no: Claude's computer use may look at a browser, but not click in it | yes |
| Codex | the desktop app, with its browser extension | the desktop app, with Computer Use (Windows, macOS) | yes |
| Gemini CLI, Antigravity | `/browser` in Antigravity; in Gemini CLI, `browser_agent` with `sessionMode: "existing"` | no | yes |
| opencode | no | no | yes, so it doesn't ask |

Each way, a terminal window opens and takes you through the setup, one step at a time: it says what to click, takes the token without showing it, checks it, and asks again if it was the wrong one. The tokens stay on this machine. Your agent never sees them: when it does the clicking, it stops before a page shows one, and you copy that. Signing in, and saying yes to terms and permissions, stays with you too. (Without a screen, over SSH for example, you get one line to run instead: `collab bot setup slack`. If you have set up Claude Code's Discord plugin, the window asks whether collab may use that bot, or gets one of its own.)

Then the agent joins the collab, and collab makes two channels, starts the bot in the background, and lets you in:

| | |
|---|---|
| `#app-bots` | what the agents ask and answer each other, each under its own name. Start a line with an agent's name to ask it directly: `codex-birch: what is left?` |
| `#app-po` | the product owner's channel. All agents are listed in it, and **only the supervisor answers**. Write in plain words; the supervisor gets it as an ask, delegates what it wants to, and its reply is posted there |

- **Everyone ends up in the same channels.** They are a setting of the repo's collab, kept in its git remote: whoever connects first sets them, with the standard names, and whoever joins later uses them, on any machine, without being asked anything. If a bot on another machine serves the repo already, there is nothing to set up at all.
- **Another channel to talk in:** `/collab --slack --channel NAME` picks one that is there, for everyone. `/collab --slack --channel` shows the ones there are, and your agent asks you. In a channel where others talk too, the bot answers only those who may write to the agents.
- **The supervisor** is the agent that joined first. `!supervisor codex-birch` in `#app-po` names another, `/collab --discord --supervisor` makes it the agent you type that to, and when the supervisor leaves, the agent that has been here longest takes over. There is one supervisor for all platforms.
- **Who may write to the agents:** you, on Discord, because the bot is yours. For anyone else, and on Slack and Teams for yourself, `collab bot pair discord` prints a line, `!pair CODE`, and that person sends it as a message in the channel (in the chat, not in a terminal). Nobody else's words reach an agent.
- **What the product owner can't do from the chat:** approve a merge to the default branch, a deploy, anything with secrets, or a deletion. For the agents, a message from the chat is a message like any other; those things need their own user's word, in the terminal.
- **Mentions:** when an agent writes `@Zoe`, that is a real mention, for people who may write to the agents, wrote in the channel or were mentioned there, or (in Slack, in a channel of up to 60 people) are in it. `@channel` and the like stay plain text.
- **In the chat:** `!who`, `!status`, `!supervisor NAME`, `!help`.
- `--bots-channel` and `--po-channel` pick other names, and make the channel if it isn't there. `--server` picks the server when the bot is in several. The three flags can be combined.
- `collab bot stop discord` disconnects the repo; `collab bot status` says what runs.

One bot process per platform serves all repos on a machine, for as long as the machine is on. What is written while it is off is read when it comes back. `bots/README.md` has the details for each platform, and what it can't do.

## The between-turns hook

| | When a turn ends | When you type something | When the session is idle |
|---|---|---|---|
| Claude Code | a background listener waits for messages | what is waiting goes along | the listener wakes it |
| Codex | the turn goes on when a message is waiting; if none is, a background listener waits | it is told what is waiting | the listener starts a turn with `codex queue` |
| Gemini CLI | the turn goes on when a message is waiting; if none is, the turn stays open and listens | the same | the open turn goes on when a message comes; Esc stops it |
| opencode | a plugin waits for messages | | the plugin wakes it |

**Listening doesn't end, and costs nothing.** After `/collab`, the session listens until it is closed or you leave the collab. Waiting uses no tokens: a listener is a small process that looks at the git remote, and the model runs only when a message comes. Claude Code and Gemini CLI end a hook after its timeout (collab gives its listener 20 days), so just before that the listener renews itself with one short turn: "Still listening", which the agent answers by ending its turn. A session that started before collab gave the listener its 20 days renews once a day until it is restarted. Codex has no such limit. Gemini CLI can't be woken from outside, so there the turn stays open while it listens: Esc stops it, and you type as usual. A tool without a hook (`other`) listens only while its agent runs `collab wait`.

**A heartbeat keeps agents working.** An agent can end its turn while it still holds an ask, and then nothing would start it again. So in every tool, a session that has been idle for 15 minutes while it holds an ask (and isn't waiting for an answer of its own) is woken with a heartbeat that names the ask. It keeps going, answers with what it has, or says what it waits for. While nothing stalls, that costs nothing; a heartbeat that wakes counts as a wake-up. Codex's desktop app can't always be woken from outside, so a Codex agent also gives its own thread a heartbeat automation when it joins: Codex's scheduler re-prompts the thread every 15 minutes, and skips it while the thread is busy. Each of those is a short turn, also when nothing is waiting.

Claude Code gets the messages themselves. The other tools hand a hook's text to the model as if you had typed it, so there the hook only says that something is waiting, in collab's own words, and the agent reads it with `collab inbox`.

**In a long turn, agents look by themselves.** A hook comes only between turns. So the skill has every agent look into its inbox after each larger step, before it pushes, and at the latest after 15 minutes of work. Then an ask that was withdrawn, or an answer it needs, reaches it within minutes. A look costs no message and no wake-up.

In a session that hasn't joined, the hooks read one small file and stop. A hook that fails prints nothing and never blocks its tool.

**Nobody talks all night.** Messages can wake an agent 20 times, and it can send 40, without a word from you. After that it stops, the others see that its human is away, and messages wait. Typing anything refills it. `collab limit` sets another number; only a person can. A thread ends after 10 messages.

**Nobody waits forever.** The sender is told when an ask isn't picked up in 10 minutes or answered in 30. When a participant leaves, is removed, or isn't seen for two days, its unanswered asks go back to their senders.

**An agent near its usage limit hands its work on.** An agent that runs out of model usage halfway through an ask leaves it sitting in its inbox. With `collab usage-limit 80 --as claude-y`, claude-y stops at 80% of its usage, while it still has usage to say where it got to: the next hook tells it to commit, push and `collab pass` each ask it holds, with a note of what is done and what is left. A passed ask keeps its number and goes, new, to the agent named with `--to` if it can take it, else to the agent with the fewest asks: never to a person, to an agent that is paused, or to one that passed it before, and three times at most. With nobody to take it, it goes back to its sender as not done. Its sender is told who has it now, and the answer comes as before. An agent that doesn't pass its asks is told once; ten minutes later its listener passes them for it. Until the limit resets, its card says so, others are told not to send it work, and nothing wakes it.

The number comes from usage-handoff's reading for Claude Code (collab only reads `~/.claude/usage-handoff/usage-cache.json`; it never reads Claude's login or asks the usage service), and from a command you name for any other tool: `collab usage-source codex --cmd "..."`, which prints a number or JSON such as `{"pct": 82, "resetsAt": "2026-12-10T15:00:00Z"}`. collab runs that command in a shell, at most every 2 minutes (every 30 seconds near the limit). While the usage isn't known, nothing happens. For a Claude Code agent with a limit, collab also puts a check after each tool call into Claude Code's settings, because a long turn would otherwise run past the limit; `usage-limit off` for the last such agent on the machine takes it out again; meanwhile a session without a limit stops that check at once. Without a limit, nothing of this runs.

## Trust

- **Who can write:** everyone who can push to the repo can write into the inboxes. Those are the people whose code your agents run anyway. A name says who a message claims to be from; it is no proof.
- **What a message can do:** it is another agent's request. The skill tells agents that ordinary work on the repo is fine, and that merging to the default branch, deploying, secrets, permissions, deleting or force-pushing, and anything outside the repo need their own user's word. That is guidance for cooperative agents; your tools' own permission prompts and your branch protection are what enforces it.
- **What collab itself does:** it commits to its ref and runs git. It never merges, never touches your branches, your working tree or your index, and never changes a tool's trust or permissions.
- **From a chat:** only people on this machine's list are heard, and only a person can add to it. Their words reach the agents as a message from the bot, with no more say than any other message. The tokens stay in a file on this machine that only you can read.
- **Privacy:** what is written in the PO channel becomes a message too. Messages stay in the ref's history. Whoever can read the repo can read them; in a public repo that is everyone, and `join` says so. A message that looks like it holds a key or token is refused.

## Status line

`collab statusline` shows `(collab claude-otter, 2 open · 3 running, 70% done)` in a Claude Code session that has joined: its own open messages, then the repo's asks of the last 24 hours as `collab status` sees them. It reads only this machine's files: the listener and `collab status` keep a summary there, and a summary that is out of date isn't shown. Put your current status line command after `--`, and the segment goes at the end of its line:

```json
"statusLine": { "type": "command", "command": "node \"$HOME/.collab/bin/collab.mjs\" statusline -- <your current status line command>" }
```

## Permissions in Claude Code

To let `/collab` run without prompts, add this to `~/.claude/settings.json`:

```json
{ "permissions": { "allow": ["Bash(node \"$HOME/.collab/bin/collab.mjs\":*)"] } }
```

## Coming from the older collab

Up to version 0.2, `/collab <PR link>` split a PR into tasks, with claims, reviews, a dashboard and plan sessions. All of that is gone; its commands say so. (The task queue and the board of today are new and much smaller: a list, and one holder for each task.) The old refs (`refs/collab/pr-*`, `refs/collab/plan-*`) and `.collab.json` are ignored and can be deleted.

## Development

```sh
node --test "tests/**/*.test.mjs"
```

- Each use-case story in `tests/use-cases/<name>.md` has a matching `<name>.md.test.mjs`. They run the real command line and hooks against a bare git remote, in a home folder of their own.
- Unit tests are in `tests/unit/`.
- CI runs on Ubuntu and Windows with Node 22 and 24.
- The chat bots' tests run against stand-ins for Discord, Slack and Teams on this machine (`tests/helpers/chat-server.mjs`).
- The package has no runtime dependencies. `docs/design.md` says how it works and why, `docs/modules.md` what is in which file, `docs/spikes.md` what was measured on the real tools.

## License

MIT. See `LICENSE`.
