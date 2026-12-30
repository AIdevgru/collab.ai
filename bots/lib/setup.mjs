// collab bot setup: one guided way from nothing to a chat that works. It does what only a person can
// do, one step after the other, and skips what is done already: the tokens, adding the app to a
// server or team, and letting that person write to the agents. An agent opens it in a window of its
// own on its user's screen, and never sees what is typed or shown there.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CHATS, EXIT, command, fail, inbox, machine } from "./core.mjs";
import { adapter } from "./adapters.mjs";
import * as files from "./files.mjs";
import { awaitTeam, howToPair, login } from "./login.mjs";
import { sleep } from "./net.mjs";

const PATIENCE_MS = 30 * 60_000; // how long a step waits for something that happens elsewhere

export const setupLine = (p) => `${command()} bot setup ${p}`;

// Looks until there is something, or gives up: null.
async function until(look, io, every = 1000) {
  for (const end = Date.now() + (io.patienceMs ?? PATIENCE_MS); ;) {
    const v = await look();
    if (v) return v;
    if (Date.now() >= end) return null;
    await sleep(io.everyMs ?? every);
  }
}

// Claude Code's Discord plugin has a bot of its own, which collab can use too. That is for a person to
// say, because collab makes channels where its bot is, and other people may be there. True: use it.
async function pluginsBot(io) {
  const token = files.pluginToken(io.env);
  if (!token) return false;
  const chat = (io.makeChat ?? adapter)("discord", { token }, { env: io.env, log: () => {} });
  let who, all;
  try {
    [who, all] = [await chat.verify({ look: true }), await chat.servers()];
  } catch (e) {
    if (e.fatal) return false; // that token is no good any more
    throw e;
  }
  io.out([
    `Claude Code's Discord plugin has a bot on this machine already: ${who.account}, in ${all.map((s) => s.name).join(", ") || "no server yet"}.`,
    "Which bot shall collab use?",
    "  1  A new one, for collab alone. You choose the server it goes to. (Recommended)",
    "  2  The plugin's. Nothing more to set up, and collab makes its channels in that server.",
    "",
  ].join("\n"));
  for (;;) {
    const v = String(await io.askLine("1 or 2 (Enter: 1): ")).trim();
    if (v === "2") {
      files.usePlugin(io.env);
      return true;
    }
    if (v === "" || v === "1") {
      io.out("");
      return false;
    }
    io.out("Type 1 or 2.");
  }
}

// Tokens in the environment go before saved ones, so new ones would change nothing.
export function envTokens(creds, e) {
  if (creds?.fromEnv) fail(EXIT.PRECONDITION, `${e.message}. It comes from ${creds.from}, which goes before what is saved here: take it out there or put a good one in, and start your agent or terminal again`);
}

// The tokens, and the bot in a server or team. stage: hears how far it is.
export async function prepare(p, over, stage = () => {}) {
  const io = { ...over, stage };
  const make = () => (io.makeChat ?? adapter)(p, files.creds(p, io.env), { env: io.env, log: () => {} });
  const creds = files.creds(p, io.env);
  let chat = creds ? make() : null;
  if (chat) {
    try {
      await chat.verify();
    } catch (e) {
      if (!e.fatal) throw e;
      envTokens(creds, e);
      io.out(`${e.message}\n`); // the tokens were taken back: new ones
      chat = null;
    }
  }
  if (!chat) {
    const theirs = p === "discord" && (await pluginsBot(io));
    if (!theirs) {
      stage("tokens");
      await login(p, io, { guided: true });
    }
    chat = make();
  }
  if ((await chat.servers()).length) return;
  const link = await chat.addLink();
  stage("place", { link });
  if (p === "teams") await awaitTeam(io, { guided: true });
  else {
    io.out(`\nNow add the bot to your server. Open this link, pick the server, and press Authorize:\n  ${link}\nWaiting for that ...`);
    await until(async () => (await chat.servers()).length, io, 3000);
  }
  const [place] = await chat.servers();
  if (!place) fail(EXIT.PRECONDITION, `the bot is not in a ${p === "teams" ? "team" : "server"} yet. When it is, run this again: ${setupLine(p)}`);
  io.out(`Good: it is in ${place.name ?? "the team"}.`);
}

// Lets the person in who sits here, once the repo has its channels, and says where to write.
export async function letIn(p, room, io) {
  const chat = (io.makeChat ?? adapter)(p, files.creds(p, io.env), { env: io.env, log: () => {} });
  const link = chat.channelLink(room.server, room.channels.po.id, room.channels.po.name);
  const at = `#${room.channels.po.name}${link ? ` (${link})` : ""}`;
  const people = () => Object.values(files.allowed(p));
  if (!people().length) {
    io.out(`\nThe last step: let yourself in, because nobody may write to the agents yet. For that, ${howToPair(p, files.newPair(p), at)}\n     Waiting for it ...`);
    if (!(await until(() => people().length, io))) return void io.out("Nobody sent it so far. The line stays good for 24 hours; you can close this.");
    io.out(`\nThat worked: ${people().at(-1)} may write to the agents.`);
  }
  io.out(`All set. Write to your agents in ${at}, in plain words. The supervisor answers there.`);
}

// All of it. key: the repo an agent wants to connect meanwhile; without one, the next that is.
export async function setup(p, { key = null }, io) {
  const mine = files.takeGuide(p);
  if (!mine) fail(EXIT.PRECONDITION, `the setup of ${CHATS[p]} runs already, in another window`);
  let failed = null;
  try {
    await prepare(p, io, mine.stage);
    mine.stage("repo");
    const room = () => files.rooms(p).find((r) => !key || r.key === key);
    if (!room()) {
      io.out(key ? `\n${CHATS[p]} is set up. Now go back to your agent: it makes the channels and connects them. This window goes on by itself after that ...`
        : `\n${CHATS[p]} is set up. Now connect a repo: write /collab --${p} to your agent there. This goes on by itself after that ...`);
    }
    const there = await until(room, io);
    if (!there) return void io.out(`No repo was connected so far. Write /collab --${p} to your agent when you want to go on.`);
    mine.stage("pair");
    await letIn(p, there, io);
  } catch (e) {
    if (!/^stopped\b/.test(e.message)) failed = inbox.line1(e.brief ?? e.message, 400); // else the person stopped it
    throw e;
  } finally {
    mine.free(failed);
  }
}

// ---------------------------------------------------------------------------
// The window

const onPath = (name, env) => String(env.PATH ?? "").split(path.delimiter).some((d) => d && existsSync(path.join(d, name)));
const TERMINALS = [["x-terminal-emulator", "-e"], ["gnome-terminal", "--"], ["konsole", "-e"], ["xterm", "-e"]];

// Is there a screen to open it on, and is it wanted?
const terminal = (env) => (env.DISPLAY || env.WAYLAND_DISPLAY ? TERMINALS.find(([t]) => onPath(t, env)) : null);
export const canOpen = ({ env = process.env, os = process.platform, openWindow: other }) => Boolean(other) || (!["COLLAB_NO_WINDOW", "CI", "SSH_CONNECTION", "SSH_TTY"].some((v) => env[v]) && (["win32", "darwin"].includes(os) || Boolean(terminal(env))));

// Opens the setup in a terminal window on this machine's screen. False when there is no screen to
// open it on, or it isn't wanted (COLLAB_NO_WINDOW): then the person gets a line to run. The window
// is a person's, so it gets none of the marks by which a command knows that an agent runs it.
export function openWindow(p, { key, env = process.env, os = process.platform, run = spawnSync, start = spawn } = {}) {
  if (!canOpen({ env, os })) return false;
  const mine = machine.personEnv(env);
  const args = ["bot", "setup", p, "--window", ...(key ? ["--for", key] : [])]; // fixed words and a hex key
  const cwd = files.dir(p); // not the repo's folder, which couldn't be removed while the window is open
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (os === "win32") {
    const script = `$a = '"' + $env:COLLAB_LAUNCHER + '" ' + $env:COLLAB_ARGS; Start-Process -WorkingDirectory $env:COLLAB_DIR -FilePath $env:COLLAB_NODE -ArgumentList $a`;
    return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, timeout: 20_000, env: { ...mine, COLLAB_LAUNCHER: machine.self(), COLLAB_ARGS: args.join(" "), COLLAB_DIR: cwd, COLLAB_NODE: process.execPath } }).status === 0;
  }
  if (os === "darwin") {
    // Terminal opens a .command file without asking whether this program may control it.
    const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
    const f = path.join(cwd, "setup.command");
    writeFileSync(f, `#!/bin/sh\n${env.COLLAB_HOME ? `export COLLAB_HOME=${q(env.COLLAB_HOME)}\n` : ""}cd ${q(cwd)} && exec ${[process.execPath, machine.self(), ...args].map(q).join(" ")}\n`, { mode: 0o700 });
    return run("open", [f], { stdio: "ignore", timeout: 20_000, env: mine }).status === 0;
  }
  const term = terminal(env);
  start(term[0], [term[1], process.execPath, machine.self(), ...args], { detached: true, stdio: "ignore", env: mine, cwd }).on("error", () => {}).unref();
  return true;
}

// The same, and whether it was really there: true once the setup in it has begun, also when it is over
// again already.
export async function openGuide(p, key, io) {
  if (files.guide(p)) return true;
  const before = files.lastGuide(p)?.token;
  if (!(io.openWindow ?? openWindow)(p, { key, env: io.env })) return false;
  for (const end = Date.now() + (io.windowMs ?? 15_000); Date.now() < end; await sleep(100)) if (files.lastGuide(p)?.token !== before) return true;
  return false;
}
