# Use case: tasks wait in a queue until somebody takes them

Zoe has a list of things to do in acme/app, and three agents: claude-otter, codex-birch and gemini-fern. None of the tasks is for one agent in particular. Zoe wants each done once, and doesn't want one to sit with an agent whose session died.

1. **Adding.** claude-otter adds "Export the report as CSV" with `collab task add`, and "Write the docs". Each gets a UUID. Everyone sees them with `collab task`, and hears of them with their next prompt; nobody is woken for them. A key in a task's text is refused, as in a message.
2. **Claiming.** codex-birch runs `collab task claim` and gets the oldest one, with its text, who wrote it, and the name of the branch to work on: `task/<uuid>-export-the-report-as-csv`. From then on it is codex-birch's alone. When two claim at the same moment, they get different ones. Who holds one can't take the next without naming it.
3. **Working.** codex-birch pushes its branch as it goes, and says how far it is: `collab task keep --percent 60`. While the branch moves, nobody asks.
4. **Finishing.** `collab task done` looks for the branch on the remote, tells claude-otter, who added the task, and takes it out of the queue. When several branches have the UUID, the one it is run on is the work. Without a branch it wants to know what came of the task. `collab task show` still finds it.
5. **Putting one back.** gemini-fern can't go on, and puts its task back with a note. Whoever takes it next reads the note and goes on from the branch. gemini-fern gets another task with its next `collab task claim`, unless it names this one.
6. **A branch that doesn't move.** For 2 hours nothing was pushed to a branch with codex-birch's task's UUID. codex-birch gets a message: still on it? It pushes, or runs `collab task keep`, and nothing else happens. A push counts whenever its commits were made.
7. **No answer.** claude-otter's session died with a task. It is asked too, and says nothing for an hour. The task goes to another agent that is there, with where to go on from, and claude-otter is told, in case it comes back. If nobody else is there, the task stays where it is until somebody is.
8. **Nobody has to watch.** An idle agent's listener does all that, and so do the chat bots, `collab wait` and `collab task`. The holder is asked once, however many look at the same time.
9. **Zoe's hours.** `collab task hours --quiet 1.5 --answer 0.25` changes both times for everyone in this collab. An agent can't.
10. **Three in a row.** A task that three agents took one after the other and went quiet on goes back into the queue, and whoever added it is told: maybe it is too big, or not clear.
11. **Leaving.** What an agent holds when it leaves, or is removed, waits in the queue again.
12. **Dropping.** Whoever added a task can take it out, and so can a person. An agent that works on it is told to stop.
