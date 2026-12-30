// What the command line does with the chat bots: collab join --discord|--slack|--teams (connect),
// a join in a repo that is connected already (revive), and collab bot ... (bot).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { CHATS, CollabError, EXIT, VERSION, bestEffort, betaNote, command, fail, inbox, isCollabError, iso, machine, store } from "./core.mjs";
import { adapter } from "./adapters.mjs";
import * as files from "./files.mjs";
import { runHost, startHost } from "./host.mjs";
import { askSecret, howToPair, awaitTeam, login, runCli } from "./login.mjs";
import { sleep } from "./net.mjs";
import { botName, channelNames, elect, slug } from "./rules.mjs";

const READY_MS = 25_000; // how long a join waits for the bot to be there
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

const readState = (ctx) => inbox.state(store.read(ctx).files);
const away = (card) => Boolean(card.pausedAt) || Date.parse(iso()) - Date.parse(card.seenAt) > STALE_MS;

// The bot's own card in the collab, joined or renewed, with the supervisor there is.
function joinBot(ctx, cfg, { take }) {
  return store.write(ctx, (all) => {
    const boss = inbox.supervisorOf(inbox.state(all));
    return inbox.join(all, { name: cfg.name, tool: "human", by: `${names(cfg).po} on ${CHATS[cfg.platform]}`, epoch: cfg.epoch, now: iso(), take, holding: cfg.epoch, extra: { bot: cfg.platform, ...(boss ? { supervisor: boss } : {}) } });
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

// Makes the channels, or finds them. Two repos may have one name (acme/app, beta/app): the second
// one's channels say whose they are. taken: what this machine's bot has for others already.
async function openChannels(chat, ctx, server, want, { p, repo, people, flags }) {
  const others = files.rooms(p).filter((r) => r.key !== ctx.key && r.server?.id === server.id);
  const taken = (which) => others.find((r) => Object.values(r.channels).some((c) => c.name === want[which]));
  for (const which of ["bots", "po"]) {
    const other = taken(which);
    if (!other) continue;
    if (flags[`${which}-channel`] === undefined) want[which] = `${slug(repo, 70)}-${which}`;
    if (taken(which)) fail(EXIT.PRECONDITION, `#${want[which]} is ${other.repo ?? other.top}'s channel. Name another one for this repo: --${which}-channel NAME`);
  }
  return chat.openChannels(server, want, {
    people,
    topics: { bots: `The coding agents on ${repo} at work: what they ask and answer each other.`, po: `The product owner's channel for ${repo}. Write here: the supervisor agent answers.` },
  });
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

  // Connected from another machine: nothing to do here but, maybe, to become the supervisor.
  if (card && !card.bot) fail(EXIT.PRECONDITION, `a participant is called ${card.name}, which is the ${label} bot's name. It has to leave first: ${command()} remove ${card.name}`);
  if (card && card.epoch !== epoch && !away(card)) {
    if (flags.supervisor === true) store.write(ctx, (all) => inbox.supervise(all, { by: rec.name, epoch: rec.epoch, now: iso(), supervisor: rec.name }));
    const boss = flags.supervisor === true ? rec.name : inbox.supervisorOf(st);
    return io.out(`${label}: connected already, by a bot on another machine (${card.by}). ${boss === rec.name ? "You are the supervisor: only you answer the product owner there." : boss ? `${boss} is the supervisor.` : ""} If that machine is gone, your user runs ${command()} remove ${card.name}, and you run this again.`);
  }

  const creds = files.creds(p, io.env);
  if (!creds) fail(EXIT.PRECONDITION, `${label} is not set up on this machine yet. Your user does that once, in a terminal of their own (${HOW[p]}):\n  ${loginLine(p)}\nThen run this again. Never ask for a token in the conversation, and don't handle one yourself.`);

  const chat = (io.makeChat ?? adapter)(p, creds, { env: io.env });
  const who = await chat.verify();
  if (who.people.length) files.allow(p, who.people);
  const server = await pickServer(chat, p, old, flags, label);
  const want = channelNames(ctx.repo, ctx.top, { bots: textFlag(flags, "bots-channel"), po: textFlag(flags, "po-channel") });
  // The same names as before, unless new ones are asked for.
  if (old?.server?.id === server.id) for (const w of ["bots", "po"]) if (flags[`${w}-channel`] === undefined) want[w] = old.channels[w].name;
  if (want.bots === want.po) fail(EXIT.PRECONDITION, "the bots' channel and the PO channel can't be the same one");
  const repo = ctx.repo ?? channelNames(null, ctx.top).bots.replace(/-bots$/, "");
  const channels = await openChannels(chat, ctx, server, want, { p, repo, people: who.people, flags });

  const cfg = {
    rev: randomBytes(6).toString("hex"), platform: p, key: ctx.key, name: botName(p), epoch, clone: ctx.common, top: ctx.top, repo: ctx.repo,
    public: rec.public ?? null, server, channels: Object.fromEntries(Object.entries(channels).map(([k, c]) => [k, { id: c.id, name: c.name }])),
  };
  joinBot(ctx, cfg, { take: Boolean(card) });
  const boss = pickBoss(ctx, cfg, rec, { asked: flags.supervisor === true, agent });
  // Another place than before: what the bot remembered was about the old channels.
  if (old && (old.channels.po.id !== cfg.channels.po.id || old.channels.bots.id !== cfg.channels.bots.id)) files.dropState(p, ctx.key);
  files.saveRoom(p, cfg);
  await ensureHost(p, io);
  const s = await waitReady(p, cfg, io);
  const up = files.hostAlive(p);

  const n = names(cfg);
  const made = (w) => (channels[w].made ? " (new)" : "");
  const link = (w) => { const l = chat.channelLink(server, cfg.channels[w].id, cfg.channels[w].name); return l ? `  ${l}` : ""; };
  const out = [
    `${label}: ${s?.ready ? "connected" : "connecting"} as ${inbox.line1(who.account, 100)}, in ${inbox.line1(server.name ?? "the team", 100)}.${creds.from === "collab bot login" ? "" : ` It uses the token from ${creds.from}.`}`,
    `  ${n.bots}${made("bots")}: what the agents write each other.${link("bots")}`,
    `  ${n.po}${made("po")}: the product owner's channel. ${boss === rec.name ? "You are the supervisor: only you answer there." : boss ? `${boss} is the supervisor: only it answers there.` : "The first agent that joins is the supervisor."}${link("po")}`,
  ];
  if (betaNote(p)) out.push(betaNote(p));
  if (who.note) out.push(who.note);
  if (p === "discord" && (channels.bots.made || channels.po.made)) out.push("The new channels are private: only the bot's owner and the server's administrators see them. Let others in on Discord.");
  if (p !== "discord" && (channels.bots.made || channels.po.made)) out.push(`Everyone in ${p === "slack" ? "the workspace" : "the team"} can read these channels.${p === "slack" ? " Slack shows them in the sidebar only to their members: the bot adds whoever may write to the agents." : ""}`);
  const people = peopleOf(p);
  out.push(people.length ? `May write to the agents there: ${people.join(", ")}. For someone else, your user runs: ${command()} bot pair ${p}` : `Nobody may write to the agents there yet. ${files.pairWaits(p) ? `Your user got a line that starts with !pair in their terminal, and sends it as a message in ${n.po}, in ${label} itself. If they don't have it any more, this makes a new one, in a terminal of their own: ${command()} bot pair ${p}` : `Your user runs this in a terminal of their own, and sends the line it gives as a message in ${n.po}, in ${label} itself: ${command()} bot pair ${p}`}`);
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
}

// The names of those who may write. People choose them, and agents read them here.
const peopleOf = (p) => Object.values(files.allowed(p)).map((n) => inbox.line1(n, 40));

function textFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  if (typeof flags[name] !== "string" || !/[a-z0-9]/i.test(flags[name])) fail(EXIT.PRECONDITION, `--${name} needs a name`);
  return flags[name];
}

// The server to use: the one named, the one this repo had, the only one there is, or the one the
// other repos on this machine use.
async function pickServer(chat, p, old, flags, label) {
  const all = await chat.servers();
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
  if (all.length === 1) return all[0];
  const used = [old, ...files.rooms(p)].map((r) => all.find((s) => s.id === r?.server?.id)).find(Boolean);
  return used ?? fail(EXIT.PRECONDITION, `the bot is in several ${place}s: ${all.map((s) => inbox.line1(s.name, 60)).join(", ")}. Ask your user which one, then add: --server "NAME"`);
}

// collab join --discord --slack --teams: each platform by itself, so that one that isn't set up
// doesn't keep the others from working.
export async function connect(ctx, rec, chats, flags, io) {
  const bad = [];
  for (const p of chats) {
    try {
      await connectOne(ctx, rec, p, flags, io);
    } catch (e) {
      if (!isCollabError(e) && e.name !== "ChatError") throw e;
      bad.push(e);
    }
  }
  if (bad.length) throw new CollabError(bad[0].code > 0 && isCollabError(bad[0]) ? bad[0].code : EXIT.ENV, bad.map((e) => e.message).join("\n"));
}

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
      if (h && s?.rev === cfg.rev && !s.ended && !moved) continue;
      if (s?.ended === "removed") continue; // somebody took the bot out: only --discord brings it back
      const st = readState(ctx);
      const card = st.agents.get(cfg.name);
      if (card && card.epoch !== cfg.epoch) continue; // another machine has it now
      joinBot(ctx, cfg, { take: false });
      files.saveRoom(p, { ...cfg, ...(moved ? { clone: ctx.common, top: ctx.top } : {}), rev: randomBytes(6).toString("hex") });
      await ensureHost(p, io);
      io.out(`${CHATS[p]}: the bot is back in ${names(cfg).bots} and ${names(cfg).po}.`);
    } catch (e) {
      io.out(`Note: the ${CHATS[p]} bot did not start again (${inbox.line1(e.message, 200)}). To try again: ${command()} join --${p}`);
    }
  }
}

// ---------------------------------------------------------------------------
// collab bot ...

const USE = `collab bot [status]                 the chat bots on this machine
collab bot login P [--wait]         (people only) set P up, once; --wait: only wait for a Teams team
collab bot pair P [--drop NAME]     (people only) a code that lets one person write to the agents;
                                    --drop takes someone off the list
collab bot stop P [--all]           disconnect this repo from P; --all: every repo
collab bot logout P                 (people only) forget P's tokens and who may write
P is discord, slack or teams.`;

const people = (io, what) => { if (machine.isAgentEnv(io.env)) fail(EXIT.PRECONDITION, `only a person ${what}, in a terminal of their own: it decides who can write to the agents.`); };

export async function bot({ pos, flags }, over) {
  const io = { ask: askSecret, run: runCli, ...over };
  const [what = "status", p] = pos;
  if (!["status", "login", "pair", "stop", "logout", "run"].includes(what)) fail(EXIT.PRECONDITION, USE);
  if (what === "status" && p === undefined) return void io.out(Object.keys(CHATS).map((x) => statusOf(x, io)).join("\n"));
  if (!Object.hasOwn(CHATS, p ?? "")) fail(EXIT.PRECONDITION, `which one? collab bot ${what} ${Object.keys(CHATS).join("|")}`);
  if (what === "status") io.out(`${statusOf(p, io)}${files.lastLog(p).map((l) => `\n    ${l}`).join("")}`);
  else if (what === "login") {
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
    io.out(files.dropCreds(p) ? `${CHATS[p]}: the tokens and the list of who may write are gone from this machine. The app itself is still there: delete it on ${CHATS[p]}'s site if you don't want it any more.` : `${CHATS[p]} had no tokens here.`);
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
