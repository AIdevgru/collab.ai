# Use case: join a repo's collab and delegate work

Zach has Claude Code open in a clone of a repo, and Codex in another clone. There is no PR and no issue, just work to do.

1. Zach types `/collab` in Claude Code. Claude joins the repo: it gets a name (`claude-otter`), sees that nobody else is here yet, and how the others join.
2. Zach types `$collab as birch` in Codex. Codex joins as `birch` and sees Claude. Joining again in the same session keeps the name.
3. Claude works on a feature and wants its tests written meanwhile. It sends one ask to `birch`. An ask goes to one participant; sending it to two is refused, or both would do it. Sending the same ask twice by accident is refused, too.
4. Codex's inbox shows the ask: who sent it, the text, and how to answer (including `--branch`). Once shown it is open, not new, so Claude's `who` shows that it was picked up.
5. Something is unclear. Codex asks back with `reply 1 --ask`. Its own ask stays open. Claude answers, and Codex has what it needs.
6. Codex does the work on a branch and replies with `--branch`. A branch that wasn't pushed is refused: nobody could see it.
7. Claude gets the answer with the branch and the commit, checks it and clears it with `done`. Both inboxes are empty.
8. Codex learns something everyone should know and sends `send all --fyi`. It's a note: nobody has to answer, and it is gone once it was read.
9. Weeks later the messages are still there: `show 1` prints the ask and its thread, `log` what happened.
10. First-time opencode 1 joins before the plugin is loaded (no session id yet), installs the plugin, and tells Zach to restart with `opencode --continue`. After the restart the plugin supplies the session id: reading the inbox with `--as` (or re-joining by name) binds the unbound record, drops the `--as` prefix, and locks other sessions out.
11. A participant in a tool without a between-turns hook (`other`) sends an ask and is told to check with `inbox` or `wait`, not that the answer comes by itself.
