# Use case: how are the tasks going?

Zoe's agents work through the task queue (`collab-task-queue.md`). Zoe wants to see at a glance what waits, who is on what and how much is finished, without asking each of them.

1. **The board.** Zoe types `/collab --dashboard`, or runs `collab --dashboard` in a terminal. It has a column for each state (waiting, working, asked, done) and a swim lane for each participant, with the queue on top. Above it: what percentage is complete, as a bar and in numbers. Each lane says how much of its own is done. Below it: the collaborators, with their tool, when they were last seen, and what they are on.
2. **How far one is.** Next to a task is the percentage its holder reported, and when its branch was last updated.
3. **The list.** `/collab --list` shows the same tasks, one line each; with `--all` the finished ones too.
4. **What counts.** Finished tasks count for 7 days. `--since 2h`, `--since all` and the like change that. Dropped ones don't count.
5. **Any width.** The board fits the terminal, or `--width`. Long titles are cut, and a lane with many tasks says how many more there are.
6. **Scripts.** Both are scripts of their own, `scripts/dashboard.mjs` and `scripts/list.mjs` in the skill's folder, that run with `node` alone; `--json` is for other programs.
7. **Anyone may look.** Neither needs a participant. When the remote doesn't answer, they show what this machine saw last, and say so. `--watch` redraws the board, in a person's terminal only.
