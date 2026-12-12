// The heartbeat: what starts a turn for an agent that has stopped working while nothing else would.
//
// Every tool has one built in:
// - The listeners (Claude Code, Codex, Gemini CLI, opencode) and `collab wait` wake an agent that has
//   been idle for BEAT_MS while it holds an ask, unless it waits for an answer to an ask of its own.
//   While nothing stalls, that costs nothing; a heartbeat that wakes costs a wake-up like a message.
// - Codex's desktop app has a scheduler of its own: a heartbeat automation re-prompts a thread on a
//   schedule. collab's listener can't always start a turn there, so a Codex agent gives its thread one
//   when it joins (join says how), and its hooks remind it while the thread has none. The prompt it
//   sends starts with HEAD, so the prompt hook takes it for a wake, not for the user.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { places } from "./hookinstall.mjs";
import * as inbox from "./inbox.mjs";
import { FRAME } from "./inbox.mjs";
import { command } from "./mail.mjs";

export const BEAT_MS = 15 * 60_000;
export const RRULE = "FREQ=MINUTELY;INTERVAL=15";
export const HEAD = `${FRAME} Heartbeat`;
const AUTOMATION_HEAD = `${HEAD} (Codex automation)`;
export const TOLD_MS = 6 * 3_600_000; // a Codex thread without its automation is reminded this often

// Is this prompt the one a Codex heartbeat automation sends? (A heartbeat that a listener queued with
// codex queue comes back as a prompt too, but it was paid for when it was queued.)
export const isBeat = (prompt) => String(prompt ?? "").trimStart().startsWith(AUTOMATION_HEAD);

// The asks a participant holds, when nothing it asked others is still open: an idle session with one
// of these has stopped working on it. One that waits for an answer is woken by the answer. None for
// one whose record (rec) says it is over its usage limit: nothing wakes it until that resets.
export function held(st, name, rec = null) {
  if (rec?.usage?.over) return [];
  const mine = inbox.boxOf(st, name).filter((m) => m.kind === "ask" && m.box === "open");
  if (!mine.length) return [];
  return st.messages.some((m) => m.from === name && m.kind === "ask" && m.owner !== name) ? [] : mine;
}

// What a heartbeat tells an agent that went idle holding asks.
export function heldText(rec, asks, now, { subjects = true } = {}) {
  const list = asks.slice(0, inbox.LISTED).map((m) => `#${m.n} (ask from ${m.from}, picked up ${inbox.ago(m.pickedAt ?? m.at, now)}${subjects ? `: ${inbox.line1(m.subject, 60)}` : ""})`).join(", ");
  const more = asks.length > inbox.LISTED ? ` and ${asks.length - inbox.LISTED} more` : "";
  const n = asks[0].n;
  return `${HEAD}: you (${rec.name}) went idle while you still hold ${list}${more}. Keep going on it. If you can't finish it, answer with what you have and why: ${command(rec)} reply ${n} --body "...". If you are waiting for something outside the collab (CI, your user), say so in one line and end your turn.`;
}

// The prompt of a Codex thread's heartbeat automation.
export const codexPrompt = (rec) => `${AUTOMATION_HEAD}: check this repo's collab with ${command(rec)} inbox. Do any message that came in, and keep going on any ask you still hold. If nothing is waiting and you hold no open ask, end the turn in one line. If you are no longer in this repo's collab, delete this heartbeat automation.`;

// How a Codex agent gives its thread a heartbeat.
export const codexHowTo = (rec) => `Heartbeat: Codex's desktop app can't always be woken from outside, so give this thread a heartbeat now, as part of joining: with your automation tool (automation_update), make a heartbeat automation that targets this thread, every 15 minutes (rrule ${RRULE}), with this prompt:\n${codexPrompt(rec)}\nIt starts a turn when nothing else can, so asks don't sit. Codex skips it while the thread is busy. Tell your user you made it. Without that tool (the Codex CLI), skip this.`;

// The Codex app's heartbeat automation for a thread: { id, status }, null when the thread has none,
// undefined when there is no Codex app here to have one.
export function codexAutomation(thread, { env = process.env, home } = {}) {
  if (!thread) return null;
  const dir = path.join(places({ env, ...(home ? { home } : {}) }).codex.dir, "automations");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  let found = null;
  for (const n of names) {
    let text;
    try {
      text = readFileSync(path.join(dir, n, "automation.toml"), "utf8");
    } catch {
      continue;
    }
    const val = (k) => new RegExp(`^\\s*${k}\\s*=\\s*"([^"\\r\\n]*)"`, "m").exec(text)?.[1];
    if (val("kind") !== "heartbeat" || val("target_thread_id") !== thread) continue;
    const it = { id: val("id") ?? n, status: val("status") ?? "ACTIVE" };
    if (it.status === "ACTIVE") return it;
    found ??= it;
  }
  return found;
}
