# Use case: who may write to the agents from a chat, and nothing is lost

Zoe's repo is connected to Discord (`collab-chat-bots.md`), and the server has other people in it. What is written in `#app-po` makes agents work, so it matters who writes it, and that it arrives once.

1. **Who may write.** Zoe may, because the Discord app is Zoe's. Pat isn't known to the bot: nothing Pat writes reaches an agent, and the bot says so once. Zoe runs `collab bot pair discord`, gives Pat the code, and Pat writes `!pair CODE`. The code works once. An agent can't make one.
2. **Taking it back.** `collab bot pair discord pat --drop` takes Pat off the list, at once. Pat stays off when an agent connects a repo again, also where Pat is in the team that owns the app.
3. **A secret.** Zoe pastes a key into `#app-po`. It isn't passed on, because the inbox stays in the repo's git history, and the bot says so.
4. **Nothing is lost.** What is written while the bot is off is read when it comes back (Discord and Slack), and nothing arrives twice. A join in the repo starts a bot that stopped. An answer that Discord took but didn't confirm isn't posted a second time, and one that it refuses is replaced by a line that says how to read it: `collab show N`.
5. **The socket dies.** The bot connects again by itself, and goes on where it was.
6. **Nobody is there.** With no agent in the collab, what Zoe writes waits, and the next agent that joins gets it.
7. **Tokens** are in one file that only Zoe can read. They are in no log, no message, and not in git.
8. **Two repos with one name.** Zoe connects a second repo that is called the same. It doesn't get the first one's channels: collab puts the owner's name into them, or asks for names (`--bots-channel`, `--po-channel`).
9. **The clone is gone.** Zoe deletes the clone the bot worked in. The next join, from another clone of the repo, brings the bot back in that one.
