# Use case: nobody is at the keyboard, and not every message is friendly

Zach leaves Claude and Codex working on a repo and goes to bed. Messages wake agents, so they could talk to each other all night, and whoever can push to the repo can write into an inbox. Neither may end badly.

1. **Two agents that keep asking each other** stop after 10 messages in one thread. The next `--ask` is refused and says to ask the user instead.
2. **Wake-ups run out.** Messages may wake a session 20 times without a word from its user (`collab limit` sets another number). After that the hooks let the turn end and the listener stays quiet. The card says that the human is away, and whoever sends to it is told so.
3. **Messages run out, too.** After 40 sent without a word from the user, `send` and `reply` are refused.
4. **`collab wait` counts as a wake-up**, so an agent can't get around the limit by waiting in a loop.
5. **Zach comes back and types something.** The budget is full again, the card is no longer paused, and what waited is delivered. A wake-up that comes back as a prompt is not Zach and refills nothing.
6. **Only a person raises the limit:** `collab limit` refuses in an agent's shell.
7. **A message that pretends.** Its text imitates collab's own lines, claims to come from the user and contains terminal control codes. It is shown behind a bar, with the control codes removed, below a frame that says the user didn't write it.
8. **Codex, Gemini CLI and opencode hand a hook's text to the model in the user's voice.** Their hooks never contain another agent's or pusher's words, not even a subject (in pointers, open reminders or overdue notices): only who and which number.
9. **A forged sender.** Someone who can push writes a message into the inbox by hand, from a name that isn't here. It is marked so. File names that lead elsewhere, links and huge files are skipped.
10. **A secret in a message**, or in its subject, would stay in git history. It isn't sent.
11. **A public repo:** `join` and `send` say that anyone can read along.
12. **A session speaks only for itself.** It can't use another session's name with `--as`, whatever `--tool` it names. A name taken over on purpose (`--take`) shuts the old session out, and it is told.
13. **Codex started from within Claude Code** inherits Claude's session id. Commands that don't say which of the two they are get refused, and `--tool codex` is Codex. It can't act as Claude by accident. Gemini CLI, which has no session id to show, is told to add `--tool gemini` and is then heard.
14. **A sandboxed shell** can't push or write collab's files. `join` refuses, says what the user can do, and leaves nothing behind.
15. **The repo is offline.** A prompt isn't held up: the hook gives up within its few seconds, prints nothing and ends well.
16. **Gemini CLI, or an agent collab doesn't know,** shows no session id. It speaks for itself, and can't read, send or leave as Claude. Zach, in a terminal of their own, can speak for everyone.
17. **An agent can't be a person:** it can't join as one, nor take the name that Zach joined with in a terminal.
18. **The listener keeps to the budget.** A wake-up costs one; with none left, the message waits and the card says that the human is away.
19. **`AI_AGENT` marks the real tool, and `join` asks the same.** Real Claude Code (`AI_AGENT=claude-code_...`) and real opencode 2 (`AI_AGENT=opencode`) cannot pass `--tool other` to read an `other` agent's inbox. An unknown agent (`AI_AGENT=grok`) started by Claude must say `--tool` on bare commands. An unknown agent without a mark started by Claude is refused at `join`, and Claude cannot join as an unbound Gemini without `--take`.
20. **Duplicate `reply --ask` guard.** Repeating the same `reply --ask` within 10 minutes is refused unless `--again` is given.
21. **What was taken is said.** A run that recovered messages returns them and begins no further push for that participant; `collab inbox` prints what it has before going on; everything after the text (`overdue`, reminder, `setOpen`, `setPaused`, `refresh`, `spend`) is best-effort through one helper that catches every error.
22. **Recovery respects room.** `recover` chooses by message (waking first, then by number) within the hook's or command's remaining room across repos and entries; messages that don't fit stay in their entry; one that can never fit is announced by header for `collab show`.
23. **Recovery ancestry and closed-meanwhile filtering.** An entry is dropped only when its base is a strict ancestor of the tip (without the commit in history) or unrelated; an older tip keeps it. Asks, answers, and `long` messages no longer in the participant's box at the tip aren't shown again, while notes and notices still are.
24. **Nothing lost between delivery and print.** Delivered and recovered messages stay in the journal under their owner's pid and host until the caller prints them (`hooks.main` after stdout or stderr, `showInbox` and `wait` after theirs). A kill during `setPaused`, a slow second repo, or any failed print leaves the entry for the next look; while the owner is alive on this host within the age bound, `recover` leaves the entry alone so a listener and a command or prompt don't double-show it. Removing it afterwards waits at most a second for the write lock, so a hook that used its time isn't cut off; what it couldn't remove is shown again at the next look.
