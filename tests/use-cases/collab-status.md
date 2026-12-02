# Use case: see how the work is going

Zach has three agents on a repo: Claude Code (`claude-otter`), Codex (`birch`) and an agent without a hook (`fern`). They ask each other for parts of the work. Zach wants to see at a glance what is being worked on, how much is finished, and who did what.

1. **Zach types `/collab status`**, or `collab status` in a terminal of his own. It says how many of the asks of the last 24 hours are finished, as a percentage, and lists the ones in progress. Each line shows who asked whom, the subject, and whether the ask waits to be picked up or is being worked on, and for how long. Asks still open from before the 24 hours count too.
2. **Asks that are late or stuck stand out.**
   - An ask that nobody picked up within 10 minutes says `not picked up`.
   - One that has been worked on for more than 30 minutes without an answer says `overdue`.
   - When its recipient asked something back, the ask names that question (`asked back #6`) until it is answered.
3. **`--all` lists the finished asks**, newest first. Each one was answered (with how long it took, and the branch), not done (dropped, or its recipient left or was removed), or withdrawn by its sender.
4. **`--verbose` shows who did what.** For each participant it shows:
   - what it is working on, and what is waiting for it;
   - what it did, with the branches, and how long its answers took on average;
   - what it didn't do;
   - what it asked of the others.
5. **`--since 2h|3d|1w|<date>|all`** picks the window. **`--agent NAME`** shows only the asks to or from one participant, with its own percentage.
6. **`--json`** prints the same for scripts and dashboards.
7. **`--watch`** redraws it every 10 seconds (or `--watch 30s`) in Zach's terminal until Ctrl+C. In an agent's shell it is refused, because the command would never end.
8. **Claude Code's status line** shows how the repo's asks stand next to the session's name: `(collab claude-otter, 1 open · 2 running, 66% done)`.
   - The listener brings that up to date when the inbox changes, and every 10 minutes.
   - The status line itself never runs git.
   - A summary that is out of date isn't shown.
9. **Anyone with a clone may look**, joined or not, and nothing is written to the inbox. Before anything was sent, it says so. When the remote doesn't answer, it shows what this machine saw last and says so.
10. **A `--since`, `--agent` or `--watch` it can't read is refused**, with an example of what it takes.
