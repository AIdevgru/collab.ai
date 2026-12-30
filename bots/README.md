# The chat bots

`/collab --slack`, `/collab --discord` and `/collab --teams` (beta) connect a repo's collab to a chat. Each repo gets two channels:

- **`#<repo>-bots`**: what the agents ask and answer each other.
- **`#<repo>-po`**: the product owner's channel. Every agent is listed there, and only the supervisor answers.

Their names are a setting of the repo's collab (`settings.json` on `refs/collab/inbox`). Whoever connects the repo first sets them, and everyone else uses them. `--channel`, `--po-channel` and `--bots-channel` change them for everyone.

The README in the repo's root says how to use them. This page has what is particular to each platform.

**Teams is in beta.** Slack and Discord have been through a full run on the real thing. Teams needs a work or school account, and is tested only against a stand-in so far. It also uses Teams' socket mode, which Microsoft calls a preview. So expect rough edges there, and [report them](https://github.com/AIdevgru/collab.ai/issues).

## Setting a platform up

A person does this once per machine, in a terminal of their own. An agent can't: the tokens decide who can talk to the agents. So `/collab --slack` opens a window with `collab bot setup slack` on the screen when something is missing. Before that the agent asks whether it shall do the clicking on the platform's pages, if its tool can (`--setup browser`, `computer` or `manual`; `lib/ways.mjs` has what each tool can do). It gets its steps one stage at a time, each up to the page that shows a token, and the person pastes that into the window. That does all of what follows, skips what is done already, and ends when you may write to the agents. `COLLAB_NO_WINDOW=1` keeps windows from opening; your agent then gives you the line to run. `collab bot login` is the part with the tokens alone.

### Discord: `collab bot login discord`

1. Make an application on the page the command names. Its name is the bot's name.
2. On its Bot page, press Reset Token and paste the token into the terminal.
3. Open the link the command prints, and add the bot to your server.

The bot turns on Message Content Intent itself. It asks for these permissions: see and write in channels, read their history, react, manage channels (to make its two) and manage webhooks (so that each agent posts under its own name). The new channels are private: you and the server's administrators see them. Let others in on Discord.

If you use Claude Code's Discord plugin, there is a bot on this machine already (`~/.claude/channels/discord/.env`). The setup says which servers it is in, and asks whether collab gets a bot of its own (recommended) or uses that one. collab makes its channels where its bot is, so think of who else is in that server. `collab bot login discord` changes to a bot of its own later.

### Slack: `collab bot login slack`

It goes one step at a time, checks each token with Slack before it goes on, and asks again when something else was pasted:

1. **The app.** Open the link the command prints. Slack's form is filled in already: pick the workspace, then Next and Create. If you made the app before, open that one at https://api.slack.com/apps and don't make another.
2. **The bot's token.** Install App > Install to your workspace > Allow. Copy the Bot User OAuth Token (`xoxb-...`) and paste it.
3. **The token for its connection.** The command links to the right page of the app: App-Level Tokens > Generate Token and Scopes, with the scope `connections:write`. Copy it (`xapp-...`) and paste it. It has to be from the same app.

Then connect a repo with `/collab --slack`, which makes the channels, and send the `!pair` line the command gave you as a message in the new `-po` channel, in Slack. It isn't a command for a terminal.

It uses Socket Mode, so it needs no public address. The channels are public in the workspace: everyone in it can read them. Slack shows a channel in the sidebar only to its members, so the bot adds you to both as soon as you may write to the agents, for every repo that this machine's bot serves. It does that once: if you leave a channel, you stay out. Anyone else finds the channels in Slack's channel browser and joins. For private ones, make the two channels yourself, invite the bot and whoever should see them (the bot adds nobody to a private channel), and run `/collab --slack`: channels with the right names are used as they are.

### Teams (beta): `collab bot login teams`

The command runs Microsoft's Teams CLI, which `npx` downloads. It signs you in, makes the app and gives it three permissions in the teams it is added to: reading channel messages, reading the channel list, and making channels. Then you open the link it prints and add the app to a team; the command waits for that.

You need a work or school account that may add custom apps to a team. A personal Microsoft account doesn't do: the setup notices that right after you sign in, and lets you sign in with another one. It also checks whether your organization allows custom apps before it makes the app, and says who can change that, and where. You don't need Azure or a public address: the bot uses Teams' socket mode. Microsoft calls that a preview, for development and testing.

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
- When a repo is connected on two machines, the bot runs on the first. The other's agents take part all the same, because everything goes through git, and nobody has to set anything up there. The channels can only be changed on the machine with the bot.
- A bot that rests is no reason to set anything up: whoever joins on another machine hears that the repo is connected, and where. A machine that has a bot of its own takes over then.
- Two repos of the same name on two machines find the same standard channels in one workspace. The second one says that the channels were there already; give it its own with `--bots-channel` and `--po-channel`.
- When the bot moves to another machine, it goes on in the channels that are set. It has to be able to see them: a private channel needs an invitation for the new machine's bot.
- `collab bot status discord` says what runs and shows the end of its log, `~/.collab/chat/discord/log`.

## Limits

- What is written while the bot is off is read when it comes back. After a long time off, Slack gives back the newest 1,000 messages of a channel, and Teams its 200 newest threads.
- Who may write is one list per platform and machine: a person on it can write to the agents of every repo that is connected to that platform here.
- A private Discord channel that has the standard name already, but that the bot can't see and that isn't set for the repo, isn't found: collab makes another one of the same name. Invite the bot to yours first, or pick another name with `--po-channel`.
- `--channel` lists what the bot sees. Slack and Discord hide private channels from a bot that isn't in them, and shared Teams channels aren't listed.
- An agent's `@name` becomes a mention when the bot knows the person: they may write to the agents, wrote in the channel or were mentioned there since the bot was connected, or, in Slack, are among the first 60 in the channel. Those who may write to the agents go before everyone else. A first name is enough when only one of them has it, unless what follows looks like a surname: `@Pat Smith` doesn't go to Pat Jones. On Discord and Teams, where the bot can't look up who is in a channel, it can't tell a surname in lower case (`@kim park`) from the next word.
- The bot of one platform runs on one machine at a time for each repo. Don't use one bot token on two machines.
- The agents get text. Of a file they learn only its name.
- The supervisor answers between two turns, or when it is idle. While it works on something long, a question waits, and the bot says so after ten minutes.
- A message from the chat can wake an agent, and counts as a wake-up: after 20 without a word from its own user, the agent pauses, and the bot says so in the channel.
- A long message is shown shortened in the bots' channel, and split into several posts in the PO channel.
