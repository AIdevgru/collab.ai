// What the command line does with the chat bots: collab join --discord|--slack|--teams (connect),
// a join in a repo that is connected already (revive), and collab bot ... (bot).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { CHATS, CollabError, EXIT, VERSION, bestEffort, betaNote, command, fail, inbox, isCollabError, iso, machine, store } from "./core.mjs";
import { adapter } from "./adapters.mjs";
import { choose, label as channelLabel, named, near, shown, sorted } from "./channels.mjs";
import * as files from "./files.mjs";
import { runHost, startHost } from "./host.mjs";
import { askLine, askSecret, howToPair, awaitTeam, login, runCli } from "./login.mjs";
import { sleep, within } from "./net.mjs";
import { botName, channelNames, elect, slug } from "./rules.mjs";
import { canOpen, envTokens, letIn, openGuide, prepare, setup, setupLine } from "./setup.mjs";
import { askWay, stepsFor, waysOf } from "./ways.mjs";

const READY_MS = 25_000; // how long a join waits for the bot to be there
const PERSON_MS = 75_000; // and for its user to set things up: an agent's tool ends a command after two minutes or so
const STALE_MS = 2.5 * 3_600_000; // a bot's card is refreshed every hour: this old, its machine is off
const HOW = { discord: "about two minutes: make an application on discord.com and paste its bot token", slack: "about three minutes: open a prepared link and paste two tokens", teams: "about three minutes: sign in to Microsoft and add the app to a team" };

const loginLine = (p) => `${command()} bot login ${p}`;
const names = (cfg) => ({ bots: `#${cfg.channels.bots.name}`, po: `#${cfg.channels.po.name}` });

// Makes the platform's one process run, with this version of collab. An older one is ended first.
async function ensureHost(p, io) {
  const h = files.hostAlive(p);
  if (h?.version === VERSION) return;
  if (h) {
    files.dropHost(p);
    // It finishes what it is doing: two at once would both post the same.
    for (const end = Date.now() + (io.hostGoneMs ?? 45_000); machine.alive(h.pid) && Date.now() < end;) await sleep(100);
  }
  if (!(io.startHost ?? startHost)(p, { env: io.env })) fail(EXIT.ENV, `could not start the ${CHATS[p]} bot. Run it in a terminal of your own to see why: ${command()} bot run ${p}`);
}

// Waits until the bot has its room open: the room's state, or null when it takes too long.
async function waitReady(p, cfg, io) {
  const end = Date.now() + (io.readyMs ?? READY_MS);
  for (;;) {
    const s = files.loadState(p, cfg.key);
    if (s?.rev === cfg.rev && (s.ready || s.error || s.ended)) return s;
    if (Date.now() >= end) return null;
    await sleep(200);
  }
}

const LIMIT_MS = 15_000; // how long a plain join waits for the platform

const readState = (ctx) => inbox.state(store.read(ctx).files);
const away = (card) => Boolean(card.pausedAt) || Date.parse(iso()) - Date.parse(card.seenAt) > STALE_MS;

const placeOf = (cfg) => ({ server: cfg.server.id, ...cfg.channels });

// Before 0.10.0 only this machine knew the channels. Sets them for the repo, unless somebody did.
function share(ctx, cfg) {
  store.write(ctx, (all) => {
    const change = { changes: new Map(), message: `the ${CHATS[cfg.platform]} channels of this repo are set\n`, by: cfg.name, result: null };
    return inbox.state(all).chats[cfg.platform] ? change : inbox.placeChat(all, change, cfg.platform, placeOf(cfg));
  });
  files.saveRoom(cfg.platform, { ...cfg, shared: true });
}

// The bot's own card in the collab, joined or renewed, with the supervisor there is. Its channels are
// the ones of this repo from now on, on every machine.
function joinBot(ctx, cfg, { take }) {
  return store.write(ctx, (all) => {
    const boss = inbox.supervisorOf(inbox.state(all));
    const joined = inbox.join(all, { name: cfg.name, tool: "human", by: `${names(cfg).po} on ${CHATS[cfg.platform]}`, epoch: cfg.epoch, now: iso(), take, holding: cfg.epoch, extra: { bot: cfg.platform, ...(boss ? { supervisor: boss } : {}) } });
    return inbox.placeChat(all, joined, cfg.platform, placeOf(cfg));
  });
}

// Names the supervisor: the agent that asks for it; else the one there is; else the agent that
// connects the chat, or one that is there. Returns its name, or null.
function pickBoss(ctx, cfg, rec, { asked, agent }) {
  return store.write(ctx, (all) => {
    const st = inbox.state(all);
    const now = inbox.supervisorOf(st);
    const boss = asked ? rec.name : now ?? (agent ? rec.name : elect(inbox.workers(st), iso()));
    if (!boss || boss === now) return { changes: new Map(), message: "", by: cfg.name, result: { supervisor: boss } };
    return inbox.supervise(all, { by: cfg.name, epoch: cfg.epoch, now: iso(), supervisor: boss, quiet: rec.name });
  }).supervisor;
}

// The line that connects this repo once more, with what was asked for this time. more: what comes on top.
function joinLine(rec, p, flags, more = "") {
  const q = (v) => (/^[\w.-]+$/.test(v) ? v : `"${v.replace(/["\\$`]/g, "")}"`);
  const same = ["server", "bots-channel"].filter((n) => typeof flags[n] === "string").map((n) => `--${n} ${q(flags[n])}`);
  return [command(), "join", rec.tool === "human" ? "" : `--tool ${rec.tool}`, rec.env ? "" : `--as ${rec.name}`, `--${p}`, ...same, flags.supervisor === true ? "--supervisor" : "", more].filter(Boolean).join(" ");
}

// What only a person can do. In a terminal of theirs it happens right here. For an agent it happens
// in a window on its user's screen, and the agent waits for a while. Before that its user says who does
// the clicking on the platform's pages (--setup), where the agent's tool gives them a choice. True when
// it is done; false when it isn't yet, and then the agent was told what to do and to run this again.
async function person(p, ctx, rec, flags, io, { why = "" } = {}) {
  const label = CHATS[p];
  if (io.interactive) {
    await prepare(p, io);
    return true;
  }
  const closed = () => {
    const failed = files.lastGuide(p)?.failed;
    fail(EXIT.PRECONDITION, `${label} is not set up: ${failed ? `the setup in the window on your user's screen did not work: ${failed}\nThe window shows that too. Help them to put it right, but run no command of ${label}'s or Microsoft's for it yourself: it may print a secret. When they want to try again` : "your user closed the window with the setup before it was done. Ask them whether they want to go on. If so"}, run this again, which opens it again.`);
  };
  if (files.closedGuide(p)) closed();
  const ways = waysOf(rec.tool);
  const way = flags.setup ?? (files.guide(p) || ways.length < 2 || !canOpen(io) ? "manual" : null);
  const again = (w) => joinLine(rec, p, flags, [picked(flags), `--setup ${w}`].filter(Boolean).join(" "));
  if (!way) {
    io.out(askWay(p, rec.tool, { why, how: HOW[p], line: again }));
    return false;
  }
  if (!ways.includes(way)) fail(EXIT.PRECONDITION, `--setup ${inbox.line1(String(way), 40)}: here it is ${ways.join(" or ")}`);
  const never = "Never ask for a token in the conversation, and don't handle one yourself.";
  if (!(await openGuide(p, ctx.key, io))) fail(EXIT.PRECONDITION, `${why || `${label} is not set up on this machine yet.`} Your user does that once, in a terminal of their own (${HOW[p]}):\n  ${setupLine(p)}\nThen run this again. ${never}`);
  const goOn = `run this again right away, as often as it takes: it waits for them, and goes on by itself when they are done:\n  ${way === "manual" && flags.setup === undefined ? joinLine(rec, p, flags, picked(flags)) : again(way)}`;
  for (;;) {
    const g = files.lastGuide(p);
    if (g?.ready) return true;
    const steps = g && files.guide(p) && stepsFor(p, rec.tool, way, g.stage, g);
    const at = `${g?.token} ${g?.stage}`;
    if (steps && files.told(p) !== at) {
      files.setTold(p, at);
      io.out(`${label} is being set up. A window opened on your user's screen, which takes the tokens and says how far it is.\n${steps}\nDone with these, or stopped where they say so? Then ${goOn}\n${never}`);
      return false;
    }
    if (!files.guide(p)) {
      files.closedGuide(p); // everyone who waits hears of it, and whoever comes next needn't
      closed();
    }
    if (Date.now() >= io.personUntil) break;
    await sleep(300);
  }
  io.out(`${label} is being set up: a window opened on your user's screen that takes them through it, step by step (${HOW[p]}). Tell them to look there.${files.lastGuide(p)?.trouble ? ` The last try there failed: ${files.lastGuide(p).trouble}. The window lets them try again; help them if you can.` : ""} Then ${goOn}\n${never}`);
  return false;
}
const picked = (flags) => (flags.channel === true ? "--channel" : typeof flags.channel === "string" ? `--channel "${flags.channel.replace(/["\\$`]/g, "")}"` : typeof flags["po-channel"] === "string" ? `--po-channel ${slug(flags["po-channel"], 80)}` : "");

// The platform, signed in, and the places the bot is in. Null: its user isn't done setting it up.
async function signIn(p, ctx, rec, flags, io) {
  for (let again = false; ; again = true) {
    const creds = files.creds(p, io.env);
    let why = "";
    if (creds) {
      const chat = (io.makeChat ?? adapter)(p, creds, { env: io.env });
      try {
        const who = await chat.verify();
        const all = await chat.servers();
        if (all.length) return { creds, chat, who, all };
        if (again) return { creds, chat, who, all };
        why = p === "teams" ? "The app is not in a team yet." : "The bot is not in a server yet.";
      } catch (e) {
        if (!e.fatal || again) throw e;
        envTokens(creds, e);
        why = `${e.message}.`;
      }
    } else if (again) fail(EXIT.PRECONDITION, `${CHATS[p]} is still not set up`);
    if (!(await person(p, ctx, rec, flags, io, { why }))) return null;
  }
}

// This repo's channels: the ones that are set for its collab, else the standard ones, by the repo's
// name. here: the ones that are set. Two repos may have one name (acme/app, beta/app): the second one's
// say whose they are. others: the rooms this machine's bot has for other repos there.
function wanted(ctx, here, others, repo, flags) {
  const want = channelNames(ctx.repo, ctx.top, { bots: textFlag(flags, "bots-channel"), po: textFlag(flags, "po-channel") });
  const ids = {};
  for (const which of ["bots", "po"]) {
    const asked = flags[`${which}-channel`] !== undefined;
    // The id finds one that was renamed.
    if (here && !asked && !ownerOf(others, here[which])) {
      want[which] = here[which].name;
      ids[which] = here[which].id;
      continue;
    }
    const taken = () => others.find((r) => Object.values(r.channels).some((c) => c.name === want[which]));
    const other = taken();
    if (!other) continue;
    if (!asked) want[which] = `${slug(repo, 70)}-${which}`;
    if (taken()) fail(EXIT.PRECONDITION, `#${want[which]} is ${other.repo ?? other.top}'s channel. Name another one for this repo: --${which}-channel NAME`);
  }
  return { want, ids };
}
const othersIn = (p, ctx, server) => files.rooms(p).filter((r) => r.key !== ctx.key && r.server?.id === server);
const ownerOf = (others, c) => others.find((r) => Object.values(r.channels).some((x) => x.id === c.id));

// Opens these channels, or makes them, and sees to it that they are two, and no other repo's here.
async function openFor(ctx, chat, server, want, ids, { others, people }) {
  const repo = nameOf(ctx);
  const channels = await chat.openChannels(server, want, {
    people, ids,
    topics: { bots: `The coding agents on ${repo} at work: what they ask and answer each other.`, po: `The product owner's channel for ${repo}. Write here: the supervisor agent answers.` },
  });
  for (const which of ["bots", "po"]) {
    const other = ownerOf(others, channels[which]);
    if (other) fail(EXIT.PRECONDITION, `#${channels[which].name} is ${other.repo ?? other.top}'s channel. Name another one for this repo: --${which}-channel NAME`);
  }
  // One that was renamed goes by another name than the one asked for.
  if (channels.bots.id === channels.po.id) fail(EXIT.PRECONDITION, `#${channels.po.name} would be the bots' channel and the PO channel in one. Pick another one of them.`);
  return channels;
}
const nameOf = (ctx) => ctx.repo ?? channelNames(null, ctx.top).bots.replace(/-bots$/, "");

// Is this machine's bot where a repo's channels are? { there, why }: why it can't be told.
async function reaches(p, set, io) {
  try {
    const all = await within(LIMIT_MS, () => (io.makeChat ?? adapter)(p, files.creds(p, io.env), { env: io.env }).servers());
    return { there: all.some((s) => !set || s.id === set.server), why: "" };
  } catch (e) {
    return { there: false, why: inbox.line1(e.message, 200) };
  }
}

// --channel: another channel to talk with the supervisor in. NAME is one that is there. Without a name
// its user picks: a person right here, and an agent gets the list for them. Returns { id, name }, null
// for the one want names, or undefined when the agent has to ask first.
async function pickChannel(chat, server, { p, rec, flags, io, want, here, others, usual }) {
  const label = CHATS[p];
  const asked = flags.channel === true ? null : textFlag(flags, "channel");
  const all = await chat.channels(server);
  const whose = (r) => r.repo ?? r.top;
  const bots = (c) => (here && flags["bots-channel"] === undefined ? c.id === here.bots.id : c.name === want.bots);
  const free = sorted(all.filter((c) => !ownerOf(others, c) && !bots(c) && c.name !== usual), usual.replace(/-po$/, ""));
  let first = `Which ${label} channel do you want to talk with the supervisor agent in?${here ? ` It is #${here.po.name} now.` : ""}`;
  if (asked) {
    const hits = named(all, asked);
    const [hit] = hits;
    if (hits.length === 1) {
      if (ownerOf(others, hit)) fail(EXIT.PRECONDITION, `${channelLabel(hit)} is ${whose(ownerOf(others, hit))}'s channel. Pick another one for this repo.`);
      if (bots(hit)) fail(EXIT.PRECONDITION, `${channelLabel(hit)} is where the agents of this repo write to each other. Pick another one to talk with the supervisor in, or move theirs: --bots-channel NAME`);
      return hit;
    }
    const like = shown(hits.length ? hits : near(free, asked).slice(0, 8)).lines.join(", ");
    const see = { slack: " The bot sees a private channel only when it is in it: /invite it there first.", discord: " The bot sees a private channel only when it was let in, in the channel's settings under Permissions." }[p] ?? "";
    const why = hits.length ? `${hits.length} channels are called that. Take one by its id: --channel ID.` : `The bot sees no channel called #${inbox.line1(asked, 80).replace(/^#/, "")} in ${inbox.line1(server.name ?? "the team", 60)}.${see}`;
    if (!io.interactive) fail(EXIT.PRECONDITION, hits.length ? `${why}\nThey are: ${like}` : `${why}${like ? `\nLike it: ${like}` : ""}\nAll of them: --channel, without a name. A new one by that name: --po-channel ${slug(asked, 80) || "NAME"}`);
    first = why;
  }
  const note = "Everything you write there goes to the supervisor, so a channel where you talk about other things too is a poor choice. What the agents write each other goes to a channel of its own.";
  const standard = `#${usual}, the standard one`;
  if (io.interactive) {
    const c = await choose(free, { usual: standard, io, first: `${first}\n${note}` });
    if (!c) want.po = usual;
    return c;
  }
  const { lines, more } = shown(free);
  io.out([
    `Ask your user which ${label} channel they want to talk with the supervisor agent in${here ? ` (#${here.po.name} now)` : ""}; don't pick for them. Then run the line that goes with the answer. It counts for everyone in this repo's collab.`,
    `- ${standard}:\n    ${joinLine(rec, p, flags, `--po-channel ${usual}`)}`,
    lines.length ? `- Another one that is there:\n    ${joinLine(rec, p, flags, "--channel NAME")}\n  ${lines.join("\n  ")}${more ? `\n  and ${more} more. Any channel the bot sees will do: your user can name it.` : ""}` : "- The bot sees no other channel there.",
    `Tell them this: "${note}"`,
  ].join("\n"));
  return undefined;
}

async function connectOne(ctx, rec, p, flags, io) {
  const label = CHATS[p];
  const st = readState(ctx);
  const workers = inbox.workers(st);
  const old = files.loadRoom(p, ctx.key);
  const card = st.agents.get(botName(p));
  const epoch = files.epochFor(p, ctx.key);
  const agent = workers.some((c) => c.name === rec.name);
  if (flags.supervisor !== undefined && !agent) fail(EXIT.PRECONDITION, "--supervisor makes the agent that joins the supervisor, and you joined as a person. In the PO channel: !supervisor NAME");

  // Connected from another machine: nothing to do here but, maybe, to become the supervisor. When that
  // bot rests (nobody was there for a while) and this machine has one that can do it, this one takes over.
  if (card && !card.bot) fail(EXIT.PRECONDITION, `a participant is called ${card.name}, which is the ${label} bot's name. It has to leave first: ${command()} remove ${card.name}`);
  const rests = card && away(card);
  const mine = rests && Boolean(files.creds(p, io.env));
  const spare = card && card.epoch !== epoch && mine && flags.server === undefined ? await reaches(p, st.chats[p], io) : { there: mine };
  if (card && card.epoch !== epoch && !spare.there) {
    const move = ["channel", "po-channel", "bots-channel", "server"].find((f) => flags[f] !== undefined);
    if (move) fail(EXIT.PRECONDITION, `${label} is connected by a bot on another machine (${card.by}), so --${move} works only there: ask somebody who works on that machine to run it.`);
    if (flags.supervisor === true) store.write(ctx, (all) => inbox.supervise(all, { by: rec.name, epoch: rec.epoch, now: iso(), supervisor: rec.name }));
    const boss = flags.supervisor === true ? rec.name : inbox.supervisorOf(st);
    const at = st.chats[p];
    if (at) return io.out([
      `${label}: connected already, by a bot on another machine${rests ? `. ${card.pausedAt ? "It rests now" : "It is quiet now, so that machine may be off"}, and is back with the next join there` : ""}. Nothing to set up here, and nothing to ask your user: what you and the other agents write each other shows in #${at.bots.name}, and the product owner's channel is #${at.po.name}. ${boss === rec.name ? "You are the supervisor: only you answer there." : boss ? `${boss} is the supervisor: only it answers there.` : ""}`,
      `Only if your user wants to write there too: somebody at that machine lets them in with collab bot pair ${p}. ${spare.why ? `This machine has a bot too, which could take over, but it doesn't work now: ${spare.why}` : mine ? `This machine has a bot too, but not where those channels are. Only if your user wants to move everyone to it, add: --server "NAME"` : rests ? `And if that machine is gone for good, or only if they want the bot on this machine from now on: they run ${setupLine(p)} in a terminal of their own, and you run this again.` : `And if that machine is gone for good, your user runs ${command()} remove ${card.name}, and you run this again.`}`,
    ].join("\n"));
    return io.out(`${label}: connected already, by a bot on another machine (${card.by}). ${boss === rec.name ? "You are the supervisor: only you answer the product owner there." : boss ? `${boss} is the supervisor.` : ""} If that machine is gone, your user runs ${command()} remove ${card.name}, and you run this again.`);
  }

  const ready = await signIn(p, ctx, rec, flags, io);
  if (!ready) return "waits";
  const { creds, chat, who } = ready;
  if (who.people.length) files.allow(p, who.people);
  // What is set for this repo counts, on every machine. Before 0.10.0 only this machine knew it.
  const set = st.chats[p] ?? (old && { server: old.server.id, ...old.channels });
  const server = await pickServer(chat, p, set, flags, label, ready.all);
  const repo = nameOf(ctx);
  const others = othersIn(p, ctx, server.id);
  const here = set?.server === server.id ? set : null;
  const { want, ids } = wanted(ctx, here, others, repo, flags);
  if (flags.channel !== undefined) {
    const pick = await pickChannel(chat, server, { p, rec, flags, io, want, here, others, usual: wanted(ctx, null, others, repo, {}).want.po });
    if (pick === undefined) return "asks";
    want.po = pick?.name ?? want.po;
    ids.po = pick?.id; // without one, the name counts
  }
  if (want.bots.toLowerCase() === want.po.toLowerCase()) fail(EXIT.PRECONDITION, "the bots' channel and the PO channel can't be the same one");
  const channels = await openFor(ctx, chat, server, want, ids, { others, people: who.people });
  // A channel of the user's own, where people talk about other things too.
  const own = here?.po.id === channels.po.id ? Boolean(here.po.picked) : !channels.po.made && channels.po.name !== channelNames(ctx.repo, ctx.top).po;

  const cfg = {
    rev: randomBytes(6).toString("hex"), platform: p, key: ctx.key, name: botName(p), tokens: creds.from, epoch, clone: ctx.common, top: ctx.top, repo: ctx.repo,
    public: rec.public ?? null, server, shared: true, channels: { bots: { id: channels.bots.id, name: channels.bots.name }, po: { id: channels.po.id, name: channels.po.name, ...(own ? { picked: true } : {}) } },
  };
  joinBot(ctx, cfg, { take: Boolean(card) });
  const boss = pickBoss(ctx, cfg, rec, { asked: flags.supervisor === true, agent });
  // Another place than before: what the bot remembered was about the old channels.
  if (old && (old.channels.po.id !== cfg.channels.po.id || old.channels.bots.id !== cfg.channels.bots.id)) files.dropState(p, ctx.key);
  // From here on the room says whose tokens it has, so the choice that nobody was asked for before 0.11.0
  // has to be written down first (files.creds).
  if (creds.plugins && !files.usesPlugin()) files.usePlugin(io.env);
  files.saveRoom(p, cfg);
  await ensureHost(p, io);
  const s = await waitReady(p, cfg, io);
  const up = files.hostAlive(p);

  const n = names(cfg);
  const made = (w) => (channels[w].made ? " (new)" : "");
  const link = (w) => { const l = chat.channelLink(server, cfg.channels[w].id, cfg.channels[w].name); return l ? `  ${l}` : ""; };
  const [account, place] = [inbox.line1(who.account, 100), inbox.line1(server.name ?? "the team", 100)];
  const out = [
    `${label}: ${s?.ready ? "connected" : "connecting"} as ${account}${account.endsWith(` in ${place}`) ? "" : `, in ${place}`}.${creds.from === "collab bot login" ? "" : ` It uses the token from ${creds.from}.`}`,
    `  ${n.bots}${made("bots")}: what the agents write each other.${link("bots")}`,
    `  ${n.po}${made("po")}: the product owner's channel. ${boss === rec.name ? "You are the supervisor: only you answer there." : boss ? `${boss} is the supervisor: only it answers there.` : "The first agent that joins is the supervisor."}${link("po")}`,
  ];
  if (!set) out.push(`These channels are set for this repo's collab now: everyone who joins it uses them, on any machine. Another one to talk in: /collab --${p} --channel`);
  const there = ["bots", "po"].filter((w) => !channels[w].made && !(w === "po" && own)).map((w) => n[w]);
  if (!set && there.length) out.push(`${there.join(" and ")} ${there.length > 1 ? "were" : "was"} there already. If another repo of the same name uses ${there.length > 1 ? "them" : "it"}, this one needs its own: --bots-channel NAME --po-channel NAME`);
  if (own) out.push(`Everything that people who may write to the agents say in ${n.po} goes to the supervisor. Others there are left alone.`);
  if (here && here.po.id !== cfg.channels.po.id && here.po.name !== cfg.channels.po.name) out.push(`#${here.po.name} isn't read any more. That counts for everyone in this repo's collab.`);
  if (betaNote(p)) out.push(betaNote(p));
  if (who.note) out.push(who.note);
  if (p === "discord" && (channels.bots.made || channels.po.made)) out.push("The new channels are private: only the bot's owner and the server's administrators see them. Let others in on Discord.");
  if (p !== "discord" && (channels.bots.made || channels.po.made)) out.push(`Everyone in ${p === "slack" ? "the workspace" : "the team"} can read these channels.${p === "slack" ? " Slack shows them in the sidebar only to their members: the bot adds whoever may write to the agents." : ""}`);
  const people = peopleOf(p);
  // Nobody may write yet: in their own terminal that comes next, and an agent's user gets a window, once:
  // whoever joins a repo that is connected already leaves them alone.
  const guided = !people.length && (io.interactive || Boolean(files.guide(p)) || (!old && (await openGuide(p, ctx.key, io))));
  if (guided && !io.interactive) out.push(`Nobody may write to the agents there yet. A window on your user's screen shows the one line they send as a message in ${n.po}: tell them to look there.`);
  else if (!guided) out.push(people.length ? `May write to the agents there: ${people.join(", ")}. For someone else, your user runs: ${command()} bot pair ${p}` : `Nobody may write to the agents there yet. ${files.pairWaits(p) ? `Your user got a line that starts with !pair in their terminal, and sends it as a message in ${n.po}, in ${label} itself. If they don't have it any more, this makes a new one, in a terminal of their own: ${command()} bot pair ${p}` : `Your user runs this in a terminal of their own, and sends the line it gives as a message in ${n.po}, in ${label} itself: ${command()} bot pair ${p}`}`);
  // They would look for the channels in vain.
  const notIn = {};
  for (const c of Object.values(cfg.channels)) for (const [id, why] of Object.entries(s?.invited?.[c.id] ?? {})) if (why) (notIn[id] ??= []).push(`#${c.name}: ${inbox.line1(why, 60)}`);
  const outside = Object.entries(notIn).map(([id, why]) => `${inbox.line1(files.allowed(p)[id] ?? id, 40)} (${why.join(", ")})`);
  if (outside.length) out.push(`${label} doesn't let the bot add these people to the channels, so their sidebar doesn't show the channels: ${outside.join("; ")}. Somebody who manages the ${label} workspace adds them.`);
  if (cfg.public) out.push("This repo is public, and what is written in the PO channel goes into its git history: tell your user.");
  if (boss === rec.name) out.push(`What the product owner writes comes to you as an ask from ${cfg.name}. Answer it with collab reply; tell or ask them something with collab send ${cfg.name}. Keep the others at work too: look at collab who, give whoever holds nothing the next piece, and ask what is in the way where nothing moves (the skill's part "The supervisor").`);
  if (s?.error) out.push(`But: ${s.error}`);
  else if (!s && up) out.push(`The bot is not ready yet. Look again in a moment: ${command()} bot status ${p}`);
  io.out(out.join("\n"));
  if (s?.error) fail(EXIT.ENV, `the ${label} bot could not start: ${s.error}`);
  if (!s && !up) fail(EXIT.ENV, `the ${label} bot's process did not start, or ended at once. Run it in a terminal to see why: ${command()} bot run ${p}`);
  if (guided && io.interactive) await letIn(p, cfg, io);
}

// The names of those who may write. People choose them, and agents read them here.
const peopleOf = (p) => Object.values(files.allowed(p)).map((n) => inbox.line1(n, 40));

function textFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  // A name for a new channel is made of these; one that is there may have any.
  const some = name.endsWith("-channel") ? /[a-z0-9]/i : /[\p{L}\p{N}]/u;
  if (typeof flags[name] !== "string" || !some.test(flags[name])) fail(EXIT.PRECONDITION, `--${name} needs a name`);
  return flags[name];
}

// The server to use: the one named, the one this repo's channels are in (set), the only one there is,
// or the one the other repos on this machine use.
async function pickServer(chat, p, set, flags, label, all) {
  const place = { discord: "server", slack: "workspace", teams: "team" }[p];
  if (!all.length) {
    const link = await chat.addLink();
    fail(EXIT.PRECONDITION, p === "teams" ? `the app is not in a team yet. Your user runs, in a terminal of their own: ${loginLine("teams")} --wait` : `the bot is not in a ${place} yet. Your user opens this link and picks one, then you run this again:\n  ${link}`);
  }
  const asked = textFlag(flags, "server");
  if (asked) {
    const hit = all.find((s) => s.id === asked) ?? all.find((s) => s.name?.toLowerCase() === asked.toLowerCase());
    return hit ?? fail(EXIT.PRECONDITION, `the ${label} bot is in no ${place} called ${inbox.line1(asked, 60)}. It is in: ${all.map((s) => inbox.line1(s.name, 60)).join(", ")}`);
  }
  if (set) {
    const names = all.map((s) => inbox.line1(s.name, 60)).join(", ");
    return all.find((s) => s.id === set.server) ?? fail(EXIT.PRECONDITION, `this repo's ${label} channels (#${set.bots.name}, #${set.po.name}) are in another ${place} than this machine's bot, which is in: ${names}. ${p === "slack" ? `Your user sets the bot up again with the tokens of that one: ${loginLine(p)}` : `Your user adds the bot there${p === "discord" ? `: ${await chat.addLink()}` : ""}`}. Or, to move the channels for everyone, add: --server "NAME"`);
  }
  if (all.length === 1) return all[0];
  const used = files.rooms(p).map((r) => all.find((s) => s.id === r.server?.id)).find(Boolean);
  return used ?? fail(EXIT.PRECONDITION, `the bot is in several ${place}s: ${all.map((s) => inbox.line1(s.name, 60)).join(", ")}. Ask your user which one, then add: --server "NAME"`);
}

// collab join --discord --slack --teams: each platform by itself, so that one that isn't set up
// doesn't keep the others from working.
export async function connect(ctx, rec, chats, flags, over) {
  const io = { ask: askSecret, askLine, run: runCli, interactive: !machine.isAgentEnv(over.env) && Boolean(process.stdin.isTTY && process.stdout.isTTY), ...over };
  io.personUntil = Date.now() + (io.personMs ?? PERSON_MS);
  if (flags.channel !== undefined && flags["po-channel"] !== undefined) fail(EXIT.PRECONDITION, "--channel picks a channel that is there, and --po-channel makes one: use one of them");
  const bad = [];
  let waits = null;
  for (const p of chats) {
    // One window at a time.
    if (waits && !files.creds(p, io.env)) {
      io.out(`${CHATS[p]} comes after ${waits}: run this again then.`);
      continue;
    }
    try {
      if ((await connectOne(ctx, rec, p, flags, io)) === "waits") waits = CHATS[p];
    } catch (e) {
      if (!isCollabError(e) && e.name !== "ChatError") throw e;
      bad.push(e);
    }
  }
  if (bad.length) throw new CollabError(bad[0].code > 0 && isCollabError(bad[0]) ? bad[0].code : EXIT.ENV, bad.map((e) => e.message).join("\n"));
}

// The inbox as this machine knows it: the join that asks has just looked.
function glance(ctx) {
  const { tip } = store.poll(ctx, { maxAgeMs: 60_000, timeout: 10_000 });
  const all = tip && store.readLocal(ctx, tip);
  return all ? inbox.state(all) : null;
}
const sameAs = (set, cfg) => !set || (set.server === cfg.server.id && set.po.id === cfg.channels.po.id && set.bots.id === cfg.channels.bots.id);

// A join in a repo with a room on this machine: a bot that stopped (a restart, a quiet night) is
// started again. It never fails the join.
export async function revive(ctx, io) {
  for (const p of Object.keys(CHATS)) {
    const cfg = files.loadRoom(p, ctx.key);
    if (!cfg) continue;
    try {
      const h = files.hostAlive(p);
      const s = files.loadState(p, ctx.key);
      const moved = !existsSync(cfg.clone); // it worked in a clone that is gone: in this one from now on
      const up = h && s?.rev === cfg.rev && !s.ended && !moved;
      if (up && cfg.shared && sameAs(glance(ctx)?.chats[p], cfg)) continue;
      if (s?.ended === "removed") continue; // somebody took the bot out: only --discord brings it back
      const st = readState(ctx);
      const card = st.agents.get(cfg.name);
      if (card && card.epoch !== cfg.epoch) continue; // another machine has it now
      const set = st.chats[p];
      const same = sameAs(set, cfg);
      if (up && same) {
        if (card && !cfg.shared) share(ctx, cfg);
        continue;
      }
      let fresh = {};
      // The channels were changed while this bot was away: it goes to the new ones, and may have to
      // join them first.
      if (!same) {
        const others = othersIn(p, ctx, set.server);
        for (const c of [set.bots, set.po]) if (ownerOf(others, c)) fail(EXIT.PRECONDITION, `the channels set for this repo are ${ownerOf(others, c).repo ?? ownerOf(others, c).top}'s`);
        const moved = await within(io.limitMs ?? LIMIT_MS, async () => {
          const chat = (io.makeChat ?? adapter)(p, files.creds(p, io.env) ?? {}, { env: io.env });
          const server = (await chat.servers()).find((x) => x.id === set.server);
          return server && { server, now: await openFor(ctx, chat, server, { bots: set.bots.name, po: set.po.name }, { bots: set.bots.id, po: set.po.id }, { others, people: (await chat.verify()).people }) };
        });
        if (!moved) {
          io.out(`Note: this repo's ${CHATS[p]} channels (#${set.bots.name}, #${set.po.name}) are where this machine's bot isn't, so it stays off. To connect it: ${command()} join --${p}`);
          continue;
        }
        fresh = moved.now;
        cfg.server = moved.server;
        cfg.channels = { bots: { id: fresh.bots.id, name: fresh.bots.name }, po: { id: fresh.po.id, name: fresh.po.name, ...(set.po.picked && fresh.po.id === set.po.id ? { picked: true } : {}) } };
      }
      cfg.shared = true;
      joinBot(ctx, cfg, { take: false });
      if (!same) files.dropState(p, ctx.key); // what the bot remembered was about the old channels
      files.saveRoom(p, { ...cfg, ...(moved ? { clone: ctx.common, top: ctx.top } : {}), rev: randomBytes(6).toString("hex") });
      await ensureHost(p, io);
      io.out(`${CHATS[p]}: the bot is back in ${names(cfg).bots}${fresh.bots?.made ? " (new)" : ""} and ${names(cfg).po}${fresh.po?.made ? " (new)" : ""}.`);
    } catch (e) {
      io.out(`Note: the ${CHATS[p]} bot did not start again (${inbox.line1(e.message, 200)}). To try again: ${command()} join --${p}`);
    }
  }
}

// ---------------------------------------------------------------------------
// collab bot ...

const USE = `collab bot [status]                 the chat bots on this machine
collab bot setup P                  (people only) everything P needs, step by step; what is done is
                                    skipped
collab bot login P [--wait]         (people only) new tokens for P; --wait: only wait for a Teams team
collab bot pair P [--drop NAME]     (people only) a code that lets one person write to the agents;
                                    --drop takes someone off the list
collab bot stop P [--all]           disconnect this repo from P; --all: every repo
collab bot logout P                 (people only) forget P's tokens and who may write
P is discord, slack or teams.`;

const people = (io, what) => { if (machine.isAgentEnv(io.env)) fail(EXIT.PRECONDITION, `only a person ${what}, in a terminal of their own: it decides who can write to the agents.`); };

export async function bot({ pos, flags }, over) {
  const io = { ask: askSecret, askLine, run: runCli, ...over };
  const [what = "status", p] = pos;
  if (!["status", "setup", "login", "pair", "stop", "logout", "run"].includes(what)) fail(EXIT.PRECONDITION, USE);
  if (what === "status" && p === undefined) return void io.out(Object.keys(CHATS).map((x) => statusOf(x, io)).join("\n"));
  if (!Object.hasOwn(CHATS, p ?? "")) fail(EXIT.PRECONDITION, `which one? collab bot ${what} ${Object.keys(CHATS).join("|")}`);
  if (what === "status") io.out(`${statusOf(p, io)}${files.lastLog(p).map((l) => `\n    ${l}`).join("")}`);
  else if (what === "setup") {
    people(io, "sets a chat bot up");
    let bad = null;
    try {
      await setup(p, { key: typeof flags.for === "string" ? flags.for : null }, io);
    } catch (e) {
      if (!isCollabError(e) && e.name !== "ChatError" && !flags.window) throw e;
      bad = e;
    }
    // The window closes with this program: what it says has to be read first.
    if (flags.window) {
      if (bad) io.out(`\nThis did not work: ${bad.message}\nYour agent opens this window again when you tell it to go on.`);
      await io.askLine("\nPress Enter to close this window. ").catch(() => {});
      return bad ? (isCollabError(bad) ? bad.code : EXIT.ENV) : 0;
    }
    if (bad) throw isCollabError(bad) ? bad : new CollabError(EXIT.ENV, bad.message);
  } else if (what === "login") {
    people(io, "sets a chat bot up");
    try {
      await (p === "teams" && flags.wait !== undefined ? awaitTeam(io) : login(p, io));
    } catch (e) {
      if (e.name !== "ChatError") throw e;
      fail(EXIT.ENV, e.message);
    }
  } else if (what === "pair") {
    people(io, "lets someone write to the agents");
    if (flags.drop !== undefined) return void dropPerson(p, pos[2], io);
    const creds = files.creds(p, io.env);
    if (!creds) fail(EXIT.PRECONDITION, `${CHATS[p]} is not set up on this machine yet. First: ${loginLine(p)}`);
    const rooms = files.rooms(p);
    const chat = rooms.length ? adapter(p, creds, { env: io.env }) : null;
    const where = rooms.map((r) => { const l = chat.channelLink(r.server, r.channels.po.id, r.channels.po.name); return `${names(r).po}${l ? ` (${l})` : ""}`; });
    if (!rooms.length) io.out(`No repo is connected to ${CHATS[p]} yet. That comes first, because it makes the channels: write /collab --${p} to your agent, or run this in a clone of the repo: ${command()} join --${p}\n`);
    io.out(`To let one person write to the agents: ${howToPair(p, files.newPair(p), where.length ? where.join(" or ") : "the channel that ends in -po")}\n     Whoever sends it first is let in. It works once.`);
  } else if (what === "logout") {
    people(io, "forgets a chat bot's tokens");
    await stop(p, { all: true }, io);
    const plugins = p === "discord" && files.usesPlugin();
    const had = files.dropCreds(p);
    io.out(plugins ? "Discord: collab doesn't use the bot of Claude Code's Discord plugin any more, and the list of who may write is gone. The plugin keeps its bot and its token." : had ? `${CHATS[p]}: the tokens and the list of who may write are gone from this machine. The app itself is still there: delete it on ${CHATS[p]}'s site if you don't want it any more.` : `${CHATS[p]} had no tokens here.`);
  } else if (what === "stop") await stop(p, { all: flags.all === true }, io);
  else {
    const why = await runHost(p, { env: io.env });
    if (["busy", "no tokens", "failed"].includes(why)) fail(EXIT.ENV, { busy: `the ${CHATS[p]} bot runs already`, "no tokens": `${CHATS[p]} is not set up: ${loginLine(p)}`, failed: `the ${CHATS[p]} bot stopped: ${files.lastLog(p, 2)[0] ?? ""}` }[why]);
  }
  return 0;
}

function dropPerson(p, who, io) {
  if (!who) fail(EXIT.PRECONDITION, `whom? ${peopleOf(p).join(", ") || "Nobody is on the list."}`);
  const name = files.disallow(p, who);
  if (!name) fail(EXIT.PRECONDITION, `${inbox.line1(who, 60)} is not on the list: ${peopleOf(p).join(", ") || "it is empty"}`);
  if (Array.isArray(name)) fail(EXIT.PRECONDITION, `${name.length} people on the list are called ${inbox.line1(who, 60)}. Say which one by its id: ${name.join(", ")}`);
  io.out(`${inbox.line1(name, 40)} can't write to the agents from ${CHATS[p]} any more.`);
}

function statusOf(p, io) {
  const creds = files.creds(p, io.env);
  const h = files.hostAlive(p);
  const rooms = files.rooms(p);
  const out = [`${CHATS[p]}: ${creds ? `set up (${creds.from})` : `not set up. A person runs: ${loginLine(p)}`}${rooms.length || h ? `; ${h ? `running, pid ${h.pid}` : "not running"}` : ""}`];
  for (const r of rooms) {
    const s = files.loadState(p, r.key);
    const n = names(r);
    out.push(`  ${r.repo ?? r.top}: ${n.bots} and ${n.po} in ${inbox.line1(r.server.name ?? "the team", 60)}, ${h && s?.ready ? `supervisor ${s.supervisor ?? "none yet"}` : s?.ended ? `off (${s.error})` : "not connected"}${s?.error && !s.ended ? `; last trouble: ${s.error}` : ""}${s?.queue?.length ? `; ${s.queue.length} waiting` : ""}`);
  }
  const list = peopleOf(p);
  if (creds) out.push(`  May write to the agents: ${list.join(", ") || "nobody yet"}`);
  return out.join("\n");
}

// Disconnects: the running bot says so in the channel and leaves the collab when its room's file is
// gone. With no bot running, that is done here.
async function stop(p, { all }, io) {
  const ctx = all ? null : store.open(io.cwd);
  const rooms = files.rooms(p).filter((r) => all || r.key === ctx.key);
  if (!rooms.length) return void io.out(all ? `No repo is connected to ${CHATS[p]} on this machine.` : `This repo is not connected to ${CHATS[p]} on this machine.`);
  const h = files.hostAlive(p);
  for (const r of rooms) {
    const s = files.loadState(p, r.key);
    files.dropRoom(p, r.key);
    const live = h && s && !s.ended;
    if (live) for (let i = 0; i < 75 && files.loadState(p, r.key); i++) await sleep(200);
    if (files.loadState(p, r.key) || !live) {
      bestEffort(() => store.write(store.open(r.clone), (f) => inbox.leave(f, { name: r.name, by: r.name, epoch: r.epoch, now: iso() })));
      files.dropState(p, r.key);
    }
    io.out(`${r.repo ?? r.top} is disconnected from ${CHATS[p]}. The channels ${names(r).bots} and ${names(r).po} are still there.`);
  }
}
