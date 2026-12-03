# collab: an inbox for every agent on a repo, in git

## What it is for

1. `/collab` is an inbox system that lives in the repo's git remote. There is no task split-up and there are no leases.
2. It is repo-wide: participants `/collab` on the repo (no PR, no issue), and whatever they are working on gets delegated between them by message.
3. Each participant has an inbox that it listens to and responds to, all driven by git.
4. `/collab` installs a hook, so each agent checks its inbox between turns.
5. Claude Code, Codex, Gemini CLI and opencode are supported.

## The ref

One ref on the remote, `refs/collab/inbox`, holds everyone's inbox. **Its tree is what is true now; its history is the archive.**

```
README.md                  what this ref is
format                     the layout version (1)
next                       the next message number
agents/<name>.json         { name, tool, by, joinedAt, seenAt, epoch, pausedAt? }
inbox/<name>/new/<n>.md    sent, not delivered yet
inbox/<name>/open/<n>.md   delivered, not dealt with yet
```

- **A custom ref, not a branch.** On GitHub it triggers no Actions, deploy previews or "Compare & pull request" banner (docs/spikes.md, 1b). A push rule or a pre-receive hook of the server can still refuse it; `collab` then prints what the server said.
- **Every write is a compare-and-swap:** a commit on the tip, built with plumbing in a temporary index (the working tree, HEAD and the index are never touched), pushed with `--force-with-lease=<ref>:<tip>`. Whoever loses the race reads the new tip and applies the change again, so numbers are unique and nothing is lost.
- **Optimistic:** a write starts from the newest tip this machine knows, without asking the remote. The push says whether that was right. What the operation refuses on such a copy ("no such participant"), or finds nothing to do on, is asked again on a fresh one.
- **A push can land although the client saw an error.** Before trying again, collab looks whether its commit is in the remote's history, so a message is never sent twice.
- Pushes use `--no-verify` (a repo's pre-push hook must not run its test suite for a message), `--no-follow-tags`, `--recurse-submodules=no` and no signing. Git gets no terminal, no window of Git Credential Manager, and ssh in batch mode. (An askpass program that is set, such as VS Code's, still answers: for some people that is how git signs in. After a look that failed the next one waits 30 s.) Every child process has a time limit.
- Nothing trusts local state. A mirror ref spares refetching history, and a tip cache spares looking (an answer of the remote never replaces one that is newer, and only a fresh look can take a session's name away); agents that share a clone can't get in each other's way.
- A commit's author is `collab (<participant>)`, with no person's name or address.

## Messages

A Markdown file: a header of `key: <JSON value>` lines between `---` lines (so no value can forge another header line), then the body.

| kind | made by | wakes the recipient | leaves the inbox when |
|---|---|---|---|
| `ask` | `send`, `reply --ask` | yes | answered (`reply`), refused (`done --drop`) or taken back by its sender |
| `answer` | `reply` | yes | `done`, or the next message in its thread |
| `notice` | collab (an ask was withdrawn) | yes | delivered |
| `note` | `send --fyi`, `send all` | no: it comes along with the next message, or at the next prompt | delivered |

- **Moving a message from `new/` to `open/` is the delivery.** A process shows only what its own commit moved, so a listener, a prompt hook and `collab inbox` that look at the same moment show each message once. It is also the read receipt, and the only cursor. Before a delivery's push, collab records the commit, its base tip, the participant's epoch, the message numbers, and the owner's pid and host on this machine under the write lock. A refused push removes the record; a push that times out strips the owner so the next look can recover it; a push that succeeds keeps the record under this process's hold until the caller has written the messages to stdout or stderr (`hooks.main`, `showInbox`, `wait`) and removes it afterwards. If the push times out or the process dies or fails to print, the next look (prompt, `Stop`, listener, `inbox`, `wait`) reconciles the record under the write lock: while an entry's owner is alive on this host within the 2-minute age bound (so a reused pid can't hold it forever), `recover` leaves it alone so a listener and a prompt hook or `collab inbox` don't show the same message twice; otherwise, if the commit is in the tip's history, it chooses messages like `claim` (waking first, then by number, within the remaining room across repos; anything that doesn't fit stays unowned in its entry, an unfittable message is announced by header for `show`, and asks, answers or `long` messages already closed at the tip are skipped while notes and notices are still shown), claims the chosen messages under this process's hold, shows them from the commit's parent (in user-voice hooks it points at them and keeps the record so `collab inbox` shows them), and removes the claimed record only after printing; if the tip is still the base or older than the base, it keeps the record; otherwise (base strictly before tip without the commit, or unrelated) the lease can no longer land and the record is dropped while the messages stay `new`. A run that recovered messages says them and begins no further push for that participant, `collab inbox` prints what it has before going on, and everything after the text (`overdue`, reminder, `setOpen`, `setPaused`, `refresh`, `spend`) is best-effort through one helper that catches every error. `leave` and `--take` clear the records. Because the record is removed only after printing, a process killed after the push lands and before it prints (during `setPaused`, a slow second repo, or any interrupt) loses nothing and the next look recovers the messages; a kill right after printing and before removing the record can show them twice, never zero times. A hook waits at most a second for the write lock to remove its records (a command 5 seconds); if another process holds it longer, the next look shows the messages again.
- **Messages are shown whole.** What doesn't fit (Claude Code cuts hook text at 10,000 characters, and a session in several repos shares them) stays `new`; one that never fits is announced by its header, to be read with `show`.
- **One recipient per ask.** Work sent to two would be done twice. The same ask (or `reply --ask`) sent again within 10 minutes is refused (`--again` sends it).
- **No acknowledgements.** An answer takes no reply, only `done` or `--ask`.
- `reply --branch` checks that the branch is on the remote: nobody can see an unpushed one. `send` stamps the sender's branch and commit and says when they aren't pushed.
- A reply closes the ask and the answers of its thread that were delivered. One that nobody has read stays.
- 64 KB a message. What looks like a key or token, in the text or the subject, is refused: git history is permanent.

## Nobody waits forever

- `seenAt` in the card is refreshed by writes, every 15 minutes while an ask is being worked on, and every 6 hours otherwise.
- The sender of an ask is told once when it wasn't picked up in 10 minutes, and once when it has no answer 30 minutes after that. An impossible `pickedAt` (from a skewed clock, before the send time or in the future) is clamped back to the send time.
- `leave`, `remove`, and the next `join` after 48 hours without a sign take a participant out (the 48-hour and 1-hour checks assume reasonably synced clocks across machines, since git has no server clock). Its unanswered asks go back to their senders as answers, and whoever works on one of its own is told.
- An agent may `remove` only who wasn't seen for an hour; a person may always.

## Nobody stalls

Waiting for messages isn't enough: an agent can end its turn while it still holds an ask, and nothing starts it again. Every tool gets a heartbeat for that (`heartbeat.mjs`).

- **The listener beats.** A session is idle from the moment a listener starts (at the end of a turn) until its next prompt (`idleAt` in the record; the prompt hook clears it, so a Claude Code listener left running from an earlier turn doesn't beat into a busy one). After 15 idle minutes, a participant that holds an open ask, and has no ask of its own out with someone else, is woken with a heartbeat that names the asks and says to go on, to answer with what it has, or to say in one line what it waits for. Claude Code, Codex's idle listener, Gemini CLI's held turn and opencode all get it. A due heartbeat doesn't wait for the listener's one-minute timers, because it reads only local state.
- **`collab wait` beats** for tools without a hook: a wait of 5 minutes or more that ends without a message names the asks still held instead of saying "No message".
- **Codex's desktop app** can't always be woken from outside (a queued prompt doesn't always start a turn in an idle thread), but it has a scheduler of its own: a heartbeat automation re-prompts one thread on a schedule (`automation.toml` in `$CODEX_HOME/automations/<id>/`, `kind = "heartbeat"`, `target_thread_id`). `join` in Codex tells the agent to make one with its `automation_update` tool, every 15 minutes, with a prompt collab writes; the prompt hook reminds a thread that has none every 6 hours at most (not where the app's folder isn't there, and not when one is paused, because its user paused it); `leave` says to delete it. Codex skips a heartbeat while the thread is busy. A thread whose automation is on gets no heartbeat from its listener, so it isn't woken twice.
- **A heartbeat is a wake.** It costs one of the 20 wake-ups. The automation's prompt starts with `[collab] Heartbeat (Codex automation)`, so the prompt hook doesn't take it for the user's: it refills nothing, it names the held asks, it costs a wake-up only when there is mail or a held ask to act on, and with no wake-ups left it tells the agent to end its turn in one line. A heartbeat the idle listener queued comes back as a prompt that starts with `[collab] Heartbeat:` instead, and is neither paid for nor named again.

## How it's going

`collab status` reads what became of the asks from the ref's history, so nothing is written for it, and anyone with a clone may look.

- Each commit says what it did to the message files (`store.changes`: `git log --raw` over `inbox/` and `agents/`, and one `cat-file --batch` for the files it added or removed). An ask is sent when its file appears in a `new/` box and picked up when it moves to `open/`. It is finished when it leaves: answered (an answer with its number in the same commit), not done (a "Not done:" answer, or its recipient's card removed in the same commit), or withdrawn by its sender.
- The inbox as it is now wins over the history: what is in a box is in progress.
- The window (24 hours, or `--since`) holds the asks still open and those sent or finished in it. The percentage is the finished ones out of those, rounded down, so 100% means all of them. At most 10,000 commits are read, from 5 minutes before the window, because commit dates come from the writers' clocks.
- Claude Code's status line may not run git. `collab status` (its default view) and the listener (when the tip changes, and every 10 minutes) leave `{ tip, at, running, finished, total }` in `repos/<key>/status.json`. The status line shows it for an hour while the tip is the same, and for 5 minutes after the tip moved.

## Nobody talks all night

Messages wake agents, so two of them can keep each other busy with nobody there.

- A session may be woken 20 times (a listener's wake-up, a continued turn, a `collab wait`) and send 40 messages since its human last typed something. A typed prompt refills both; a wake-up that comes back as a prompt doesn't.
- Only messages count. Listening is free: a listener's renewal costs no wake-up, and neither does a `collab wait` of 5 minutes or more that ends without a message. A shorter quiet wait still counts, so an agent that polls fast still runs out.
- Out of wake-ups, the hooks let the turn end, and the card gets `pausedAt`, which `who`, `send` and the overdue notices show. Messages wait.
- `collab limit N` sets another number and refuses in an agent's shell.
- A thread takes no more asks after 10 messages.

This is a stop for cooperative agents, kept in a file on their own machine: one that leaves and joins again starts afresh, and a prompt that a tool's own scheduler sends counts as typed, except collab's own heartbeat prompt.

## Who am I

- Names are a tool and a word (`claude-otter`), or what the human picks (`/collab as backend`).
- `join` records the session under `~/.collab`: which session is which participant in which repo. The repo's key is a hash of its remote's URL, so every clone and worktree of it on one machine is the same repo.
- The session id comes from the tool's own environment (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`; for opencode 1 from collab's plugin). `AI_AGENT` is read as a tool mark too: a value starting with `claude`, `codex`, `gemini` or `opencode` (any case) marks that tool, and any other value marks `other`. An agent that forgot its name after compaction is still who it was, joining again is harmless, and a session can't use another session's name or join with a `--tool` its shell doesn't show: not with `--tool`, not from a shell that shows no id, and not a person's. A person, in a terminal of their own, may speak for all of them.
- **Gemini CLI gives its shell no session id**, nor does opencode 1 before it has loaded the plugin. There `join` prints a one-time token; the tool's hook finds it in the session's transcript or in the command's output, and knows which session joined. The agent's commands carry `--as NAME`. Two sessions of one such tool can't be told apart. When the shell later carries a session id of that tool (such as opencode 1 after restarting with the plugin), the record is still unbound, and that session has no participant of its own in this repo, the command (or `join --as`) binds it: `session` is set and `env` becomes true, so `--as` is no longer needed and nobody else can get in.
- **`/clear`** in Claude Code gives the same process a new session id. The hook recognizes the process and the participant moves along. Pids are used again, so the same pid isn't enough: the old session's listener must have had a heartbeat in it half a minute ago, or have woken the session (`pid: null`) within the last hour (nothing renews the file until the turn ends). If the user cancels the first turn before a listener starts, or sits idle past the 24-hour listener timeout (or an hour after a wake without a turn ending), `/clear` does not carry the name across.
- **Nested agents** (Codex started by Claude Code) inherit the outer tool's variables. Which of the two is asking can't be seen, so a command that doesn't say (`--tool`) is refused rather than guessed.
- `epoch`, a random value in the card and the record, tells two holders of one name apart: after `--take`, the old session's writes are refused and it is told. It is readable by everyone and proves nothing.

## The between-turns hook

| | end of a turn | a prompt | start, `/clear`, resume | idle |
|---|---|---|---|---|
| Claude Code | `Stop`: the listener | `UserPromptSubmit`: messages as context | `SessionStart`: who you are | the listener (`asyncRewake`) exits 2 with the messages, which wakes the session |
| Codex | `Stop` → `decision: block`; with nothing to say, it starts the idle listener | `UserPromptSubmit` → `additionalContext` | | the idle listener runs `codex queue`, which starts a turn |
| Gemini CLI | `AfterAgent` → `decision: deny`; with nothing to say, it holds the turn open and listens | `BeforeAgent` → `additionalContext`; ends a hold left running | | the held turn goes on with `decision: deny` |
| opencode 1 | plugin, `session.idle` → `promptAsync` | | | the same |
| opencode 2 | plugin, `experimental.idle` → `synthetic` | | | the same |

- **Whose voice.** Claude Code marks hook text as not the user's, so it gets the messages themselves, in a frame that says who wrote them. Codex, Gemini CLI and opencode give hook text to the model as the user's words. Another agent's words must not arrive that way, so there the hook gives a **pointer**, in collab's words: numbers, kinds and participants' names. The agent reads the rest with `collab inbox`, as a tool's output, where whatever protection the tool has against instructions in tool output still applies. The end of a turn points at a message once (keeping every message number in `pointed` while it is still `new` in the box or still in an in-flight entry), or an agent that doesn't read it could never stop.
- **Fail open.** Whatever goes wrong, a hook prints nothing and exits 0. At a prompt it refills every joined repo's budget before touching the network, looks at the remote only when nobody on this machine has in the last minute (or immediately when an in-flight delivery is pending), and caps `ls-remote` at 6 seconds (if it fails, the hook does not fetch or push; if it answers, the rest of the run may use the shared 12-second deadline, 15 at the end of a turn). No hook begins a push in a repo whose last look failed within the last 30 seconds (an older error in `tip.json` leads to a fresh look); after a push started by a hook or listener is cut off, hooks skip pushes in that repo (delivery, `setPaused`, `refresh`) for 5 minutes or until a push succeeds or the tip changes, while the listener keeps retrying every 30 seconds in the background. Hooks wait at most 2 seconds for the write lock (commands keep 60 seconds; dead or stale locks are reclaimed atomically under a `.steal` lock so two processes never hold a lock at once), messages are delivered before `setPaused(false)` runs with what time is left, and a delivery isn't begun with less than 3 seconds left (`minPushMs`, so its messages stay `new`).
- **Listening doesn't end while the session lives, and costs no tokens.** Each tool gets what it can do (measured in docs/spikes.md):
  - Claude Code's listener runs as an `asyncRewake` hook, which Claude Code ends at the entry's timeout. collab gives it 20 days (a JavaScript timer can't wait more than 24.8), and the listener renews itself 10 minutes before: it wakes the session with a line that asks for nothing, the agent ends its turn, and the next listener starts. That costs no wake-up. A session that started before collab gave the entry its 20 days may still run the old one-day entry, so a listener whose Claude Code process (`CLAUDE_PID`) is older than that change (`hooks-grown.json`) renews after a day.
  - Codex runs a hook only at a prompt and at the end of a turn, but `codex queue --thread <id> --message <text>` puts a prompt into a session's queue, and Codex starts it as soon as the session is idle. So when the `Stop` hook has nothing to say and no listener is waiting, it starts one of its own (`collab hook codex idle`), which waits as long as the Codex process lives, then queues the pointer with that process's own `codex`. On Windows it is started through `Start-Process`: a child of the hook would hold the hook's output open, and Codex would wait for it. Codex's hook entries stay as they are, so nobody trusts anything again.
  - Gemini CLI can't be woken from outside. With nothing to say, its `AfterAgent` hook holds the turn open and listens, for as long as its timeout allows (20 days for entries collab writes now, which pass the hook that timeout in `COLLAB_HOOK_TIMEOUT_MS`; an older entry's 30 seconds is too short, so it doesn't hold). Esc gives the user the prompt back within a second, but Gemini goes on running the hook. The next prompt ends it (`BeforeAgent` drops the listener slot), and a hold that is still running loses its slot to the next one. A pointer it gives a cancelled turn is not lost: the next prompt points at the message again.
  - opencode's plugin starts its listener with no timeout.
- **The listener** (Claude Code, opencode, Codex's idle listener, Gemini CLI's held turn): one per session, with a heartbeat file. It ends when its tool's process is gone, when another takes its place, when this session leaves on this machine (without waking it), or when it has something to say. It looks every 5 seconds, and every 15 after 10 quiet minutes; both the listener and `collab wait` run `recover` only when entries or the tip changed (or the lock was busy), the listener polls at 5 seconds instead of 15 while an entry is unsettled (tip still its base), and `collab wait` always looks at the remote at most every 5 seconds and uses the cached tip in its last 3 seconds once it has looked at least once so a quiet wait doesn't time out at its deadline. All sessions on a machine share one look at the remote. After any failed delivery, failed `setPaused` (when out of wake-ups, whatever is pending), or failed fetch, both the listener and `collab wait` wait 30 seconds or until the tip changes; `wait` retries mail it saw locally once the remote answers again and exits with an error instead of claiming "No message" while the remote could not be checked or waiting mail remains.
- **Settings are merged, never rewritten:** other hooks, settings, indentation, line ends and a BOM stay. One backup, atomic writes with the file's own permissions, through symlinks, under a lock. The JSON is written anew in the file's indentation; uninstalling gives the very bytes back when nothing else changed meanwhile. A file that can't be parsed, kept as it is (a number too large for JavaScript) or written is left alone, and `join` goes on and prints what to add. An entry of ours that is there is never touched, because Codex asks its user to trust each new version of a hook. The one exception is the timeout of a listener entry in Claude Code and Gemini CLI, which neither tool asks about: it only grows, to 20 days. collab never writes Codex's trust.
- **A hook that never ran** (not trusted, switched off, managed settings) is noticed: 15 minutes after joining, `send`, `reply`, `who` and `inbox` say so and what to do.
- Gemini CLI checks commands that repeat text from earlier tool output and asks the user before it runs them (without a user it refuses them). collab's commands do that, because `join` prints them. That check protects the user, so collab leaves it alone; a message whose command was refused stays in the inbox.

## Sandboxes

A sandboxed shell (Codex's default) can't write `.git` or push, and half a participant is worse than none. `join` tries a write in `~/.collab` and in the git folder and, when it can't, refuses and says what the user can do. An earlier version carried such an agent's mail in and out through its hooks, which run outside the sandbox. It was cut: it moved a sandboxed agent's writes past the sandbox its user had chosen.

## Trust

- Whoever can push to the repo can write the ref, including cards and messages made by hand. That is the same set of people whose code the agents run. They can break it (delete the ref); they must not be able to pass for an agent's own user.
- The tree is therefore read as untrusted: names, headers, dates (only as collab writes them: `Date.parse` takes any text in parentheses) and sizes are checked, links, odd paths and huge files are skipped, and a message from a name that isn't here is marked. Control, bidirectional and invisible characters are removed before anything is printed, and a body is printed behind a bar, so it can't imitate collab's own lines.
- SKILL.md and every frame say what a message can't authorize: merging to the default branch, deploying, secrets, permissions, deleting or force-pushing, and anything outside the repo.
- In a public repo the messages are public. `join` finds out with an anonymous `ls-remote` and says so; `send` says it again.

## Left out on purpose

Tasks, plans, claims, scopes, sub-PRs, reviews, verify, merge, dashboards kept anywhere (`status` only reads the ref), plan sessions, invites, session keepers and the relay of the older design; every GitHub API call (the one use of `gh` is `gh auth token` for a clone pinned to an account with `git config collab.login`); an outbox for sandboxed agents; a Codex hook that holds the turn open until mail comes (`codex queue` wakes an idle session instead, and a message typed into the steer box while a hook held the turn waited until the hook ended). Gemini CLI holds its turn because it has no other way to be woken. `statusline` stays, because status lines run through it.

## Tests

Unit tests for the core modules, and use-case stories (`tests/use-cases/*.md`) with the real command line and hooks against a bare remote: joining and delegating, the hooks of each tool with their real input and output, races between ten writers and between listener, hook and command, a push that landed although the client saw an error, budgets, hostile content, dead agents, installing and uninstalling. What needs the real tools (docs/spikes.md) was run by hand with each CLI, an isolated home and a mock model.
