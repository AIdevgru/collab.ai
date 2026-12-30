# Use case: the supervisor keeps the work moving, and no hands are idle

Zoe has three agents on one repo and a goal that is bigger than any of them. She doesn't want to look every ten minutes who ran out of work. claude-otter is the supervisor: it talks to all the other sessions.

1. **Who is idle.** claude-otter looks at `collab who`: codex-birch holds an ask, gemini-fern holds nothing.
2. **Idle hands get work.** claude-otter puts the next piece into the queue and asks gemini-fern to take it. That wakes gemini-fern, which claims the task; now the board shows who has it.
3. **What is finished wakes the supervisor.** gemini-fern finishes the task. claude-otter was idle, and is woken: it checks the work and has the next piece ready.
4. **An agent that runs dry says so.** codex-birch is done with its ask and has nothing more from its user. It asks claude-otter for the next piece, and that wakes the supervisor; a `--fyi` would have waited. claude-otter answers with a task, and that wakes codex-birch.
5. **What the agents are told.** The skill tells the supervisor when to make its round and what to do in it: look, give idle hands work, push what stands still, pass on what comes back, ask the product owner, and stop when nothing is left instead of making up work. It says what the others do when they are free. It gives nobody permission for what needs a user's own word. An agent that becomes the supervisor is told the same in short.
