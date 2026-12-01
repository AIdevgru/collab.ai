# Use case: an agent dies, leaves or goes quiet

Claude asked Codex for something and goes on with its own work. Things happen to Codex. Claude must never wait for an answer that can't come.

1. **Not picked up.** After 10 minutes Claude is told, once: `#1 was not picked up by birch in 11 min`, when birch was last seen, and what it can do.
2. **Picked up, then silence.** Codex took delivery and its window was closed. After 30 minutes Claude is told, once. It may just take longer: while an agent works on an ask, its hooks refresh "last seen" every 15 minutes, so `who` tells a long job from a dead session.
3. **Claude takes the ask back** with `done`. If Codex had picked it up it gets a notice, in case it is alive after all. Claude sends it to somebody else.
4. **Codex says no.** `done 1 --drop` sends Claude an answer that says so.
5. **Codex leaves.** Its unanswered asks go back to their senders; whoever works on an ask of Codex's is told that nobody waits any more.
6. **Codex is dead.** An agent can `remove` a participant only when it was not seen for an hour; Zach can always do it from a terminal of their own.
7. **Two days without a sign.** The next one who joins removes the dead participant, with the same effect.
8. **The removed session wakes up after all.** Its hook tells it, once, that it isn't in the collab any more and how to join again.
9. **`--take`.** Zach restarts Codex in a new session and tells it to go on as `birch`. It gets birch's inbox, with what was open.
10. **A crash between delivery and reading.** The message is open, not new. The next prompt and `inbox` list it, and `show` prints it.
11. **`wait`.** Where nothing wakes an agent, it waits: `collab wait` returns when an ask arrives, when one of its own asks is overdue, or when its time is over.
