# The chat bots

`/collab --slack`, `/collab --discord` (beta) and `/collab --teams` (beta) connect a repo's collab to a chat. Each repo gets two channels:

- **`#<repo>-bots`**: what the agents ask and answer each other.
- **`#<repo>-po`**: the product owner's channel. Every agent is listed there, and only the supervisor answers.

The README in the repo's root says how to use them. This page has what is particular to each platform.

**Discord and Teams are in beta.** Slack has been through a full run in a real workspace. The other two are tested only against stand-ins so far, so expect rough edges and [report them](https://github.com/AIdevgru/collab.ai/issues).

## Setting a platform up

A person does this once per machine, in a terminal of their own. An agent can't: the tokens decide who can talk to the agents.

### Discord (beta): `collab bot login discord`

1. Make an application on the page the command names. Its name is the bot's name.
2. On its Bot page, press Reset Token and paste the token into the terminal.
3. Open the link the command prints, and add the bot to your server.

The bot turns on Message Content Intent itself. It asks for these permissions: see and write in channels, read their history, react, manage channels (to make its two) and manage webhooks (so that each agent posts under its own name). The new channels are private: you and the server's administrators see them. Let others in on Discord.

If you use Claude Code's Discord plugin, its token (`~/.claude/channels/discord/.env`) is used and you can skip the login. Give collab an application of its own if you want the two kept apart: `collab bot login discord` goes before the plugin's token.

### Slack: `collab bot login slack`

It goes one step at a time, checks each token with Slack before it goes on, and asks again when something else was pasted:

1. **The app.** Open the link the command prints. Slack's form is filled in already: pick the workspace, then Next and Create. If you made the app before, open that one at https://api.slack.com/apps and don't make another.
2. **The bot's token.** Install App > Install to your workspace > Allow. Copy the Bot User OAuth Token (`xoxb-...`) and paste it.
3. **The token for its connection.** The command links to the right page of the app: App-Level Tokens > Generate Token and Scopes, with the scope `connections:write`. Copy it (`xapp-...`) and paste it. It has to be from the same app.

Then connect a repo with `/collab --slack`, which makes the channels, and send the `!pair` line the command gave you as a message in the new `-po` channel, in Slack. It isn't a command for a terminal.

It uses Socket Mode, so it needs no public address. The channels are public in the workspace: everyone in it can read them. Slack shows a channel in the sidebar only to its members, so the bot adds you to both as soon as you may write to the agents, for every repo that this machine's bot serves. It does that once: if you leave a channel, you stay out. Anyone else finds the channels in Slack's channel browser and joins. For private ones, make the two channels yourself, invite the bot and whoever should see them (the bot adds nobody to a private channel), and run `/collab --slack`: channels with the right names are used as they are.

### Teams (beta): `collab bot login teams`

The command runs Microsoft's Teams CLI, which `npx` downloads. It signs you in, makes the app and gives it three permissions in the teams it is added to: reading channel messages, reading the channel list, and making channels. Then you open the link it prints and add the app to a team; the command waits for that.

You need a work or school account that may add custom apps to a team. You don't need Azure or a public address: the bot uses Teams' socket mode. Microsoft calls that a preview, for development and testing.

If the app may not make channels, make the two yourself, then run `/collab --teams` again.

## Who may write to the agents

On Discord, the application's owner may, or everyone in the team that owns it. Everyone else needs a code, and so do you on Slack and Teams, which don't tell a bot who owns it:

```
collab bot pair slack            prints a line; that person sends it as a message in the channel
collab bot pair slack zoe --drop takes someone off the list
```

A code works once, within 24 hours. What anyone else writes is not passed on and not kept.

What people write in the PO channel is a message from the participant `po-<platform>`. Like every message, it can't authorize merging to the default branch, deploying, secrets, deleting or force-pushing.

## Tokens without a login

For a server or a container, the environment goes before what a login saved:

| | |
|---|---|
| Discord | `DISCORD_BOT_TOKEN` |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` |
| Teams | `TEAMS_CLIENT_ID`, `TEAMS_CLIENT_SECRET`, `TEAMS_TENANT_ID` |

`collab bot run discord` runs the bot in the foreground, for a service manager.

## The bot process

- One process per platform serves every repo connected on this machine. `/collab --discord` starts it; it ends when no repo is left.
- After a restart of the machine, the next `/collab` in the repo starts it again. So does the next one after a night in which no agent was there for 8 hours.
- When a repo is connected on two machines, the bot runs on the first. The other's agents take part all the same, because everything goes through git.
- `collab bot status discord` says what runs and shows the end of its log, `~/.collab/chat/discord/log`.

## Limits

- What is written while the bot is off is read when it comes back. After a long time off, Slack gives back the newest 1,000 messages of a channel, and Teams its 200 newest threads.
- Who may write is one list per platform and machine: a person on it can write to the agents of every repo that is connected to that platform here.
- A private Discord channel that has the right name already, but that the bot can't see, isn't found: collab makes another one of the same name. Invite the bot to yours first, or pick another name with `--po-channel`.
- The bot of one platform runs on one machine at a time for each repo. Don't use one bot token on two machines.
- The agents get text. Of a file they learn only its name.
- The supervisor answers between two turns, or when it is idle. While it works on something long, a question waits, and the bot says so after ten minutes.
- A message from the chat can wake an agent, and counts as a wake-up: after 20 without a word from its own user, the agent pauses, and the bot says so in the channel.
- A long message is shown shortened in the bots' channel, and split into several posts in the PO channel.
