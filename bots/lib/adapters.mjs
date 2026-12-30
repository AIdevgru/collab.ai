// The three chat platforms, behind one shape. Each adapter is a class:
//
//   verify()                 checks the tokens: { account, people: [{ id, name }], note }. people are
//                            known to own the bot, so they may write to the agents at once
//   servers()                where the bot was added: [{ id, name }]
//   addLink()                the link a person opens to add it somewhere
//   openChannels(server, { bots, po }, { topics, people })
//                            finds or makes the two channels: { bots: { id, name, made }, po: ... }
//   channelLink(server, id)  a link to a channel, or null
//   invite(channel, user)    brings a person into a channel, by their id: null, or why the platform
//                            won't. Only on a platform that doesn't show people a channel they may
//                            read until they are in it
//   start({ onMessage, onUp, signal })
//                            stays connected until the signal; rejects when it can't be (fatal)
//   post(channel, { text, as, ping, thread, sent, onPart, since })
//                            posts Markdown, as an agent (as: its name) or as the bot itself, and
//                            returns { id, thread }. A long text becomes several posts: onPart(id)
//                            tells each, and sent has the ids of the ones that are there already
//                            from an earlier try. since: when that was, if nobody knows whether its
//                            last post is there: the adapter looks first
//   edit(channel, id, text)  changes a post the bot itself made; false when it can't be changed (any
//                            more)
//   react(channel, id, what) marks a person's message: "sent" or "seen"
//   history(channel, after, { threads })
//                            the messages since a cursor, oldest first. threads: the ones to look into,
//                            where the platform keeps them apart
//   historyOnConnect         read the history only after connecting, not every minute
//   cursor(at)               the cursor for a time (now)
//   threaded                 may messages be grouped in threads?
//
// A message is { id, channel, user: { id, name }, bot, text, replyTo, thread, files, at }.

import { Discord } from "./discord.mjs";
import { Slack } from "./slack.mjs";
import { Teams } from "./teams.mjs";

export const ADAPTERS = { discord: Discord, slack: Slack, teams: Teams };

export const adapter = (platform, creds, deps = {}) => new ADAPTERS[platform](creds, deps);
