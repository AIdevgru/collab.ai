// The usage limit: an agent that has used N% of its model usage passes the asks it holds on to other
// agents (inbox.pass) while it still has usage left to say where it got to. A person sets N for one
// participant on this machine (collab usage-limit); it is off unless set.
//
// Where the number comes from:
// - a command for the participant's tool (collab usage-source, ~/.collab/usage.json; COLLAB_USAGE_CMD
//   in tests) that prints a number, or JSON { "pct": 82, "resetsAt": "<ISO>" }. Its reading is kept for
//   2 minutes in ~/.collab/usage/<tool>.json, 30 s near the limit. A command that fails is unknown, and
//   nothing else is tried.
// - with no command, for Claude Code: the reading that usage-handoff keeps (usage-cache.json). collab
//   only reads that file. It never runs usage-handoff, whose check asks the usage service and writes
//   state of its own, and it never reads Claude's login.
// Unknown (null) never passes or pauses anything.
//
// The participant's record keeps `usage`: the setting { limit, to? }, then what the readings found
// { over, overAt, resetsAt, toldAt, toldReset, activeAt }.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { iso } from "./clock.mjs";
import * as inbox from "./inbox.mjs";
import { FRAME } from "./inbox.mjs";
import { readJson, updateRecord, usageCacheFile, usageCommands, writeJson } from "./machine.mjs";
import { bestEffort, command, look, setOpen, setPaused } from "./mail.mjs";
import * as store from "./store.mjs";
import { heldBy, short } from "./tasks.mjs";

export const CMD_MS = 5000; // a usage command gets this long
const OWN_MS = 2 * 60_000; // a command's reading is kept this long ...
const NEAR_MS = 30_000; // ... and this long within NEAR points of the limit
const NEAR = 5;
const FRESH_MS = 10 * 60_000; // a usage-handoff window without a reset time counts this long
export const PASS_AFTER_MS = 10 * 60_000; // told, and no sign of work since: the listener passes the asks
const ACTIVE_MS = 60_000;
const MARKS = ["over", "overAt", "resetsAt", "toldAt", "toldReset", "activeAt"];

export const handoffHome = (env = process.env) => env.USAGE_HANDOFF_HOME || path.join(homedir(), ".claude", "usage-handoff");

// ---------------------------------------------------------------------------
// Reading

const pctOf = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);

function resetOf(v) {
  const t = typeof v === "number" ? v : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN;
  const d = new Date(Number.isFinite(t) ? t : NaN);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// What a usage command printed: { pct, resetsAt }, or null when it isn't a reading.
export function parseReading(text) {
  const t = String(text ?? "").trim();
  const bare = /^(\d{1,3}(?:\.\d+)?)\s*%?$/.exec(t);
  if (bare) {
    const pct = pctOf(Number(bare[1]));
    return pct === null ? null : { pct, resetsAt: null };
  }
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    return null;
  }
  const pct = pctOf(j?.pct);
  return pct === null ? null : { pct, resetsAt: resetOf(j.resetsAt) };
}

// usage-handoff's reading (its usage-cache.json: { at, windows: [{ name, pct, resetsAt (ms) }] }): the
// fullest window that hasn't reset. Usage only rises inside a window, so an old reading still holds
// as a floor until its window resets; a window without a reset time counts only while it is fresh.
export function fromHandoffCache(cache, now) {
  if (!Array.isArray(cache?.windows) || !Number.isFinite(cache.at)) return null;
  const fresh = Math.abs(now - cache.at) <= FRESH_MS;
  let top = null;
  for (const w of cache.windows) {
    if (typeof w?.pct !== "number" || !Number.isFinite(w.pct) || w.pct < 0) continue;
    const reset = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : w.resetsAt;
    if (Number.isFinite(reset) ? reset <= now : !fresh) continue;
    if (!top || w.pct > top.pct) top = { pct: Math.min(100, w.pct), resetsAt: Number.isFinite(reset) ? resetOf(reset) : null };
  }
  return top && { ...top, source: "usage-handoff" };
}

// What a usage command prints, or null when it fails or takes too long. It is a command line that a
// person wrote, so it runs in a shell; nothing of the inbox goes into it.
export function runCommand(cmd, timeoutMs) {
  const r = spawnSync(cmd, { shell: true, encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024, killSignal: "SIGKILL" });
  return r.error || r.status !== 0 ? null : r.stdout;
}

const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function fromCommand(rec, cmd, { now, timeoutMs, run }) {
  const file = usageCacheFile(rec.tool);
  const id = hash(cmd);
  const c = readJson(file);
  if (c?.cmd === id && Number.isFinite(c.at)) {
    const pct = pctOf(c.pct);
    const age = now - c.at;
    if (age >= 0 && age < (pct !== null && pct >= rec.usage.limit - NEAR ? NEAR_MS : OWN_MS)) {
      return pct === null ? null : { pct, resetsAt: resetOf(c.resetsAt), source: "command" };
    }
  }
  if (!(timeoutMs >= 500)) return null;
  let r = null;
  try {
    r = parseReading(run(cmd, timeoutMs));
  } catch {
    r = null;
  }
  // A failure is kept too, so a broken command isn't run on every hook.
  bestEffort(() => writeJson(file, { at: now, cmd: id, pct: r?.pct ?? null, resetsAt: r?.resetsAt ?? null }));
  return r && { ...r, source: "command" };
}

function ownCommand(tool) {
  const own = usageCommands();
  return Object.hasOwn(own, tool) ? own[tool] : null;
}

// How much of its usage the participant has used: { pct, resetsAt, source }, or null when that isn't
// known. Without a limit set it reads nothing at all. It never throws.
export function readUsage(rec, { env = process.env, now = Date.parse(iso()), timeoutMs = CMD_MS, run = runCommand } = {}) {
  try {
    if (!rec?.usage?.limit) return null;
    const cmd = env.COLLAB_USAGE_CMD || ownCommand(rec.tool);
    if (typeof cmd === "string" && cmd.trim()) return fromCommand(rec, cmd, { now, timeoutMs, run });
    if (rec.tool !== "claude") return null;
    return fromHandoffCache(readJson(path.join(handoffHome(env), "usage-cache.json")), now);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// What follows from a reading

// Over its limit, as the last reading found: nothing wakes it, and its mail stays new.
export const limited = (rec) => Boolean(rec?.usage?.over);

// The asks it works on: picked up, not answered yet.
export const working = (st, name) => inbox.boxOf(st, name).filter((m) => m.kind === "ask" && m.box === "open");

const keep = (rec, fn) => updateRecord(rec.key, rec.name, (r) => { if (r.usage?.limit) fn(r.usage); }) ?? rec;

// Forgets what the readings found, keeping the setting.
export const clearMarks = (rec) => keep(rec, (u) => { for (const k of MARKS) delete u[k]; });

// The same limit window: a reset time read twice may differ by a little.
const sameReset = (a, b) => (a ?? null) === (b ?? null) || (Boolean(a) && Boolean(b) && Math.abs(Date.parse(a) - Date.parse(b)) < FRESH_MS);
const told = (u, reading) => Boolean(u?.toldAt) && sameReset(u.toldReset, reading.resetsAt);

// What an agent over its limit is told, once for each limit window.
export function usageLine(rec, reading, asks, held = []) {
  const head = `${FRAME} You have used ${Math.floor(reading.pct)}% of your usage (your limit here is ${rec.usage.limit}%). Stop working on your ${asks.length ? "asks" : "task"} now: commit and push your branch, then`;
  const back = held.length ? `put ${held.map(short).join(", ")} back into the task queue with what is done and what is left: ${command(rec)} task release ${short(held[0])} --body "..."` : "";
  if (!asks.length) return `${head} ${back}`;
  const list = asks.slice(0, inbox.LISTED).map((m) => `#${m.n}`).join(", ");
  const more = asks.length > inbox.LISTED ? ` and ${asks.length - inbox.LISTED} more` : "";
  return `${head} pass each on with what is done and what is left: ${command(rec)} pass ${asks[0].n} --body "...". Asks: ${list}${more}.${back ? ` And ${back}` : ""}`;
}

// The note of an ask the listener passes on for an agent that couldn't.
const standardNote = (name) => (m) => `${name} reached its usage limit before it could write notes. It picked this up at ${m.pickedAt ? `${m.pickedAt.slice(0, 16).replace("T", " ")} UTC` : "a time it didn't record"}; look for a branch of its first.`;

// What a reading means for a participant, with the inbox as st. Over the limit, its card says so (so
// nobody sends it more), and an agent that works on asks is told once for each limit window. mode
// "listen" (the listener, where no turn may come): told, and no sign of work for PASS_AFTER_MS, the
// listener passes the asks itself. Under the limit again (its window reset), the card is back. push:
// may this write to the inbox now. Returns { text, rec, passed }.
export function usageStep(ctx, rec, st, { reading, mode = "tell", now = iso(), push = true, budgetMs = 15_000, lockWaitMs = 2000, recordPushCutOff = false }) {
  const out = { text: "", rec, passed: [] };
  if (!reading || !rec?.usage?.limit) return out;
  const card = st.agents.get(rec.name);
  const paused = Boolean(card?.pausedAt) && card.pausedWhy === "usage";
  const opts = { budgetMs, lockWaitMs, recordPushCutOff };
  if (reading.pct < rec.usage.limit) {
    // The marks go once the card is back, so a card that couldn't be written now is tried again.
    if (paused && !(push && setPaused(ctx, rec, false, opts))) return out;
    if (MARKS.some((k) => rec.usage[k] !== undefined)) out.rec = clearMarks(rec);
    return out;
  }
  const reset = reading.resetsAt ?? null;
  if (!rec.usage.over || !sameReset(rec.usage.resetsAt, reset)) out.rec = keep(rec, (u) => { u.over = true; u.overAt ??= now; u.resetsAt = reset; });
  if (push && card && (!paused || !sameReset(card.pausedUntil, reset))) setPaused(ctx, out.rec, true, { ...opts, why: "usage", until: reset });
  const asks = working(st, rec.name);
  const held = heldBy(st, rec.name);
  if (!asks.length && !held.length) return out;
  const u = out.rec.usage ?? rec.usage;
  if (!told(u, reading)) {
    out.rec = keep(out.rec, (x) => { x.toldAt = now; x.toldReset = reset; });
    out.text = usageLine(out.rec, reading, asks, held);
    return out;
  }
  // A task that isn't put back goes to somebody else like any other that went quiet (tasks.mjs).
  if (mode !== "listen" || !push || !asks.length) return out;
  const last = Math.max(...[u.toldAt, u.activeAt, out.rec.hookAt].map((t) => Date.parse(t ?? "")).filter(Number.isFinite));
  if (!(Date.parse(now) - last >= PASS_AFTER_MS)) return out;
  // On any failure the asks stay where they are, for the next look.
  const r = bestEffort(() => store.write(ctx, (files) => inbox.pass(files, {
    from: rec.name, epoch: rec.epoch, now, ns: working(inbox.state(files), rec.name).map((m) => m.n),
    prefer: rec.usage.to ?? null, body: standardNote(rec.name), why: "usage", until: reset,
  }), opts), null);
  if (!r) return out;
  out.passed = r.passed;
  setOpen(out.rec, r.open);
  return out;
}

// usageStep with a reading of its own, for a hook or a command. open() gives the clone's store, st
// the inbox when the caller has it (else this looks). Without a limit set it costs nothing. Under
// the limit with nothing to undo, it doesn't look at the inbox; over it, in a turn, at most once a
// minute, and not at all once told: each of those hooks only notes that the agent is still at work.
// canPush(seen): may this write to the inbox now. Never throws.
export function usageCheck(rec, { open, env = process.env, deadline = Date.now() + 15_000, mode = "tell", st = null, canPush = () => true, lockWaitMs = 2000, recordPushCutOff = false, run } = {}) {
  const none = { text: "", rec, passed: [] };
  try {
    if (!rec?.usage?.limit) return none;
    const left = () => Math.max(0, deadline - Date.now());
    const now = iso();
    const u = rec.usage;
    let reading = readUsage(rec, { env, now: Date.parse(now), timeoutMs: Math.min(CMD_MS, left() - 1000), ...(run ? { run } : {}) });
    // Unknown now, but the window it was over in has reset since: it is under the limit again.
    if (!reading && u.over && Date.parse(u.resetsAt ?? "") <= Date.parse(now)) reading = { pct: 0, resetsAt: null, source: "reset" };
    if (!reading) return none;
    const over = reading.pct >= u.limit;
    if (!over && !MARKS.some((k) => u[k] !== undefined)) return none;
    if (over && mode === "tell" && u.over && sameReset(u.resetsAt, reading.resetsAt)) {
      // A sign that the agent is still at work: the listener doesn't pass its asks meanwhile.
      if (Date.parse(now) - Date.parse(u.activeAt ?? "") < ACTIVE_MS) return none;
      const r = keep(rec, (x) => { x.activeAt = now; });
      if (told(u, reading)) return { ...none, rec: r };
    }
    let seen = st ? { st, tip: undefined, error: null } : null;
    const ctx = open?.();
    if (!ctx) return none;
    if (!seen) {
      if (left() < 1000) return none;
      seen = look(ctx, { maxAgeMs: 60_000, timeout: left() });
    }
    if (!seen?.st) return none;
    return usageStep(ctx, rec, seen.st, { reading, mode, now, push: canPush(seen), budgetMs: left(), lockWaitMs: Math.min(lockWaitMs, left()), recordPushCutOff });
  } catch {
    return none;
  }
}
