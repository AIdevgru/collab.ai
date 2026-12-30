// What the tools' hooks run: collab hook <tool> <event>, with the tool's JSON on stdin.
//
//   start   a session starts, or goes on after /clear, compaction or a resume
//   prompt  the user sent a prompt (or a wake-up did): what is waiting goes along with it
//   stop    a turn ended: if something wants an answer, the turn goes on with it
//   listen  wait in the background until something wants an answer, then wake the session
//   idle    Codex: the same, in a process of its own that the stop hook starts; it wakes the
//           idle session with `codex queue`
//   bind    opencode found a join's token in a command's output
//   tool    Claude Code, after each tool call, only while a participant has a usage limit (usage.mjs)
//
// Listening doesn't end while the session lives. A listener that would outlast its tool's timeout
// renews itself first: one short turn every 20 days, or every day while a session still runs an
// older hook entry. Gemini CLI can't be woken from outside, so its stop hook holds the turn open and
// listens. The user stops the turn with Esc, and their next prompt ends a hold that is still running.
//
// Hooks run on every prompt of every session on this machine, so:
// - In a session that hasn't joined they read one small file and stop.
// - Whatever goes wrong, they print nothing and exit 0: a tool must never be blocked by collab. The
//   one exit 2 is the Claude Code listener's, which is how it wakes the session.
// - The network has a small time budget in them, and a claim that doesn't fit into it is left for
//   the next chance.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import path from "node:path";
import { iso } from "./clock.mjs";
import { isCollabError } from "./errors.mjs";
import * as inbox from "./inbox.mjs";
import { FRAME } from "./inbox.mjs";
import { BEAT_MS as HEARTBEAT_MS, TOLD_MS, codexAutomation, codexHowTo, held, heldText, isBeat } from "./heartbeat.mjs";
import { OLD_LISTEN_MS, TIMEOUT_VAR, grownAt, listenTimeoutMs } from "./hookinstall.mjs";
import { alive, bindPending, clearPushBackoff, freshBudget, home as collabHome, launcher, listenerFile, loadRecord, locksDir, moveSession, participantsOf, pendingFor, readInFlight, readJson, readPushBackoff, readSummary, readTip, records, repoKeys, sessionId, updateRecord, withLock, writeJson, writeTip } from "./machine.mjs";
import { ROOM, bestEffort, command, deliver, inUsersVoice, look, overdueText, pointer, recover, refresh, setOpen, setPaused, standing } from "./mail.mjs";
import { ancestor, chain, startedAt } from "./procs.mjs";
import * as status from "./status.mjs";
import * as store from "./store.mjs";
import { taskReminder, waiting as waitingTasks } from "./tasks.mjs";
import { watch } from "./taskwatch.mjs";
import { limited, usageCheck } from "./usage.mjs";

const PROMPT_MS = 12_000; // prompt hooks have 15 s; all repos together share this deadline
const PROMPT_LOOK_MS = 6_000; // prompt ls-remote gets at most 6 s; if it answers, the rest may use 12 s
const STOP_MS = 15_000; // stop hooks have 30 s
const HOOK_LOCK_WAIT_MS = 2_000; // hooks wait at most 2 s for write.lock; messages stay new
const DELIVER_MIN_MS = 3000; // don't begin a delivery with less than this left
const OLD_MS = 60_000; // a prompt looks at the remote only when nobody has for this long
const FAST_POLL_MS = 5000;
const SLOW_POLL_MS = 15_000;
const QUIET_MS = 10 * 60_000; // nothing moved for this long: poll slower
const BEAT_MS = 5000;
const DEAD_MS = 30_000; // a listener without a heartbeat for this long is gone
const WOKE_MS = 3_600_000; // a listener file left by done() (pid: null) holds /clear for an hour
const FAIL_MS = 30_000; // after a failed delivery, wait this long (or for a new tip)
const PUSH_BACKOFF_MS = 5 * 60_000; // after a hook/listener push is cut off, hooks skip pushes for 5 min
const TIMERS_MS = 60_000;
const SUMMARY_MS = 10 * 60_000; // how often the listener brings the status line's summary of the asks up to date
const RENEW_MS = 10 * 60_000; // a listener renews itself this long before its tool's timeout would end it
const HOLD_MIN_MS = 5 * 60_000; // Gemini CLI: a turn is held open only when its hook may run this long
const TOOL_MS = 10_000; // Claude Code's check after a tool call: its entry has 15 s
const USAGE_MS = 5 * 60_000; // how often a listener reads the usage of a participant with a usage limit
const summaryOld = (key) => !(Date.parse(iso()) - Date.parse(readSummary(key)?.at) < SUMMARY_MS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const elapsed = (at) => {
  const d = Date.now() - at;
  return d < 0 ? Infinity : d;
};

// After a push started by a hook or listener is cut off, hooks begin no push in that repo for
// 5 minutes or until a push works (store.write clears the stamp) or the tip changes.
function pushBlocked(key, tip = readTip(key)?.tip) {
  const b = readPushBackoff(key);
  if (!b) return false;
  if (elapsed(b.at) >= PUSH_BACKOFF_MS) return false;
  if (tip !== undefined && tip !== b.tip) {
    clearPushBackoff(key);
    return false;
  }
  return true;
}

const recentError = (t) => Boolean(t?.error) && elapsed(t.at) < store.ERROR_MS;
const canHookPush = (key, tip, lookError = recentError(readTip(key))) => !lookError && !pushBlocked(key, tip);

// ---------------------------------------------------------------------------

// The session's participants: the ones it joined as, after taking over what is its own but carries
// another session id (see moveSession).
function mine(tool, input, host) {
  const id = sessionId(tool, input.session_id);
  if (!id) return { id: null, list: [] };
  adopt(tool, id, input, host);
  return { id, list: participantsOf(id) };
}

function adopt(tool, id, input, host) {
  // /clear: the same Claude Code process goes on under a new session id. A pid alone doesn't say
  // that it is the same one, because pids are used again; the old session's listener, which was
  // alive in it a moment ago, does.
  if (tool === "claude" && input.source === "clear") {
    for (const key of repoKeys()) {
      for (const rec of records(key)) if (rec.tool === "claude" && rec.session && rec.session !== id && listened(rec.session, host)) moveSession(rec, id);
    }
  }
  const waiting = pendingFor(tool);
  if (!waiting.length) return;
  const text = `${input.bind_text ?? ""}${input.prompt_response ?? ""}${tail(input.transcript_path)}`;
  for (const p of waiting) if (text.includes(p.token)) bindPending(p, id);
}

function listened(id, host) {
  const l = readJson(listenerFile(id));
  const age = l ? Date.now() - l.at : -1;
  return l?.host === host && age >= 0 && age < (l.pid === null ? WOKE_MS : DEAD_MS);
}

// The end of a file: transcripts grow large, and the join is recent.
function tail(file, max = 4 * 1024 * 1024) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return "";
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, max));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

// Did a person type this prompt? Mail that woke the session comes back as one too, and must not
// refill the budget it was paid from.
export function typed(prompt) {
  const t = String(prompt ?? "").trimStart();
  return !t.includes(FRAME) && !t.startsWith("<task-notification>") && !t.startsWith("[SYSTEM NOTIFICATION");
}

const tryOpen = (rec) => {
  try {
    return store.open(rec.clone);
  } catch {
    return null; // the clone is gone
  }
};

const remaining = (deadline) => Math.max(0, deadline - Date.now());
// The print is over, so a hook's time may be too: all the handles together wait this long for the
// write lock. What can't be settled is shown again at the next look.
const SETTLE_MS = 1000;
const eachHandle = (list, fn) => { const end = Date.now() + SETTLE_MS; for (const h of list) fn(h, Math.max(0, end - Date.now())); };
const settleAll = (list) => eachHandle(list, (h, ms) => h.settle?.(ms));
const releaseAll = (list) => eachHandle(list, (h, ms) => h.release?.(ms));

// One participant's part of a prompt or stop hook: what to tell the agent, or "". With beat (a
// heartbeat's prompt), asks it still holds are named as such.
function check(p, { only, maxAgeMs, deadline, pollTimeout, remind, room, state = null, pending = null, beat = false }) {
  const { rec } = p;
  const left = () => remaining(deadline);
  if (left() < 500) return "";
  const ctx = tryOpen(rec);
  if (!ctx) return "";
  const hasPending = readInFlight(rec.key, rec.name).length > 0;
  const seen = look(ctx, { maxAgeMs: hasPending ? 0 : maxAgeMs, timeout: left(), pollTimeout });
  if (!seen) {
    if (state) state.lookFailed = true;
    return "";
  }
  if (state) {
    state.tip = seen.tip;
    if (seen.error) state.lookFailed = true;
  }
  const remStand = left();
  let { st, out } = standing(ctx, rec, seen.st, { timeout: remStand, offline: Boolean(seen.error) || remStand < 500 });
  if (!st) return out ?? "";
  let box = inbox.boxOf(st, rec.name);
  const parts = [];
  const shown = new Set();
  const usersVoice = inUsersVoice(rec.tool);
  const recov = recover(ctx, rec, seen.tip, st, { only, room: usersVoice ? null : room, maxRoom: ROOM, lockWaitMs: Math.min(HOOK_LOCK_WAIT_MS, left()), usersVoice });
  if (recov.lockBusy && state) state.lockBusy = true;
  if (!usersVoice && recov.text) {
    parts.push(recov.text);
    pending?.push(recov);
    for (const m of recov.got) shown.add(m.n);
    if (state) state.recovered = true;
  } else {
    const fresh = box.filter((m) => m.box === "new");
    const combined = usersVoice ? [...recov.msgs] : fresh;
    if (usersVoice) {
      const ids = new Set(combined.map((m) => m.n));
      for (const m of fresh) if (!ids.has(m.n)) combined.push(m);
    }
    const hasMail = only === "waking" ? combined.some(inbox.wakes) : combined.length > 0;
    if (hasMail) {
      if (usersVoice) {
        const h = hand(ctx, rec, combined, { only, room });
        if (h.text) parts.push(h.text);
      } else if (canHookPush(rec.key, seen.tip, seen.error) && !state?.lockBusy && left() >= DELIVER_MIN_MS) {
        try {
          const h = hand(ctx, rec, fresh, { only, budgetMs: left(), minPushMs: DELIVER_MIN_MS, lockWaitMs: HOOK_LOCK_WAIT_MS, room, recordPushCutOff: true });
          if (h.st) {
            st = h.st;
            box = inbox.boxOf(st, rec.name);
          }
          if (h.text) {
            parts.push(h.text);
            pending?.push(h);
            for (const m of h.got ?? []) shown.add(m.n);
          } else if (h.tip && readInFlight(rec.key, rec.name).length) {
            const post = recover(ctx, rec, h.tip, st, { only, room, maxRoom: ROOM, lockWaitMs: Math.min(HOOK_LOCK_WAIT_MS, left()) });
            if (post.text) {
              parts.push(post.text);
              pending?.push(post);
              for (const m of post.got) shown.add(m.n);
            }
          }
        } catch (e) {
          if (!isCollabError(e)) throw e;
          if (e.details?.lockBusy && state) state.lockBusy = true;
        }
      }
    } else if (remind && canHookPush(rec.key, seen.tip, seen.error) && !state?.lockBusy && left() >= DELIVER_MIN_MS) {
      refresh(ctx, rec, st, { budgetMs: left(), lockWaitMs: Math.min(HOOK_LOCK_WAIT_MS, left()), recordPushCutOff: true });
    }
  }
  const subjects = !usersVoice;
  const due = overdueText(rec, st, { subjects });
  if (due) parts.push(due);
  if (beat) {
    const asks = held(st, rec.name, rec).filter((m) => !shown.has(m.n));
    if (asks.length) {
      parts.push(heldText(rec, asks, iso(), { subjects }));
      for (const m of asks) shown.add(m.n);
    }
  }
  // Something to act on (not only the reminder of what is open): what a heartbeat pays a wake-up for.
  if (state) state.woke = parts.length > 0;
  if (remind) {
    const line = bestEffort(() => inbox.openLine(box.filter((m) => !shown.has(m.n)), iso(), { subjects }), "");
    if (line) parts.push(`${FRAME} ${line}. To read one again: ${command(rec)} show N`);
    const queue = bestEffort(() => queueLine(rec, st, { subjects }), "");
    if (queue) parts.push(`${FRAME} ${queue}`);
  }
  if (!parts.length) setOpen(rec, box.filter((m) => m.box === "open").length);
  if (state) state.st = st;
  return parts.join("\n\n");
}

// What a prompt says about the task queue: the task this participant holds, and, once for each, that
// new ones wait.
function queueLine(rec, st, { subjects }) {
  const ids = waitingTasks(st).map((t) => t.id);
  const told = new Set(rec.toldTasks ?? []);
  const news = ids.filter((id) => !told.has(id));
  if (news.length || told.size !== ids.length) updateRecord(rec.key, rec.name, (r) => { r.toldTasks = ids; });
  return taskReminder(st, rec.name, { news, cmd: command(rec), subjects, now: iso() });
}

// The usage limit in a turn (usage.mjs): what a reading means, in collab's own words. Without a
// limit set it does nothing at all.
function usageNow(p, deadline, { st = null, canPush = () => true } = {}) {
  if (!p.rec.usage?.limit) return "";
  const u = usageCheck(p.rec, {
    open: () => tryOpen(p.rec), deadline, st, lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true,
    canPush: (seen) => canPush(seen) && canHookPush(p.rec.key, seen.tip, seen.error) && remaining(deadline) >= DELIVER_MIN_MS,
  });
  p.rec = u.rec ?? p.rec;
  return u.text;
}

// Claude Code, after each tool call, while a participant has a usage limit (the launcher already
// stopped where none has): a long turn would otherwise run past the limit before it ends.
function onTool(tool, input) {
  const deadline = Date.now() + TOOL_MS;
  const id = sessionId(tool, input.session_id);
  if (!id) return "";
  return each(participantsOf(id).filter((p) => p.rec.usage?.limit), (p) => usageNow(p, deadline));
}

// What to say about new messages: the messages themselves, taking delivery of them, or, where a hook
// speaks in the user's voice, that they are there. At the end of a turn it says so once per message,
// or an agent that doesn't read them would never stop.
//
// room.left is what the session's participants (one per repo) may still say, all together. Little
// left: the others' messages stay new, for the next chance.
function hand(ctx, rec, fresh, { only, budgetMs, minPushMs, lockWaitMs, room, recordPushCutOff = false }) {
  if (!inUsersVoice(rec.tool)) {
    if (room.left < ROOM / 4) return { text: "", st: null, tip: null, got: [], settle: null, release: null };
    const r = deliver(ctx, rec, { room: room.left, maxRoom: ROOM, only, budgetMs, minPushMs, lockWaitMs, recordPushCutOff });
    room.left -= r.text.length;
    return { text: r.text, st: r.st, tip: r.tip, got: r.got, settle: r.settle, release: r.release };
  }
  const keepIds = new Set(fresh.map((m) => m.n));
  for (const e of readInFlight(rec.key, rec.name)) {
    for (const m of e.msgs ?? []) keepIds.add(m.n);
  }
  let news = [];
  updateRecord(rec.key, rec.name, (r) => {
    const seen = new Set((r.pointed ?? []).filter((n) => keepIds.has(n)));
    news = only === "waking" ? fresh.filter((m) => inbox.wakes(m) && !seen.has(m.n)) : fresh;
    for (const m of news) seen.add(m.n);
    r.pointed = [...seen];
  });
  return { text: news.length ? pointer(rec, news) : "", st: null, tip: null, got: [], settle: null, release: null };
}

// Runs fn for each participant; one that fails must not silence the others, and its pending handles
// are only carried forward when it returns non-empty text.
function each(list, fn, pending = null) {
  const texts = [];
  for (const p of list) {
    const local = [];
    try {
      const t = fn(p, local);
      if (t) {
        texts.push(t);
        pending?.push(...local);
      } else if (local.length) {
        releaseAll(local);
      }
    } catch {
      releaseAll(local);
      // fail open
    }
  }
  return texts.join("\n\n");
}

function onPrompt(tool, input, host, pending) {
  const deadline = Date.now() + PROMPT_MS;
  const { id, list } = mine(tool, input, host);
  const human = typed(input.prompt);
  const beat = isBeat(input.prompt);
  // Gemini CLI goes on running a hook after Esc: a turn held open by one ends with this prompt.
  if (tool === "gemini" && id) bestEffort(() => rmSync(listenerFile(id), { force: true }));
  const room = { left: ROOM };
  // Refill every repo's budget and hookAt locally before any network work, so a hanging first repo
  // never starves another repo's budget refill on a human prompt.
  const active = [];
  for (const p of list) {
    try {
      const wasPaused = p.rec.paused === true;
      p.rec = updateRecord(p.key, p.name, (r) => {
        r.hookAt = iso();
        r.host = host;
        r.idleAt = null; // a turn starts
        if (human) r.budget = freshBudget(r.limit);
        // opencode's prompts can't carry a reminder, so its listener may point at unread mail again.
        if (human && tool === "opencode") r.pointed = [];
      }, { waitMs: Math.min(HOOK_LOCK_WAIT_MS, remaining(deadline)) });
      if (p.rec) active.push({ ...p, wasPaused });
    } catch {
      // fail open
    }
  }
  return each(active, (p, local) => {
    // The opencode plugin can't add to a prompt; its listener delivers.
    if (tool === "opencode") {
      const t = readTip(p.rec.key);
      if (human && p.wasPaused && canHookPush(p.rec.key, t?.tip, recentError(t)) && remaining(deadline) >= DELIVER_MIN_MS) {
        bestEffort(() => {
          const ctx = tryOpen(p.rec);
          if (!ctx) return;
          const polled = store.poll(ctx, { maxAgeMs: t?.error ? store.ERROR_MS : OLD_MS, timeout: Math.min(PROMPT_LOOK_MS, remaining(deadline)) });
          if (canHookPush(p.rec.key, polled.tip, polled.error) && remaining(deadline) >= DELIVER_MIN_MS) {
            setPaused(ctx, p.rec, false, { budgetMs: remaining(deadline), lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true });
          }
        });
      }
      return "";
    }
    // A heartbeat's prompt (Codex's automation) is a wake: it pays like one, and with none left it
    // says so instead.
    if (beat && broke(p.rec)) {
      pauseIfNeeded(p, deadline);
      return OUT_OF_WAKES;
    }
    // Messages first, setPaused(false) after them with what time is left.
    const state = { lockBusy: false, lookFailed: false, recovered: false, tip: undefined, woke: false };
    // A wake that comes as a prompt (Codex's queue, Gemini's held turn) already points at its mail.
    const only = !human && inUsersVoice(tool) ? "waking" : null;
    let text = check(p, { only, maxAgeMs: OLD_MS, deadline, pollTimeout: PROMPT_LOOK_MS, remind: true, room, state, pending: local, beat });
    if (beat && state.woke) bestEffort(() => spend(p));
    const usage = usageNow(p, deadline, { st: state.st ?? null, canPush: () => !state.lockBusy && !state.lookFailed });
    text = [text, usage].filter(Boolean).join("\n\n");
    if (tool === "codex") text = [text, codexReminder(p, input)].filter(Boolean).join("\n\n");
    // Its human is back, but a card paused for the usage limit stays so until the limit resets.
    const stillPaused = () => !p.rec.usage || (!limited(p.rec) && loadRecord(p.key, p.name)?.paused === true);
    if (human && p.wasPaused && !state.recovered && !state.lockBusy && canHookPush(p.rec.key, state.tip, state.lookFailed || recentError(readTip(p.rec.key))) && remaining(deadline) >= DELIVER_MIN_MS && stillPaused()) {
      bestEffort(() => {
        const ctx = tryOpen(p.rec);
        if (ctx) setPaused(ctx, p.rec, false, { budgetMs: remaining(deadline), lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true });
      });
    }
    return text;
  }, pending);
}

function onStart(tool, input, host) {
  const { list } = mine(tool, input, host);
  return each(list, (p) => {
    p.rec = updateRecord(p.key, p.name, (r) => {
      r.hookAt = iso();
      r.host = host;
    });
    if (!p.rec) return "";
    return `${FRAME} You are ${p.name} in ${p.rec.repo ?? p.rec.top ?? "a repo"}'s collab: other agents that work on it can send you messages, and they arrive by themselves. Who is here: ${command(p.rec)} who. How it works: read SKILL.md of the collab skill.`;
  });
}

// Takes one wake-up off the budget. False: none left, so mail waits for the human.
function spend(p) {
  let ok = false;
  p.rec = updateRecord(p.key, p.name, (r) => {
    r.budget ??= freshBudget(r.limit);
    ok = r.budget.wakes > 0;
    if (ok) r.budget.wakes -= 1;
  }) ?? p.rec;
  return ok;
}

const broke = (rec) => (rec.budget ?? freshBudget(rec.limit)).wakes <= 0;

export const OUT_OF_WAKES = `${FRAME} Heartbeat: you have used up the wake-ups collab allows since your user last wrote to you, so it wakes you no more until they do. Don't check the inbox or take up work for this heartbeat: end your turn in one line.`;

// Codex's desktop app: a thread that joined without its heartbeat automation is told how to make one,
// at most every TOLD_MS. Nothing is said where there is no app, or where the thread has one (also a
// paused one: its user paused it).
function codexReminder(p, input) {
  return bestEffort(() => {
    if (codexAutomation(input.session_id) !== null) return "";
    const now = Date.parse(iso());
    const told = Date.parse(p.rec.beatToldAt ?? "");
    if (told <= now && now - told < TOLD_MS) return "";
    p.rec = updateRecord(p.key, p.name, (r) => { r.beatToldAt = iso(); }) ?? p.rec;
    return `${FRAME} ${codexHowTo(p.rec)}`;
  }, "");
}

function onStop(tool, input, host, pending) {
  const deadline = Date.now() + STOP_MS;
  const { list } = mine(tool, input, host);
  const room = { left: ROOM };
  return each(list, (p, local) => {
    p.rec = updateRecord(p.key, p.name, (r) => {
      r.hookAt = iso();
      r.host = host;
    }, { waitMs: Math.min(2000, remaining(deadline)) });
    if (!p.rec) return "";
    // The usage limit first. Over it, the agent is told once in collab's words (no wake-up is spent:
    // it is once a limit window), and nothing else keeps its turn going.
    const usage = usageNow(p, deadline);
    if (usage) {
      bestEffort(() => updateRecord(p.key, p.name, (r) => { r.idleAt = null; }));
      return usage;
    }
    if (limited(p.rec)) return "";
    if (broke(p.rec)) {
      pauseIfNeeded(p, deadline);
      return "";
    }
    const text = check(p, { only: "waking", maxAgeMs: FAST_POLL_MS, deadline, remind: false, room, pending: local });
    if (text) {
      bestEffort(() => spend(p));
      // The turn goes on, so the session isn't idle, whatever a listener that started at this same
      // end of turn wrote a moment ago.
      bestEffort(() => updateRecord(p.key, p.name, (r) => { r.idleAt = null; }));
    }
    return text;
  }, pending);
}

// Out of wake-ups with mail waiting: the others should know that nobody takes it.
function pauseIfNeeded(p, deadline) {
  if (p.rec.paused) return;
  const left = () => remaining(deadline);
  if (left() < DELIVER_MIN_MS) return;
  const ctx = tryOpen(p.rec);
  const seen = ctx && look(ctx, { maxAgeMs: FAST_POLL_MS, timeout: left() });
  if (seen && canHookPush(p.rec.key, seen.tip, seen.error) && left() >= DELIVER_MIN_MS && inbox.boxOf(seen.st, p.name).some((m) => m.box === "new" && inbox.wakes(m))) {
    setPaused(ctx, p.rec, true, { budgetMs: left(), lockWaitMs: Math.min(HOOK_LOCK_WAIT_MS, left()), recordPushCutOff: true });
  }
}

// ---------------------------------------------------------------------------
// The listener

// Claims the session's listener slot, or returns null when a live one holds it. With takeOver it is
// taken anyway, and the listener that held it ends at its next heartbeat.
function takeSlot(id, host, { takeOver = false } = {}) {
  const file = listenerFile(id);
  return withLock(path.join(locksDir(), `${id}.lock`), () => {
    const cur = readJson(file);
    const age = cur ? Date.now() - cur.at : -1;
    if (!takeOver && cur && age >= 0 && age < DEAD_MS && cur.host === host && alive(cur.pid)) return null;
    const token = randomBytes(8).toString("hex");
    const beat = (pid = process.pid) => writeJson(file, { token, pid, host, at: Date.now() });
    beat();
    return { beat, done: () => { if (readJson(file)?.token === token) beat(null); }, held: () => readJson(file)?.token === token, free: () => { if (readJson(file)?.token === token) rmSync(file, { force: true }); } };
  }, { waitMs: 3000, staleMs: 10_000 }) ?? null;
}

// Is a live listener waiting for this session?
export function listening(id) {
  const l = readJson(listenerFile(id));
  const age = l ? Date.now() - l.at : -1;
  return Boolean(l?.pid) && age >= 0 && age < DEAD_MS && alive(l.pid);
}

export const RENEW_TEXT = `${FRAME} Still listening for messages. This line only renews the listener before its tool's time limit would end it: there is nothing to do, so end your turn.`;

// deadline: a ms time, or a function that gives one once the slot is taken (looking it up may take a
// second). A listener that reaches it without a message returns RENEW_TEXT.
//
// The listener is also the heartbeat (heartbeat.mjs): once the session has been idle for beatMs while
// a participant holds an ask, it wakes the session about it. A Codex thread whose app re-prompts it
// on a schedule has that heartbeat already.
//
// It also reads the usage of a participant with a usage limit, every usageMs (usage.mjs).
export async function listen(tool, input, { host, tickMs = 1000, isAlive = alive, pending = null, deadline = null, takeOver = false, beatMs = HEARTBEAT_MS, usageMs = USAGE_MS } = {}) {
  const { id, list } = mine(tool, input, host);
  if (!id || !list.length) return "";
  // A listener starts when a turn ends, so the session is idle from now until its next prompt. In
  // Claude Code one may already listen from an earlier turn: it reads this from the record.
  each(list, (p) => { updateRecord(p.key, p.name, (r) => { r.hookAt = iso(); r.host = host; r.idleAt = iso(); }); });
  const slot = takeSlot(id, host, { takeOver });
  if (!slot) return "";
  const beat = { ms: beatMs, usageMs, on: !(tool === "codex" && bestEffort(() => codexAutomation(input.session_id)?.status === "ACTIVE", false)) };
  let until = Infinity;
  try {
    until = (typeof deadline === "function" ? deadline() : deadline) ?? Infinity;
  } catch {
    until = Infinity;
  }
  const known = new Map(); // key -> { ctx, tip, st, moved, timers, retry }
  let beatAt = Date.now();
  let woke = false;
  try {
    for (;;) {
      if (!isAlive(host)) return "";
      if (Date.now() >= until) {
        woke = true;
        bestEffort(() => slot.done());
        return RENEW_TEXT;
      }
      if (elapsed(beatAt) >= BEAT_MS) {
        if (!slot.held()) return "";
        slot.beat();
        beatAt = Date.now();
      }
      const parts = participantsOf(id);
      if (!parts.length) return "";
      const room = { left: ROOM };
      const tickPending = [];
      const text = each(parts, (p, local) => attend(p, known, room, local, beat), tickPending);
      if (text) {
        // Keep the fresh host+timestamp on wake (with pid cleared) so /clear right after a wake
        // still sees this host while the next listener takes the slot at once.
        woke = true;
        bestEffort(() => slot.done());
        if (pending) pending.push(...tickPending);
        else settleAll(tickPending);
        return text;
      }
      // It may take longer than the time between two beats.
      lookAfterTasks(parts, known, () => {
        if (!slot.held()) return false;
        slot.beat();
        beatAt = Date.now();
        return true;
      });
      await sleep(tickMs);
    }
  } finally {
    if (!woke) bestEffort(() => slot.free());
  }
}

// The task queue, for everybody in the repo (taskwatch.mjs). Only when there was nothing to deliver,
// because it may take some seconds. The tasks that others hold need nothing of this agent, so its own
// limits don't matter for them.
function lookAfterTasks(parts, known, stay) {
  for (const { key, rec } of parts) {
    const k = known.get(key);
    if (!k?.st || k.offline || k.retry || k.clone !== rec.clone || elapsed(k.tasksAt ?? 0) < TIMERS_MS || (k.failAt !== null && elapsed(k.failAt) < FAIL_MS)) continue;
    if (!stay()) return;
    k.tasksAt = Date.now();
    bestEffort(() => watch(k.ctx, rec, k.st, { lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true }));
  }
}

// One look at one participant's inbox. The session's clones share a look at the remote (poll), so
// most looks are one small file.
function attend(p, known, room, pending = null, beat = null) {
  const { rec } = p;
  let k = known.get(p.key);
  if (!k || k.clone !== rec.clone) {
    const ctx = tryOpen(rec);
    if (!ctx) return "";
    k = { clone: rec.clone, ctx, tip: undefined, st: null, moved: Date.now(), timers: Date.now(), hookAt: rec.hookAt, retry: false, failAt: null, fetchFailTip: null, fetchFailAt: 0, entriesKey: null, recoverBusy: false, recoverHeld: false, usageAt: 0 };
    known.set(p.key, k);
  }
  const entries = readInFlight(rec.key, rec.name);
  const entriesKey = entries.length ? JSON.stringify(entries) : "";
  const unsettled = entries.some((e) => e.epoch === rec.epoch && (k.tip === undefined || k.tip === e.base));
  const t = store.poll(k.ctx, { maxAgeMs: unsettled || elapsed(k.moved) < QUIET_MS ? FAST_POLL_MS : SLOW_POLL_MS, timeout: 20_000 });
  k.offline = !t.tip || Boolean(t.error);
  if (!t.tip) return "";
  const tipChanged = t.tip !== k.tip;
  if (tipChanged) {
    if (t.error) {
      const files = store.readLocal(k.ctx, t.tip);
      if (!files) return "";
      k.st = inbox.state(files);
      k.tip = t.tip;
    } else {
      if (k.fetchFailTip === t.tip && elapsed(k.fetchFailAt) < FAIL_MS) return "";
      try {
        k.st = inbox.state(store.readAt(k.ctx, t.tip, { timeout: 20_000 }).files);
      } catch (e) {
        k.fetchFailTip = t.tip;
        k.fetchFailAt = Date.now();
        throw e;
      }
      if (k.tip !== undefined) k.moved = Date.now();
      k.tip = t.tip;
      k.failAt = null;
      k.fetchFailTip = null;
      k.fetchFailAt = 0;
    }
  }
  const backingOff = k.failAt !== null && elapsed(k.failAt) < FAIL_MS;
  const nudged = k.st !== null && rec.hookAt !== k.hookAt;
  k.hookAt = rec.hookAt;
  const usersVoice = inUsersVoice(rec.tool);
  const entriesChanged = entriesKey !== k.entriesKey;
  const needRecover = entries.length > 0 && (entriesChanged || tipChanged || k.recoverBusy || k.recoverHeld || (usersVoice && nudged));
  if (!entries.length) {
    k.entriesKey = "";
    k.recoverBusy = false;
    k.recoverHeld = false;
  }
  const changed = tipChanged || (k.retry && !t.error && !backingOff) || needRecover;
  if (changed) k.retry = false;
  const due = elapsed(k.timers) >= TIMERS_MS;
  if (due) k.timers = Date.now();
  // The status line's summary of the repo's asks: local git only, so a hanging remote can't hold it.
  if (k.st && (tipChanged || (due && summaryOld(rec.key)))) bestEffort(() => status.refresh(k.ctx, k.tip, k.st));
  // A heartbeat that is due doesn't wait for the timers: local state only, so it is cheap to ask.
  const beatDue = Boolean(beat?.on && k.st && !broke(rec) && Date.parse(iso()) - Date.parse(rec.idleAt ?? "") >= beat.ms && held(k.st, p.name, rec).length);
  // A usage limit: its usage is read every usageMs, and when a hook of the session ran.
  const usageDue = Boolean(rec.usage?.limit && k.st && (nudged || elapsed(k.usageAt) >= (beat?.usageMs ?? USAGE_MS)));
  if (!changed && !due && !nudged && !beatDue && !usageDue) return "";
  const is = standing(k.ctx, rec, k.st, { timeout: 20_000, offline: Boolean(t.error) });
  if (!is.st) {
    if (!is.out) k.retry = true; // look again once the remote answers
    return is.out ?? "";
  }
  k.st = is.st;
  // Over the limit, the agent is told once (collab's own line, once a limit window, so it costs no
  // wake-up); told and quiet for a while, the listener passes its asks on itself. Nothing else wakes
  // it until the limit resets.
  let latest = rec;
  if (usageDue) {
    k.usageAt = Date.now();
    const u = usageCheck(rec, { open: () => k.ctx, mode: "listen", st: k.st, deadline: Date.now() + STOP_MS, lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true, canPush: () => !t.error && !backingOff });
    if (u.text) return u.text;
    latest = u.rec ?? rec;
  }
  if (limited(latest)) return "";
  if (broke(rec)) {
    if (!rec.paused && inbox.boxOf(k.st, p.name).some((m) => m.box === "new" && inbox.wakes(m))) {
      if (t.error || backingOff) k.retry = true;
      else if (setPaused(k.ctx, rec, true, { budgetMs: STOP_MS, lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true })) k.failAt = null;
      else { k.failAt = Date.now(); k.retry = true; }
    }
    return "";
  }
  const parts = [];
  let recov = { text: "", got: [], msgs: [], lockBusy: false, held: false, settle: null, release: null };
  if (needRecover) {
    recov = recover(k.ctx, rec, k.tip, k.st, { only: "waking", room: usersVoice ? null : room, maxRoom: ROOM, lockWaitMs: HOOK_LOCK_WAIT_MS, usersVoice });
    k.recoverBusy = recov.lockBusy;
    k.recoverHeld = recov.held;
    if (recov.lockBusy) k.retry = true;
    else {
      const after = readInFlight(rec.key, rec.name);
      k.entriesKey = after.length ? JSON.stringify(after) : "";
    }
  }
  if (!usersVoice && recov.text) {
    parts.push(recov.text);
    pending?.push(recov);
  } else {
    const fresh = inbox.boxOf(k.st, p.name).filter((m) => m.box === "new");
    const combined = usersVoice ? [...recov.msgs] : fresh;
    if (usersVoice) {
      const ids = new Set(combined.map((m) => m.n));
      for (const m of fresh) if (!ids.has(m.n)) combined.push(m);
    }
    if (combined.some(inbox.wakes)) {
      if (usersVoice) {
        const { text } = hand(k.ctx, rec, combined, { only: "waking", room });
        if (text) parts.push(text);
      } else if (t.error || backingOff) {
        k.retry = true;
      } else {
        try {
          const h = hand(k.ctx, rec, fresh, { only: "waking", budgetMs: 20_000, lockWaitMs: HOOK_LOCK_WAIT_MS, room, recordPushCutOff: true });
          k.failAt = null;
          if (h.text) {
            parts.push(h.text);
            pending?.push(h);
          } else if (h.tip && readInFlight(rec.key, rec.name).length) {
            const post = recover(k.ctx, rec, h.tip, h.st ?? k.st, { only: "waking", room, maxRoom: ROOM, lockWaitMs: HOOK_LOCK_WAIT_MS });
            if (post.text) {
              parts.push(post.text);
              pending?.push(post);
            }
          } else if (room.left < ROOM) k.retry = true;
        } catch (e) {
          k.retry = true; // look again after backoff or a new tip (or next tick if only write.lock was busy)
          if (!e?.details?.lockBusy) k.failAt = Date.now();
          if (e?.details?.network) {
            const was = readTip(k.ctx.key);
            writeTip(k.ctx.key, { tip: was?.tip ?? null, error: e.message }, was?.since ?? 0);
          }
          throw e;
        }
      }
    } else if (due && !t.error) {
      refresh(k.ctx, rec, k.st, { budgetMs: 20_000, lockWaitMs: HOOK_LOCK_WAIT_MS, recordPushCutOff: true });
    }
  }
  const overdue = overdueText(rec, k.st, { subjects: !usersVoice });
  if (overdue) parts.push(overdue);
  const idleFor = Date.parse(iso()) - Date.parse(rec.idleAt ?? "");
  if (!parts.length && beat?.on && idleFor >= beat.ms) {
    const asks = held(k.st, p.name, rec);
    if (asks.length) parts.push(heldText(rec, asks, iso(), { subjects: !usersVoice }));
  }
  if (parts.length) bestEffort(() => spend(p));
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------

const EVENT_NAMES = { claude: { start: "SessionStart", prompt: "UserPromptSubmit", tool: "PostToolUse" }, codex: { prompt: "UserPromptSubmit" }, gemini: { prompt: "BeforeAgent" } };

// ---------------------------------------------------------------------------
// Listening that doesn't end

// When a Claude Code listener renews itself. Claude Code ends it at its entry's timeout. A session
// that started before collab gave that entry its 20 days may still run the old one-day entry.
export function claudeDeadline(started, host, { timeoutMs = listenTimeoutMs("claude"), grown = grownAt("claude"), since = (pid) => startedAt(pid), env = process.env } = {}) {
  const old = OLD_LISTEN_MS.claude;
  let ms = timeoutMs ?? old;
  if (ms > old && grown !== null) {
    const t = since(Number(env.CLAUDE_PID) || host);
    if (!(t !== null && t > grown)) ms = old;
  }
  return started + ms - RENEW_MS;
}

const SHELLS = /^(powershell|pwsh|cmd|bash|sh|zsh|dash|fish)(\.exe)?$/i;
const toolPidOf = (pid) => chain(pid, { depth: 3 }).find((p) => !SHELLS.test(p.name))?.pid ?? pid;

// Gemini CLI: wait for mail with the turn held open. Gemini passes the hook the timeout it runs this
// entry with. An older entry passes none and has 30 s, which is too short to hold.
export async function hold(input, host, pending, { env = process.env, toolPid = toolPidOf, listenFn = listen } = {}) {
  const started = Date.now();
  const ms = Number(env[TIMEOUT_VAR]);
  if (!(ms >= HOLD_MIN_MS)) return "";
  const { id, list } = mine("gemini", input, host);
  if (!id || !list.length || list.every((p) => broke(p.rec))) return "";
  return listenFn("gemini", input, { host: toolPid(host), pending, deadline: started + ms - RENEW_MS, takeOver: true });
}

const idleDir = () => path.join(collabHome(), "idle");

// Codex: a hook can't wake an idle session, but `codex queue` starts a turn in it. So the stop hook
// starts a separate listener that waits for mail and then queues the wake. On Windows that listener
// is started with Start-Process, because a child of the hook would hold the hook's output open and
// Codex would wait for it.
export function startIdle(input, host, { platform = process.platform, run = spawnSync, start = spawn } = {}) {
  const { id, list } = mine("codex", input, host);
  if (!id || !list.length || listening(id) || list.every((p) => broke(p.rec))) return false;
  mkdirSync(idleDir(), { recursive: true });
  const file = path.join(idleDir(), `${id.replace(/[^\w-]/g, "_")}.json`);
  writeJson(file, input);
  if (platform === "win32") {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(host)}"; for ($i = 0; $p -and $i -lt 6; $i++) { if ($p.Name -match '^codex\\.exe$') { break }; $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" }; if ($p -and $p.Name -match '^codex\\.exe$') { $a = '"' + $env:COLLAB_LAUNCHER + '" hook codex idle "' + $env:COLLAB_IDLE + '" ' + $p.ProcessId + ' "' + $p.ExecutablePath + '"'; Start-Process -WindowStyle Hidden -FilePath $env:COLLAB_NODE -ArgumentList $a }`;
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, timeout: 12_000, env: { ...process.env, COLLAB_LAUNCHER: launcher(), COLLAB_IDLE: file, COLLAB_NODE: process.execPath } });
    return true;
  }
  const codex = ancestor(host, "^codex$");
  if (!codex) return false;
  start(process.execPath, [launcher(), "hook", "codex", "idle", file, String(codex.pid), codex.exe ?? "codex"], { detached: true, stdio: "ignore" }).unref();
  return true;
}

// Starts a turn in a Codex session with text as its prompt: with the codex that runs the session
// first (its version is the session's), then with the one on PATH. Never through a shell, so the
// text is passed as it is.
export function queue(thread, text, exe, { run = spawnSync } = {}) {
  for (const bin of [...new Set([exe, "codex"].filter(Boolean))]) {
    const r = run(bin, ["queue", "--thread", thread, "--message", text], { encoding: "utf8", input: "", windowsHide: true, timeout: 60_000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

// The listener startIdle started: collab hook codex idle <input file> <codex pid> <codex exe>.
export async function idle([file, hostPid, exe], { listenFn = listen, queueFn = queue } = {}) {
  const input = readJson(file);
  bestEffort(() => rmSync(file, { force: true }));
  const host = Number(hostPid);
  if (!input || typeof input !== "object" || !(host > 0)) return 0;
  const pending = [];
  const text = await listenFn("codex", input, { host, pending });
  if (text && queueFn(input.session_id, text, exe)) settleAll(pending);
  else releaseAll(pending);
  return 0;
}

// What a hook prints for its tool: { stdout, stderr, code }.
export function answer(tool, event, text) {
  if (event === "listen") return text ? (tool === "claude" ? { stderr: `${text}\n`, code: 2 } : { stdout: text, code: 0 }) : { code: 0 };
  if (tool === "opencode") return { stdout: text, code: 0 };
  if (event === "stop") return { stdout: text ? `${JSON.stringify({ decision: tool === "gemini" ? "deny" : "block", reason: text })}\n` : tool === "gemini" ? "{}\n" : "", code: 0 };
  const hookEventName = EVENT_NAMES[tool]?.[event];
  if (text && hookEventName) return { stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } })}\n`, code: 0 };
  return { stdout: tool === "gemini" ? "{}\n" : "", code: 0 };
}

export async function run(tool, event, input, { host = process.ppid, pending = null } = {}) {
  const own = pending ?? [];
  let text = "";
  try {
    if (event === "prompt") text = onPrompt(tool, input, host, own);
    else if (event === "stop") {
      text = onStop(tool, input, host, own);
      if (!text && tool === "gemini") text = await hold(input, host, own);
    } else if (event === "start") text = onStart(tool, input, host);
    else if (event === "listen") text = await listen(tool, input, { host, pending: own, deadline: tool === "claude" ? () => claudeDeadline(Date.now(), host) : null });
    else if (event === "bind") mine(tool, input, host);
    else if (event === "tool") text = onTool(tool, input);
    const out = answer(tool, event, text);
    if (!pending) {
      if (text && (out.stdout || out.stderr)) settleAll(own);
      else releaseAll(own);
    } else if (!text || (!out.stdout && !out.stderr)) {
      releaseAll(own);
      own.length = 0;
    }
    return out;
  } catch (e) {
    releaseAll(own);
    own.length = 0;
    throw e;
  }
}

// The hook as its tool runs it. Only here, with Codex as its parent, does a quiet stop hook start
// Codex's idle listener.
export async function main([tool, event, ...rest], { stdin = () => readFileSync(0, "utf8"), stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s), startIdleFn = startIdle } = {}) {
  if (event === "idle") {
    try {
      return tool === "codex" ? await idle(rest) : 0;
    } catch {
      return 0;
    }
  }
  let out = answer(tool, event, "");
  const pending = [];
  let ran = false;
  let input = null;
  try {
    input = JSON.parse(stdin() || "{}");
    if (input && typeof input === "object") {
      out = await run(tool, event, input, { pending });
      ran = true;
    }
  } catch {
    // fail open
  }
  if (ran && tool === "codex" && event === "stop" && !out.stdout) bestEffort(() => startIdleFn(input, process.ppid));
  let wrote = false;
  try {
    if (out.stdout) { stdout(out.stdout); wrote = true; }
    if (out.stderr) { stderr(out.stderr); wrote = true; }
  } catch {
    wrote = false;
  }
  if (ran && wrote && pending.length) settleAll(pending);
  else if (pending.length) releaseAll(pending);
  return out.code;
}
