# Use case: who does the clicking when a chat bot is set up

Zoe wants the agents of acme/app in Slack, and later in Discord. Neither is set up on Zoe's machine yet. Making a bot means clicking through a few pages of Slack or Discord. Zoe's agent may do that, if its tool can and Zoe wants it to. The tokens stay Zoe's own business in any case.

1. **Zoe is asked first.** `/collab --slack` in Claude Code: claude-otter asks, in a dialog, how Zoe wants to do it: with **Claude in Chrome**, or **manually**. No window has opened yet. Only what the tool really has is offered. Claude's computer use may look at a browser but not click in it, so it isn't among the choices. When Claude in Chrome isn't turned on, claude-otter says how Zoe gets it.
2. **Every tool has its own choices.** Codex's desktop app can work in the user's browser, with an extension, or with Computer Use; its command line can do neither, and the question says so. Gemini CLI and Antigravity can work in the user's Chrome, when that is allowed. opencode has nothing of the kind, so there nobody is asked: the window opens at once. A way that the tool doesn't have is refused.
3. **Claude in Chrome.** Collab's window opens, and claude-otter gets the steps for the pages: make the app from the prepared link, and go to where the token is. It stops before a token is on the page. Zoe copies it and pastes it into the window. claude-otter waits meanwhile, and gets the next steps as soon as the window goes on. No token is ever in what claude-otter reads.
4. **What stays with Zoe:** signing in, passwords, codes, captchas, the platform's terms, and saying yes to permissions. When a page isn't as expected, claude-otter stops, and Zoe goes on alone: the window has the same steps.
5. **On Discord** the last step is adding the bot to a server: claude-otter opens the link and asks Zoe which server.
6. **Manually** is what `collab-chat-setup.md` tells. Where no window can open (over SSH), nobody is asked either: Zoe gets the one line to run.
7. **Set up once, asked once.** The next repo, or the next agent, connects without any question.
