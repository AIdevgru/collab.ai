// What collab keeps on this machine, all under ~/.collab: which session is which participant, and
// the newest known tip of each repo's inbox. None of it is the truth (that is on the ref); it says
// who is asking, and spares ten sessions from each asking GitHub the same question.
//
//   sessions/<tool>-<session id>.json   { repos: { <repo key>: <name> } }
//   repos/<key>/agents/<name>.json      the participant's record on this machine
//   repos/<key>/tip.json                { tip, at, error } from the newest look at the remote
//   repos/<key>/*.lock                  who is writing, who is polling
//   usage.json                          { commands: { <tool>: "<command>" } }: how this machine reads a
//                                       tool's usage (collab usage-source)
//   usage/<tool>.json                   { at, cmd (its hash), pct, resetsAt }: that command's last reading

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const home = (env = process.env) => env.COLLAB_HOME || path.join(homedir(), ".collab");

// The one path every tool and hook calls collab by: the installed launcher, or this very program
// when nothing is installed. Forward slashes work in every shell.
export function launcher() {
  const installed = path.join(home(), "bin", "collab.mjs");
  return (existsSync(installed) ? installed : program()).replaceAll("\\", "/");
}

const program = () => fileURLToPath(new URL("../bin/collab.mjs", import.meta.url));

// The launcher when it runs this very program, and else this program: beside an older install, the
// launcher may not know what this one is about to ask of it.
export function self() {
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return null;
    }
  };
  return real(path.join(home(), "skill", "bin", "collab.mjs")) === real(program()) ? launcher() : program().replaceAll("\\", "/");
}

const cell = new Int32Array(new SharedArrayBuffer(4));
export const pause = (ms) => Atomics.wait(cell, 0, 0, ms);

// The parsed file, or null when it is missing or not JSON.
export function readJson(file) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

// On Windows, renaming over a file fails while another process (a virus scanner, a reader) has it
// open: retry briefly, and never leave the temp file behind.
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

// A file's permissions, so that what replaces it (or a copy of it) is no more readable: settings
// files hold keys. Windows has them elsewhere, and hands them down by folder.
export function modeOf(file) {
  try {
    return process.platform === "win32" ? undefined : statSync(file).mode & 0o777;
  } catch {
    return undefined; // a new file
  }
}

export function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  const mode = modeOf(file);
  writeFileSync(tmp, text, { mode });
  if (mode !== undefined) chmodSync(tmp, mode); // the umask may have taken some away
  for (let i = 1; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (!BUSY.has(e.code) || i >= 10) {
        rmSync(tmp, { force: true });
        throw e;
      }
      pause(15 * i);
    }
  }
}
export const writeJson = (file, data) => writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);

const isDeadLock = (raw) => {
  const m = /^(\d+) [0-9a-f]{12}$/.exec(raw);
  return Boolean(m && !alive(Number(m[1])));
};

// Claims a dead or stale lock under a second lock (`.steal`), re-checking inside it and verifying
// after rename so two robbers never delete a fresh holder's lock. Returns true if `file` was claimed.
function tryRob(file, me, staleMs) {
  const isRobbable = () => {
    const raw = readFileSync(file, "utf8");
    return Date.now() - statSync(file).mtimeMs > staleMs || isDeadLock(raw) ? raw : null;
  };
  if (isRobbable() === null) return false;
  const steal = `${file}.steal`;
  try {
    const sfd = openSync(steal, "wx");
    try { writeSync(sfd, me); } finally { closeSync(sfd); }
  } catch (e) {
    if (e.code === "EEXIST" || BUSY.has(e.code)) {
      try {
        if (Date.now() - statSync(steal).mtimeMs > 10_000) {
          const g = `${steal}.${randomBytes(4).toString("hex")}.stale`;
          renameSync(steal, g);
          rmSync(g, { force: true });
        }
      } catch {
        // gone or taken in between
      }
      return false;
    }
    throw e;
  }
  try {
    const raw = isRobbable();
    if (raw === null) return false;
    const grave = `${file}.${randomBytes(4).toString("hex")}.stale`;
    renameSync(file, grave);
    const moved = readFileSync(grave, "utf8");
    if (moved !== raw) {
      // A live holder released and a fresh holder took the lock right before rename: give it back.
      try {
        const fd = openSync(file, "wx");
        try { writeSync(fd, moved); } finally { closeSync(fd); }
      } catch {
        // already taken
      }
      rmSync(grave, { force: true });
      return false;
    }
    rmSync(grave, { force: true });
    try {
      const fd = openSync(file, "wx");
      try { writeSync(fd, me); } finally { closeSync(fd); }
      return true;
    } catch (e) {
      if (e.code === "EEXIST" || BUSY.has(e.code)) return false;
      throw e;
    }
  } finally {
    try {
      if (readFileSync(steal, "utf8") === me) rmSync(steal, { force: true });
    } catch {
      // already gone
    }
  }
}

// A lock file, held while fn runs. A holder that died is robbed at once (under `.steal`); a stale
// one after staleMs. Returns undefined without running fn when the lock isn't free within waitMs.
export function withLock(file, fn, { waitMs = 5000, staleMs = 30_000 } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const end = Date.now() + waitMs;
  const me = `${process.pid} ${randomBytes(6).toString("hex")}`;
  for (;;) {
    try {
      const fd = openSync(file, "wx");
      try { writeSync(fd, me); } finally { closeSync(fd); }
      break;
    } catch (e) {
      // EPERM: on Windows, a lock file that is being deleted.
      if (e.code !== "EEXIST" && !BUSY.has(e.code)) throw e;
      try {
        if (tryRob(file, me, staleMs)) break;
      } catch {
        // gone or taken in between
      }
      if (Date.now() >= end) return undefined;
      pause(25 + Math.floor(Math.random() * 50));
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (readFileSync(file, "utf8") === me) rmSync(file, { force: true });
    } catch {
      // robbed meanwhile, or already gone
    }
  }
}

// ---------------------------------------------------------------------------
// Repos

// One name for one repo, whatever the URL's form: "github.com/owner/name". Credentials in the URL
// are dropped; a local path (tests) keeps its spelling.
export function normUrl(url) {
  let u = String(url ?? "").trim();
  const scp = /^(?:[^@/\\]+@)?([A-Za-z0-9.-]{2,}):(?!\/\/|\\)(.+)$/.exec(u);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]*@/, "").replace(/^([^/:]+):\d+(?=\/)/, "$1");
  else if (scp) u = `${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
  else return u.replace(/\\/g, "/").replace(/\/+$/, "");
  return u.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/^ssh\.github\.com\//i, "github.com/").toLowerCase();
}
export const repoKey = (url) => createHash("sha256").update(normUrl(url)).digest("hex").slice(0, 16);
export const repoDir = (key) => path.join(home(), "repos", key);

export function repoKeys() {
  try {
    return readdirSync(path.join(home(), "repos"));
  } catch {
    return [];
  }
}

const tipFile = (key) => path.join(repoDir(key), "tip.json");
export const readTip = (key) => readJson(tipFile(key));
// since: the moment the answer is at least as new as. A look at the remote that began before
// another session's push landed, and ends after it, must not bring the older tip back.
export function writeTip(key, data, since = Date.now()) {
  try {
    const was = readTip(key)?.since ?? 0;
    if (was > since && was <= Date.now()) return;
    writeJson(tipFile(key), { ...data, since, at: Date.now() });
  } catch {
    // only a cache
  }
}
// What collab status found, for the status line, which may not run git: { tip, at, running,
// finished, total }.
const summaryFile = (key) => path.join(repoDir(key), "status.json");
export const readSummary = (key) => readJson(summaryFile(key));
export const writeSummary = (key, data) => writeJson(summaryFile(key), data);

// The branches of the held tasks as this machine last saw them (taskwatch.mjs): { watchedAt, heads:
// { <uuid>: { <branch>: { head, seen, moved, first, made } } }, gone: { <uuid>: when } }. watchedAt: the
// last round; seen: the last look, moved: the one before the branch moved, first: the first one that
// saw this head, made: its commit's time; gone: the last look that saw a branch that isn't there now.
const taskHeadsFile = (key) => path.join(repoDir(key), "tasks.json");
export const readTaskHeads = (key) => readJson(taskHeadsFile(key));
export const writeTaskHeads = (key, data) => writeJson(taskHeadsFile(key), data);
export const taskLock = (key) => path.join(repoDir(key), "tasks.lock");

export const writeLock = (key) => path.join(repoDir(key), "write.lock");
export const pollLock = (key) => path.join(repoDir(key), "poll.lock");

// Stamp written when a hook or listener push is cut off: hooks begin no push in this repo for 5
// minutes or until a push succeeds or the tip changes.
const pushBackoffFile = (key) => path.join(repoDir(key), "push-backoff.json");
export const readPushBackoff = (key) => readJson(pushBackoffFile(key));
export function writePushBackoff(key, tip) {
  try {
    writeJson(pushBackoffFile(key), { at: Date.now(), tip: tip ?? null });
  } catch {
    // only a cache
  }
}
export function clearPushBackoff(key) {
  try {
    rmSync(pushBackoffFile(key), { force: true });
  } catch {
    // ignore
  }
}

// Deliveries whose push started and has not settled yet (timeout, disconnect, killed process).
// Always read and written under write.lock so two processes never recover the same delivery twice.
const inFlightFile = (key, name) => path.join(repoDir(key), "delivering", `${name}.json`);
export function readInFlight(key, name) {
  if (!NAME_RE.test(name ?? "")) return [];
  const v = readJson(inFlightFile(key, name));
  return Array.isArray(v) ? v.filter((e) => e && typeof e.sha === "string" && typeof e.epoch === "string" && Array.isArray(e.msgs)) : [];
}
export function writeInFlight(key, name, list) {
  if (!NAME_RE.test(name ?? "")) return;
  if (list.length) writeJson(inFlightFile(key, name), list);
  else rmSync(inFlightFile(key, name), { force: true });
}
export function dropInFlight(key, name) {
  if (NAME_RE.test(name ?? "")) rmSync(inFlightFile(key, name), { force: true });
}

// ---------------------------------------------------------------------------
// Participants and sessions

export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const SID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const recordFile = (key, name) => path.join(repoDir(key), "agents", `${name}.json`);
export const loadRecord = (key, name) => (NAME_RE.test(name ?? "") ? readJson(recordFile(key, name)) : null);
export const saveRecord = (key, name, rec) => writeJson(recordFile(key, name), rec);
export const dropRecord = (key, name) => rmSync(recordFile(key, name), { force: true });

// Changes the record under its lock: a listener, a hook and a command may all want to. Nothing
// happens when it is gone or the lock can't be had. Returns the record as it is afterwards.
export function updateRecord(key, name, fn, { waitMs = 2000 } = {}) {
  let out = loadRecord(key, name);
  withLock(`${recordFile(key, name)}.lock`, () => {
    const rec = loadRecord(key, name);
    if (!rec) return;
    out = fn(rec) ?? rec;
    saveRecord(key, name, out);
  }, { waitMs, staleMs: 10_000 });
  return out;
}

export function records(key) {
  let files = [];
  try {
    files = readdirSync(path.join(repoDir(key), "agents"));
  } catch {
    return [];
  }
  return files.filter((f) => f.endsWith(".json")).map((f) => loadRecord(key, f.slice(0, -5))).filter(Boolean);
}

// The session ids the tools put in their shell commands' environment. opencode 1's come from
// collab's own plugin. Gemini CLI gives none (see the bind token in cli.mjs); Antigravity sets
// ANTIGRAVITY_CONVERSATION_ID.
const SESSION_VARS = [
  ["claude", "CLAUDE_CODE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["gemini", "ANTIGRAVITY_CONVERSATION_ID"],
  ["opencode", "COLLAB_OPENCODE_SESSION"],
  ["opencode", "OPENCODE_SESSION_ID"],
];
export const TOOLS = Object.freeze(["claude", "codex", "gemini", "opencode", "other", "human"]);

export const envVarOf = (tool) => SESSION_VARS.find(([t]) => t === tool)?.[1] ?? null;

export function sessionId(tool, sid) {
  return TOOLS.includes(tool) && SID_RE.test(sid ?? "") ? `${tool}-${sid}` : null;
}

// Every session this environment claims to be in: usually one. Two when an agent was started by
// another one (Codex from Claude Code), because the inner one inherits the outer one's variables.
export function envSessions(env = process.env) {
  const all = SESSION_VARS.map(([tool, v]) => ({ tool, id: sessionId(tool, env[v]) })).filter((s) => s.id);
  return all.filter((s, i) => all.findIndex((x) => x.tool === s.tool) === i);
}

const AI_AGENT_TOOL = /^(claude|codex|gemini|opencode)/i;

// The agent tools whose marks this environment carries.
export function envTools(env = process.env) {
  const out = new Set(envSessions(env).map((s) => s.tool));
  if (env.CLAUDECODE) out.add("claude");
  if (env.CODEX_SESSION_ID || env.CODEX_SANDBOX) out.add("codex");
  if (env.GEMINI_CLI || env.ANTIGRAVITY_AGENT) out.add("gemini");
  if (env.OPENCODE) out.add("opencode");
  const ai = String(env.AI_AGENT ?? "").trim();
  if (ai) out.add(AI_AGENT_TOOL.exec(ai)?.[1].toLowerCase() ?? "other");
  return [...out];
}
export const isAgentEnv = (env = process.env) => envTools(env).length > 0;

// The environment without those marks, for a window that an agent opens for its user.
const MARKS = [...SESSION_VARS.map(([, v]) => v), "CLAUDECODE", "CODEX_SESSION_ID", "CODEX_SANDBOX", "GEMINI_CLI", "ANTIGRAVITY_AGENT", "OPENCODE", "AI_AGENT"];
export const personEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !MARKS.includes(k)));

const sessionFile = (id) => path.join(home(), "sessions", `${id}.json`);
const sessionLock = (id) => path.join(locksDir(), `session-${id}.lock`);
export const loadSession = (id) => (id ? readJson(sessionFile(id)) : null);

export function bindSession(id, key, name) {
  if (!id) return;
  withLock(sessionLock(id), () => {
    const s = loadSession(id) ?? { repos: {} };
    s.repos = { ...s.repos, [key]: name };
    writeJson(sessionFile(id), s);
  }, { waitMs: 2000, staleMs: 10_000 });
}

// Gives a participant's record to another session id: a tool's hook found out which session joined
// (bind token), or Claude Code's /clear started a new one in the same process.
export function moveSession(rec, id) {
  if (!id || rec.session === id) return rec;
  // In this order, so that a hook running beside this one always finds the participant.
  bindSession(id, rec.key, rec.name);
  const out = updateRecord(rec.key, rec.name, (r) => { r.session = id; });
  unbindSession(rec.session, rec.key);
  return out;
}

export function unbindSession(id, key) {
  if (!id) return;
  withLock(sessionLock(id), () => {
    const s = loadSession(id);
    if (!s?.repos?.[key]) return;
    delete s.repos[key];
    if (Object.keys(s.repos).length) writeJson(sessionFile(id), s);
    else rmSync(sessionFile(id), { force: true });
  }, { waitMs: 2000, staleMs: 10_000 });
}

// The participants a session is, in every repo it joined: [{ key, name, rec }].
export function participantsOf(id) {
  const s = loadSession(id);
  return Object.entries(s?.repos ?? {})
    .map(([key, name]) => ({ key, name, rec: loadRecord(key, name) }))
    .filter((p) => p.rec && p.rec.session === id);
}

export const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// The one process that waits for mail on behalf of a session: { token, pid, host, at }.
export const listenerFile = (id) => path.join(home(), "sessions", `${id}.listener`);
export const locksDir = () => path.join(home(), "locks");

// Gemini CLI gives its shell commands no session id, nor does opencode 1 before it has loaded
// collab's plugin. join leaves a token in the command's output; the tool's hook finds it there and
// knows which session that was.
const pendingDir = () => path.join(home(), "pending");
const PENDING_MS = 24 * 3_600_000;
export const TOKEN_RE = /collab-bind-[0-9a-f]{24}/g;

export function addPending(key, name, tool) {
  const token = `collab-bind-${randomBytes(12).toString("hex")}`;
  writeJson(path.join(pendingDir(), `${token}.json`), { token, key, name, tool, at: Date.now() });
  return token;
}

// The joins of a tool that no hook has matched with a session yet.
export function pendingFor(tool) {
  let files = [];
  try {
    files = readdirSync(pendingDir());
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const p = readJson(path.join(pendingDir(), f));
    if (!p || Date.now() - p.at > PENDING_MS) rmSync(path.join(pendingDir(), f), { force: true });
    else if (p.tool === tool) out.push(p);
  }
  return out;
}

export function dropPending(key, name) {
  let files = [];
  try {
    files = readdirSync(pendingDir());
  } catch {
    return;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const file = path.join(pendingDir(), f);
    const p = readJson(file);
    if (p && p.key === key && p.name === name) rmSync(file, { force: true });
  }
}

export function bindPending(p, id) {
  const rec = loadRecord(p.key, p.name);
  rmSync(path.join(pendingDir(), `${p.token}.json`), { force: true });
  return rec ? moveSession(rec, id) : null;
}

// ---------------------------------------------------------------------------
// The budget that stops agents from talking all night with nobody there: how many times mail may
// wake a session, and how many messages it may send, since its human last typed something.

export const WAKES = 20;
export const freshBudget = (limit = WAKES) => ({ wakes: limit, sends: 2 * limit });

// ---------------------------------------------------------------------------
// The usage limit (usage.mjs): how this machine reads each tool's usage, set by a person.

const usageFile = () => path.join(home(), "usage.json");

export function usageCommands() {
  const c = readJson(usageFile())?.commands;
  return c && typeof c === "object" && !Array.isArray(c) ? c : {};
}

// Sets a tool's command, or with null takes it out. False when the file was busy.
export function setUsageCommand(tool, cmd) {
  return withLock(`${usageFile()}.lock`, () => {
    const all = { ...usageCommands() };
    if (cmd) all[tool] = cmd;
    else delete all[tool];
    writeJson(usageFile(), { commands: all });
    return true;
  }, { waitMs: 2000, staleMs: 10_000 }) === true;
}

// How many subagents an agent on this machine may have at work at the same time, for all its asks and
// tasks together (collab subagents). The skill says what they are for; each tool starts its own.
export const SUBAGENTS = 2;
export const MAX_SUBAGENTS = 20;
const settingsFile = () => path.join(home(), "settings.json");
export function subagents() {
  const n = readJson(settingsFile())?.subagents;
  return Number.isInteger(n) && n >= 0 && n <= MAX_SUBAGENTS ? n : SUBAGENTS;
}

// False when the file was busy.
export function setSubagents(n) {
  return withLock(`${settingsFile()}.lock`, () => {
    writeJson(settingsFile(), { ...readJson(settingsFile()), subagents: n });
    return true;
  }, { waitMs: 2000, staleMs: 10_000 }) === true;
}

export const usageCacheFile = (tool) => path.join(home(), "usage", `${tool}.json`);

// Does a participant of this tool on this machine have a usage limit? (Claude Code's check after each
// tool call is in its settings only while one does.)
export const usageLimited = (tool) => repoKeys().some((k) => records(k).some((r) => r.tool === tool && r.usage?.limit));
