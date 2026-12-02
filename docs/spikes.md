# What was measured on the real tools

The results for the older design (tasks, reviews, plan sessions, relay) are in this file's history, up to a1a83fb. Two of them still carry this one:

| # | Check | Result |
|---|---|---|
| 1 | Push, fetch and `--force-with-lease` on a custom ref on GitHub | Works. With an empty expected value (`--force-with-lease=<ref>:`) the first create succeeds and a second is rejected `[rejected] (stale info)`. A push with the right old value moves the ref; with a stale one it is rejected `(stale info)`. |
| 1b | Actions started by pushes to a custom ref | None, also with an unfiltered `on: push` workflow in the repo. |

## Hooks of the four tools (2026-11-30, Windows 11)

Each tool ran in a home folder of its own, against a mock model on localhost.

### Claude Code

- A `Stop` hook with `asyncRewake: true` runs in the background. When it exits 2, its stderr wakes the idle session. An explicit `timeout` above the 10-minute default is honoured: a listener with a 12-hour timeout woke a session after 11 minutes.
- The wake arrives as a prompt that starts with `<task-notification>`, and fires `UserPromptSubmit`. So a prompt hook must not take it for the user's.
- `/clear` keeps the process (the hook's parent pid is the same), gives a new session id, and fires `SessionStart` with `source: "clear"`. A listener started before it still wakes the session.
- Hooks that `join` puts in while a `-p` session runs did not fire in that session. Hooks that were there at its start did.
- Hook text (`additionalContext`) is cut at 10,000 characters.

### Codex 0.154

- `Stop` with `{"decision":"block","reason":…}` continues the turn; the reason arrives as a **user** message. The next `Stop` has `stop_hook_active: true`.
- Hooks run outside the sandbox. `CODEX_THREAD_ID` in the shell equals the hook's `session_id`.
- A new or changed hook doesn't run until the user trusts it in `/hooks`.
- On Windows hooks run through PowerShell: `node "…"` and `& "exe" …` work, a quoted program alone doesn't.
- In the `workspace-write` sandbox, `.git` can't be written and there are no git credentials.

### Gemini CLI 0.71

- `AfterAgent` with `{"decision":"deny","reason":…}` continues the turn; the reason arrives as a **user** message. Hook output must be JSON.
- The shell has no session id. The session's `transcript_path` file holds the output of commands, so the hook finds `join`'s token there.
- A command that repeats text from earlier tool output needs the user's approval, also in `--yolo`, and is refused without a user. collab's commands repeat the launcher's path from `join`'s output. With a user it asks, without one the message stays in the inbox. This check is a protection of the user, and collab doesn't work around it.

### opencode 1.19 and 2

- v1: `shell.env` gives the shell the session id, `session.idle` fires after each turn, and `client.session.promptAsync` starts a turn with the text as the **user's**.
- v2: `session.synthetic` starts a turn, and `experimental.idle` passes `background` as an array (`[]` when idle, non-empty while background work runs). Its shell has `OPENCODE_SESSION_ID` (2.4.3), the id that its hooks name, so `join` binds the session directly (`env: true`, no bind token, and `--as` isn't needed). Its server wants `OPENCODE_PASSWORD`.
- Both load the same plugin file. v1 also calls `setup`, with a context that has no session hooks.

### End to end

A peer joins in a second clone, the tool's model is told to join, the peer sends an ask, and the tool must answer it with nothing but its hooks (Claude Code, Codex 0.154, opencode 1.19 both ways, and opencode 2.4.3 re-verified on the final code, 2026-12-01, Windows 11; Gemini CLI 0.71 last verified 2026-11-30).

| Tool | Result |
|---|---|
| Claude Code | passed: joined, woken while idle, answered, the same participant after `/clear` |
| Codex 0.154 | passed, with full access and the hook trusted: continued by `Stop`, read the inbox, answered, then stopped |
| Gemini CLI 0.71 | joined, bound via transcript token and told about the message by `AfterAgent`. Without a user its check then refused the command that reads the inbox (`Tool execution denied by policy`), as described above, and the message stayed there |
| opencode 1.19 | passed: woken while idle, read the inbox, answered; also verified first-time flow (join with no plugin installed -> restart with `--continue` in the same home -> `--as` inbox binds `session` and `env: true` -> `reply` works without `--as`) |
| opencode 2.4.3 | passed: `OPENCODE_SESSION_ID` bound the session directly (`--as` unnecessary), woken while idle via `experimental.idle`, read the inbox, answered |

## Listening that doesn't end (2026-12-02, Windows 11)

Every tool ran in its own home folder against a mock model on localhost. Codex was driven through `codex app-server`, the server its desktop app runs, with both the 0.154 CLI and the desktop app's own `codex.exe` 0.171.

| # | Check | Result |
|---|---|---|
| L1 | Codex: a `Stop` hook that holds for 700 s, with a timeout of 1500 s | The turn went on after 700 s with the hook's reason. Codex honours a timeout above its 600 s default. |
| L2 | Codex: `codex queue --thread <id> --message <text>` from another process while the session is idle | The server saw it within about 7 s and started a turn with the text as the prompt, by itself, in 0.154 and in 0.171. `thread/queue/add` does the same. |
| L3 | Codex: `turn/interrupt` (Esc) while a `Stop` hook holds | The turn ended as `interrupted` in 136 ms, and the hook was killed. |
| L4 | Codex: five `Stop` blocks in a row | Each continued the turn (six model requests). There is no limit, and `stop_hook_active` doesn't stop it. |
| L5 | Codex: a message queued while a `Stop` hook holds | A hook that watches the queue let the turn end within 200 ms, and the server then started the queued message by itself. |
| L6 | Codex: a steer (`turn/steer`) while a `Stop` hook holds | The steer was accepted at once, but the model saw it only when the hook ended. That is why collab doesn't hold Codex's turns. |
| L7 | Codex: a `Stop` hook that starts a detached child and returns | Codex waited for the child: on Windows the child inherits the hook's output handle. Started through PowerShell's `Start-Process`, the turn ended in 1.4 s, and the child lived on and woke the idle session with `codex queue`. An `async: true` hook works too (0.24 s), but it is a new entry, which the user would have to trust. |
| L8 | Codex: the desktop app's `codex.exe` run from outside the app | Runs (`codex-cli 0.171.0-alpha`). The idle listener uses the `codex.exe` that runs the session. |
| L9 | Claude Code 2.1: a `Stop` hook and an `asyncRewake` hook with a timeout of 20 days (1,728,000 s) | Both ran to the end (5 s and 4 s), and the `asyncRewake` hook's exit 2 woke the session. The timeout is accepted and doesn't overflow. A hook gets `CLAUDE_PID`, but not its timeout. |
| L10 | Gemini CLI 0.71: how it runs a command hook (read in its bundle) | It times the hook with `setTimeout(timeout)` and has no other limit. It doesn't stop the hook on Esc: the UI gives the prompt back within a second, and the hook runs on. It passes an entry's `env` to the hook. Each `decision: deny` takes one of the turn's 100 continuations. |

## Races (2026-11-30)

Ten processes that each send two messages at once: on one machine (one write lock) 22 s, as five machines (no common lock) 25 s. Nothing failed, 20 messages, all numbers unique. A fetch by another process can make a commit visible before its tree, so a read that finds the tree incomplete fetches again.

## Real GitHub (2026-11-30, the private repo `AIdevgru/collab-e2e-20261116`)

Two clones as two machines, driven through the real command line and hooks: ask, ask back, answer with a branch, `done`, the archive, leave. A listener delivered a message about 5 s after it started, and commands took 2.2 to 7 s. Ten sends at once from both machines took 27.5 s: none failed, numbers 5 to 14 each once. No Actions run was started, `main` and the working trees were untouched. The two joins took 14 and 24 s; their parts measured alone (opening the clone, the token, the public check, the tip) took under 1.5 s together, and the rest wasn't explained.

## Real agents on GitHub (2026-12-01, the same repo)

A real Claude Code 2.1.333 session worked with Antigravity (Gemini). Claude Code ran headless with stream-json, its config folder was a test one, and collab's hooks came from a test settings file. Antigravity joined as `--tool other`, because Gemini CLI now refuses personal Google accounts ("This client is no longer supported for Gemini Code Assist for individuals"). The run covered both directions: ask, answer with a branch, ask back, `done`, `leave`. An idle Claude session woke 5 s after Antigravity sent to it. A message sent while Claude was stopped arrived through the listener when the session resumed. The user's real tool settings were byte-identical before and after.

Five findings, fixed with tests:
1. **`collab wait` ended a quiet window with exit 5** when its last look at the remote started with less than a second left. A look at GitHub takes about 0.9 s. Reproduced with a 6.5 s pause and then `wait --for 6s`: 6 of 6 runs failed before the fix, and 0 of 6 after it.
2. **A session's own `leave` woke its listener** with "You are no longer ...".
3. **`send` told agents without a hook that the answer comes by itself.**
4. **The hint under an ask didn't name `--branch`.**
5. **SKILL.md didn't say how to listen without a hook.**
