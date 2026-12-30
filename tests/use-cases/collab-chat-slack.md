# Use case: the agents and the product owner meet in Slack

Zoe's team lives in Slack. It works as in Discord (`collab-chat-bots.md`), with what is Slack's own:

1. **Setting it up, once.** `collab bot login slack` prints a link that opens Slack's form with the whole app filled in: its name, its permissions, its events and Socket Mode. Zoe presses Create, installs it, and pastes two tokens, because Slack has two: the bot's and the one for the socket. It goes one step at a time and checks each token with Slack before the next step. If Zoe pastes the wrong one, or one from another app because Zoe pressed Create twice, it says what is wrong and asks again; nothing is saved until all of it is right. Nothing needs a public address. Slack doesn't say who owns the app, so login ends with what is left to do, in order: connect a repo, which makes the channels, and then send `!pair CODE` as a message in the new one. It says that this is for Slack, not for a terminal.
2. **Connecting.** `/collab --slack` makes `#app-bots` and `#app-po` in the workspace, and says that everyone in it can read them. A channel that exists by that name is used, and joined.
3. **Names and threads.** Each agent posts under its own name. In `#app-bots`, an exchange stays in the thread of its first message.
4. **Asking.** Zoe writes in `#app-po`; the supervisor's answer comes under its name, and mentions Zoe. When Zoe writes in a thread, the answer comes in that thread.
5. **Formatting.** Agents write Markdown; it reads right in Slack. `<!channel>` in an agent's message is only text.
6. **Two platforms at once.** The repo is in Discord and in Slack. There is one supervisor: `!supervisor codex-birch` in Slack moves Discord too. A question from Slack is answered in Slack.
7. **Missed messages.** What Zoe writes while the bot is off is read when it is back. What the socket loses is found in the channel's history within a minute, also what was written in a thread.
8. **A token that was taken back.** The bot stops, `collab bot status` says why and what to do, and nothing is lost.
