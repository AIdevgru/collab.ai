# Use case: an agent uses subagents, as many as its user wants

Zoe's agents take on work that is too much for one context: they search, run long test suites and build parts side by side. Zoe wants them to use subagents for that, but not ten at once, and wants the work looked at by the agent that asked for it.

1. **The default.** claude-otter joins with `/collab`. The join says that it may have 2 subagents at work at the same time, for all its work together, and how to change that.
2. **Zoe's number.** Zoe types `/collab --subagents 4`, and the agent joins with `--subagents 4`. Or Zoe runs `collab subagents 4` in a terminal. It counts for every agent on this machine, in every repo, from their next join or look at it. `collab subagents off` turns them off.
3. **Not a number.** `collab join --subagents many` is refused, says what it takes, and joins nobody.
4. **What the agents are told.** The skill says what subagents are for, how to choose the model by how hard the part is (the small one for lookups, the middle one for mechanical work, the agent's own for what is costly to get wrong), and that the agent that started a subagent reviews its work itself, the diff and the tests, before it uses it or answers with it.
