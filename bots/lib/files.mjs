// What the chat bots keep on this machine, under ~/.collab/chat/<platform>/:
//
//   id.json                  { id }: which of all machines this is, to know this machine's bots by
//   creds.json               the tokens a person gave with collab bot login (readable by them only)
//   access.json              { allow: { <user id>: name }, dropped: [<user id>], pair: { code, until, tries } }
//   places.json              Teams: the teams the app was added to
//   setup.json               the guided setup that runs in a person's terminal, or the last one that did:
//                            { token, pid, stage, at, ready, over, failed, told }. ready: the tokens
//                            work. failed: why it ended before that by itself. told: an agent has
//                            heard that it ended before that
//   told.json                { at }: the stage of that setup whose steps an agent has been told
//   bot.json                 the one bot process of this platform: { token, pid, version, at }
//   log                      what the bot process did
//   rooms/<repo key>.json        one repo's connection, written by the command line: { rev, key, name,
//                                epoch, clone, repo, public, server, channels, shared }. shared: the
//                                channels are set for the repo's collab too
//   rooms/<repo key>.state.json  how far the bot is with it, written by the bot process
//
// None of it is ever put in git.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { machine } from "./core.mjs";

const { home, readJson, writeJson, withLock, alive } = machine;

export const dir = (p) => path.join(home(), "chat", p);
const file = (p, ...rest) => path.join(dir(p), ...rest);

// A file only its owner can read: it holds tokens, or what people wrote in a private channel.
function writePrivate(f, data) {
  mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  if (!existsSync(f)) writeFileSync(f, "{}\n", { mode: 0o600 });
  writeJson(f, data); // keeps the file's mode
}

// What this machine's bot for a repo is known by in the collab, always the same: so a bot whose
// connection was cut short halfway, or that left no trace here, still knows its own card.
export function epochFor(p, key) {
  const id = withLock(file(p, "id.lock"), () => {
    const have = readJson(file(p, "id.json"))?.id;
    if (typeof have === "string" && have) return have;
    const made = randomBytes(16).toString("hex");
    writePrivate(file(p, "id.json"), { id: made });
    return made;
  }, { waitMs: 3000, staleMs: 10_000 });
  if (!id) throw new Error(`${file(p, "id.json")} can't be read`);
  return createHash("sha256").update(`${id} ${p} ${key}`).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// Tokens

// Each platform's tokens: the field, and the environment variable that may give it instead.
export const TOKENS = {
  discord: { token: "DISCORD_BOT_TOKEN" },
  slack: { bot: "SLACK_BOT_TOKEN", app: "SLACK_APP_TOKEN" },
  teams: { id: "TEAMS_CLIENT_ID", secret: "TEAMS_CLIENT_SECRET", tenant: "TEAMS_TENANT_ID" },
};

// { ...tokens, from } or null. from says in words where they were found.
export function creds(p, env = process.env) {
  const vars = TOKENS[p];
  const given = Object.entries(vars).map(([k, v]) => [k, String(env[v] ?? "").trim()]);
  if (given.every(([, v]) => v)) return { ...Object.fromEntries(given), fromEnv: true, from: `${Object.values(vars).join(", ")} in the environment` };
  const saved = readJson(file(p, "creds.json"));
  if (saved && Object.keys(vars).every((k) => typeof saved[k] === "string" && saved[k])) return { ...saved, from: "collab bot login" };
  // The plugin's bot, once a person chose it. Before 0.11.0 nobody was asked, and a room didn't say whose
  // tokens it was made with: a machine that has such a one goes on as before.
  if (p === "discord" && (saved?.plugin || rooms(p).some((r) => !r.tokens))) {
    const token = pluginToken(env, typeof saved?.plugin === "string" ? saved.plugin : undefined);
    if (token) return { token, plugins: true, from: "Claude Code's Discord plugin (~/.claude/channels/discord/.env)" };
  }
  return null;
}

// Whoever set up Claude Code's Discord plugin has a bot already. It may be in a server with other
// people, so collab uses it only when a person says so (setup.mjs).
const pluginFile = (env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "channels", "discord", ".env");
export function pluginToken(env = process.env, f = pluginFile(env)) {
  try {
    const text = readFileSync(f, "utf8");
    return /^\s*(?:export\s+)?DISCORD_BOT_TOKEN\s*=\s*["']?([^\s"'#]+)/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Every agent on this machine finds it then, also one that knows no CLAUDE_CONFIG_DIR.
export const usePlugin = (env = process.env) => saveCreds("discord", { plugin: path.resolve(pluginFile(env)) });
export const usesPlugin = () => Boolean(readJson(file("discord", "creds.json"))?.plugin);
export const saveCreds = (p, data) => writePrivate(file(p, "creds.json"), data);
export const dropCreds = (p) => {
  const had = existsSync(file(p, "creds.json"));
  for (const f of ["creds.json", "access.json", "places.json"]) rmSync(file(p, f), { force: true });
  return had;
};

// ---------------------------------------------------------------------------
// Who may write to the agents from the chat

const PAIR_MS = 24 * 3_600_000;
const TRIES = 5;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32, without the ones that look alike

const loadAccess = (p) => {
  const a = readJson(file(p, "access.json")) ?? {};
  return { allow: a.allow && typeof a.allow === "object" ? a.allow : {}, dropped: Array.isArray(a.dropped) ? a.dropped : [], pair: a.pair ?? null };
};
const changeAccess = (p, fn) => withLock(file(p, "access.lock"), () => {
  const a = loadAccess(p);
  const out = fn(a);
  writePrivate(file(p, "access.json"), a);
  return out;
}, { waitMs: 3000, staleMs: 10_000 });

export const allowed = (p) => loadAccess(p).allow;
export const mayWrite = (p, id) => Object.hasOwn(loadAccess(p).allow, id);
const letIn = (a, u) => {
  a.allow[u.id] = u.name || u.id;
  a.dropped = a.dropped.filter((id) => id !== u.id);
};
// again: also who was taken off the list. Only a person may ask for that.
export const allow = (p, people, { again = false } = {}) => changeAccess(p, (a) => { for (const u of people) if (again || !a.dropped.includes(u.id)) letIn(a, u); });
// Takes someone off the list, by id or name. Returns who that was, null when nobody is called that,
// or the ids when several are: people choose their names themselves.
export const disallow = (p, who) => changeAccess(p, (a) => {
  const ids = Object.hasOwn(a.allow, who) ? [who] : Object.keys(a.allow).filter((k) => a.allow[k].toLowerCase() === String(who).toLowerCase());
  if (!ids.length) return null;
  if (ids.length > 1) return ids;
  const name = a.allow[ids[0]];
  delete a.allow[ids[0]];
  a.dropped = [...a.dropped, ids[0]].slice(-1000);
  return name;
}) ?? null;

// A code for one person: whoever writes !pair CODE in a channel first may write to the agents.
export function newPair(p, now = Date.now()) {
  const code = [...randomBytes(8)].map((b) => LETTERS[b % 32]).join("");
  changeAccess(p, (a) => { a.pair = { code, until: now + PAIR_MS, tries: TRIES }; });
  return code;
}

// Is a code waiting that somebody can still use?
export const pairWaits = (p, now = Date.now()) => {
  const { pair: c } = loadAccess(p);
  return Boolean(c && c.until > now && c.tries > 0);
};

// "ok", "wrong", or "none" (no code is waiting: it was used, ran out, or was tried too often).
export const pair = (p, user, code, now = Date.now()) => changeAccess(p, (a) => {
  if (!a.pair || !(a.pair.until > now) || !(a.pair.tries > 0)) {
    a.pair = null;
    return "none";
  }
  if (String(code ?? "").trim().toUpperCase() !== a.pair.code) {
    a.pair.tries -= 1;
    return "wrong";
  }
  a.pair = null;
  letIn(a, user);
  return "ok";
}) ?? "wrong";

// ---------------------------------------------------------------------------
// Places (Teams tells a bot where it was added only once, when that happens)

export const places = (p) => Object.values(readJson(file(p, "places.json")) ?? {});
export const savePlace = (p, place) => withLock(file(p, "places.lock"), () => {
  const all = readJson(file(p, "places.json")) ?? {};
  all[place.id] = { ...all[place.id], ...place };
  writePrivate(file(p, "places.json"), all);
}, { waitMs: 3000, staleMs: 10_000 });

export const dropPlace = (p, id) => withLock(file(p, "places.lock"), () => {
  const all = readJson(file(p, "places.json")) ?? {};
  delete all[id];
  writePrivate(file(p, "places.json"), all);
}, { waitMs: 3000, staleMs: 10_000 });

// ---------------------------------------------------------------------------
// The guided setup (setup.mjs): one at a time, and an agent sees how far its user is

const GUIDE_MS = 3 * 3_600_000; // longer than it ever waits: that number is another program's by now
const loadGuide = (p) => readJson(file(p, "setup.json"));
export const guide = (p) => {
  const g = loadGuide(p);
  return g && !g.over && alive(g.pid) && Date.now() - g.at < GUIDE_MS ? g : null;
};
// The one that runs, or the last one that did, however short.
export const lastGuide = loadGuide;
// Was it closed before the tokens worked? Says so once: then the agent asks its user first.
export function closedGuide(p) {
  const g = loadGuide(p);
  if (!g || g.ready || g.told || guide(p) || Date.now() - g.at > GUIDE_MS) return false;
  writePrivate(file(p, "setup.json"), { ...g, told: true });
  return true;
}
// The stage whose steps an agent has been told: it is told once, and waits after that.
export const told = (p) => readJson(file(p, "told.json"))?.at ?? null;
export const setTold = (p, at) => writePrivate(file(p, "told.json"), { at });
export const takeGuide = (p) => withLock(file(p, "setup.lock"), () => {
  if (guide(p)) return null;
  const token = randomBytes(8).toString("hex");
  let ready = false;
  const stage = (name, more = {}) => {
    ready ||= name === "repo";
    writePrivate(file(p, "setup.json"), { token, pid: process.pid, stage: name, at: Date.now(), ready, ...more });
  };
  stage("start");
  return { token, stage, free: (failed = null) => { if (loadGuide(p)?.token === token) stage("over", { over: true, ...(failed ? { failed } : {}) }); } };
}, { waitMs: 3000, staleMs: 10_000 }) ?? null;

// ---------------------------------------------------------------------------
// Rooms: one repo on one platform

const KEY_RE = /^[0-9a-f]{8,64}$/;
const roomFile = (p, key) => file(p, "rooms", `${key}.json`);
const stateFile = (p, key) => file(p, "rooms", `${key}.state.json`);

export const loadRoom = (p, key) => (KEY_RE.test(key) ? readJson(roomFile(p, key)) : null);
export const saveRoom = (p, room) => writePrivate(roomFile(p, room.key), room);
export const dropRoom = (p, key) => { if (KEY_RE.test(key)) rmSync(roomFile(p, key), { force: true }); };
export const loadState = (p, key) => (KEY_RE.test(key) ? readJson(stateFile(p, key)) : null);
export const saveState = (p, key, state) => writePrivate(stateFile(p, key), state);
export const dropState = (p, key) => { if (KEY_RE.test(key)) rmSync(stateFile(p, key), { force: true }); };

// Is a repo connected? Asked of the folder, so that a file that can't be read just now counts.
export const hasRoom = (p, key) => existsSync(roomFile(p, key));

export function rooms(p) {
  let names = [];
  try {
    names = readdirSync(file(p, "rooms"));
  } catch {
    return [];
  }
  return names.map((n) => /^([0-9a-f]+)\.json$/.exec(n)?.[1]).filter(Boolean).map((key) => loadRoom(p, key)).filter((r) => r?.key && r.rev);
}

// ---------------------------------------------------------------------------
// The bot process. One per platform on a machine: Slack deals its events out among an app's
// connections, so a second process would take half of them.

const HOST_DEAD_MS = 30_000;
const hostFile = (p) => file(p, "bot.json");

export const loadHost = (p) => readJson(hostFile(p));
export function hostAlive(p) {
  const h = loadHost(p);
  const age = h ? Date.now() - h.at : -1;
  return h && alive(h.pid) && age >= 0 && age < HOST_DEAD_MS ? h : null;
}

// Claims the platform for this process, or returns null when a live one has it.
export function takeHost(p, { version }) {
  return withLock(file(p, "bot.lock"), () => {
    if (hostAlive(p)) return null;
    const token = randomBytes(8).toString("hex");
    const write = () => writePrivate(hostFile(p), { token, pid: process.pid, version, at: Date.now() });
    const held = () => loadHost(p)?.token === token;
    const locked = (fn) => withLock(file(p, "bot.lock"), fn, { waitMs: 0, staleMs: 15_000 });
    write();
    return {
      held,
      // Says this process is alive. False when the platform isn't its own any more.
      beat: () => locked(() => held() && (write(), true)) ?? true,
      free: () => { if (held()) rmSync(hostFile(p), { force: true }); },
    };
  }, { waitMs: 5000, staleMs: 15_000 }) ?? null;
}

// Ends the running bot process: it stops at its next beat, when the claim isn't its own any more.
export const dropHost = (p) => {
  const drop = () => { rmSync(hostFile(p), { force: true }); return true; };
  if (existsSync(hostFile(p))) withLock(file(p, "bot.lock"), drop, { waitMs: 3000, staleMs: 15_000 }) ?? drop();
};

// ---------------------------------------------------------------------------
// The log

const LOG_MAX = 512 * 1024;
export const logFile = (p) => file(p, "log");

export function log(p, line) {
  try {
    const f = logFile(p);
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    if (existsSync(f) && statSync(f).size > LOG_MAX) writeFileSync(f, readFileSync(f, "utf8").slice(-LOG_MAX / 2), { mode: 0o600 });
    appendFileSync(f, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // a log that can't be written stops nothing
  }
}

export function lastLog(p, n = 5) {
  try {
    return readFileSync(logFile(p), "utf8").trimEnd().split("\n").slice(-n);
  } catch {
    return [];
  }
}
