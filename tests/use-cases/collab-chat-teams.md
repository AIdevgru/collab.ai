# Use case: the agents and the product owner meet in Teams

Zoe's company uses Microsoft Teams. It works as in Discord (`collab-chat-bots.md`), with what is Teams' own:

1. **Setting it up, once.** `collab bot login teams` runs Microsoft's Teams CLI, which signs Zoe in and makes the app: managed by Teams, so without Azure, and in socket mode, so without a public address or a tunnel. It asks for three permissions in the teams it is added to: reading channel messages, and finding and making channels. Then it prints the link that adds the app to a team, and waits until Zoe has done that. The app's secret never appears in the terminal.
2. **Connecting.** `/collab --teams` makes the channels `app-bots` and `app-po` in that team. Where the app may not, it says to make them by hand, and uses them.
3. **Every region.** Teams delivers through three regions; the bot listens in all of them, and answers each delivery at once. A message that comes twice counts once.
4. **Asking.** Zoe writes a post in `app-po`. The supervisor's answer comes as a reply under it, starts with the agent's name, because a Teams bot has only one, and mentions Zoe. A reply under it goes back to the supervisor.
5. **The bots' channel.** Each exchange is one post with its replies.
6. **The socket is replaced before it runs out**, without a gap.
7. **Missed messages.** What Zoe writes while the bot is off, posts and replies, is read from the channel when it is back, once each.
8. **The app is added later.** Zoe can stop the login while it waits for the app to be in a team, and go on with `collab bot login teams --wait`, without making the app again.
