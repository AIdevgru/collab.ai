// What became of the asks in a repo's collab: which are in progress, how many are finished, and who
// did what. Read from the inbox's history: each commit on refs/collab/inbox is one change, and the
// message files it added or removed say what happened. Nothing is written to the inbox for it.
//
// An ask is in progress while it is in its recipient's inbox: waiting (sent, not picked up yet) or
// working (picked up). It is finished once it has left that inbox: answered, not done (dropped, or
// its recipient left or was removed), or withdrawn by its sender.
//
// The status line may not run git, so `collab status` and the listener leave a summary of the
// default view on this machine (machine.mjs writeSummary).

import { iso } from "./clock.mjs";
import * as inbox from "./inbox.mjs";
import { UNANSWERED_MS, UNPICKED_MS, line1, toolName } from "./inbox.mjs";
import { writeSummary } from "./machine.mjs";
import * as store from "./store.mjs";

export const WINDOW_MS = 24 * 3_600_000;
const MAX_COMMITS = 10_000;
const MARGIN_MS = 5 * 60_000; // commit dates come from the writers' clocks
const LISTED = 10; // asks listed per agent and kind in --verbose
const ms = (d) => Date.parse(d);
export const isOpen = (a) => a.state === "waiting" || a.state === "working";
const byNumber = (a, b) => a.n - b.n;

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const UNIT_NAMES = { m: "min", h: "h", d: "days", w: "weeks" };

// --since: "45m", "2h", "3d", "1w", "all", or a date ("2026-12-01", "2026-12-01T09:00Z"). Returns
// { at, label }, with at null for all, or null when it isn't one of these.
export function sinceOf(v, now) {
  if (v === undefined) return { at: now - WINDOW_MS, label: "the last 24 h" };
  const s = String(v).trim();
  if (s.toLowerCase() === "all") return { at: null, label: "all time" };
  const d = /^(\d{1,4})(m|h|d|w)$/i.exec(s);
  if (d && Number(d[1]) > 0) {
    const unit = d[2].toLowerCase();
    return { at: now - Number(d[1]) * UNITS[unit], label: `the last ${Number(d[1])} ${Number(d[1]) === 1 ? { m: "min", h: "h", d: "day", w: "week" }[unit] : UNIT_NAMES[unit]}` };
  }
  if (/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/i.test(s)) {
    const [y, mo, da] = s.slice(0, 10).split("-").map(Number);
    const day = new Date(Date.UTC(y, mo - 1, da)); // Date.parse reads 2026-02-30 as March 2
    const real = day.getUTCMonth() === mo - 1 && day.getUTCDate() === da;
    const at = Date.parse(s);
    if (real && !Number.isNaN(at) && at <= now) return { at, label: `since ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` };
  }
  return null;
}

// ---------------------------------------------------------------------------
// From history to asks

// The asks that the commits (store.changes, oldest first) show, by number, brought up to date with
// the inbox as it is now (st): { n, from, to, subject, thread, re?, sentAt, pickedAt?, state,
// closedAt?, closedBy?, why?, branch?, answer?, askedBack?, passed? }. An ask passed on (inbox.pass)
// keeps its number: one commit takes it out of one inbox and puts it, new, into another's.
export function replay(commits, st) {
  const asks = new Map();
  const record = (m, owner) => {
    let a = asks.get(m.n);
    if (!a) {
      a = { n: m.n, from: m.from, to: owner, subject: m.subject, thread: m.thread, sentAt: m.at, state: "waiting" };
      if (m.re) a.re = m.re;
      if (m.pickedAt) a.pickedAt = m.pickedAt;
      asks.set(m.n, a);
    }
    return a;
  };
  for (const c of commits) {
    const parsed = [];
    for (const ch of c.changes) {
      const msg = ch.text === null ? null : inbox.parse(ch.text);
      if (msg?.n === ch.n) parsed.push({ ...ch, msg });
    }
    const sent = parsed.filter((ch) => ch.status === "A" && ch.box === "new").map((ch) => ({ ...ch.msg, owner: ch.owner }));
    for (const m of sent) if (m.kind === "ask") record(m, m.owner);
    for (const ch of parsed) {
      if (ch.status !== "D" || ch.msg.kind !== "ask") continue;
      const a = record(ch.msg, ch.owner);
      const moved = parsed.find((x) => x.status === "A" && x.box === "open" && x.n === ch.n && x.owner === ch.owner);
      const passed = parsed.find((x) => x.status === "A" && x.box === "new" && x.n === ch.n && x.owner !== ch.owner && x.msg.kind === "ask");
      if (passed) {
        a.to = passed.owner;
        a.state = "waiting";
        delete a.pickedAt;
        (a.passed ??= []).push({ from: ch.owner, to: passed.owner, at: c.at });
      } else if (moved) {
        a.state = "working";
        a.pickedAt = moved.msg.pickedAt ?? c.at;
      } else {
        close(a, c, sent);
      }
    }
  }
  // What the inbox holds now is in progress, whatever history said.
  const held = new Map(st.messages.filter((m) => m.kind === "ask").map((m) => [m.n, m]));
  for (const m of held.values()) {
    const a = record(m, m.owner);
    a.to = m.owner;
    a.state = m.box === "new" ? "waiting" : "working";
    if (m.box === "open") a.pickedAt = m.pickedAt ?? a.pickedAt;
    for (const k of ["closedAt", "closedBy", "why", "branch", "answer"]) delete a[k];
  }
  for (const a of asks.values()) if (isOpen(a) && !held.has(a.n)) a.state = "closed"; // it left without a trace
  // An ask about an ask, from its recipient back to its sender.
  for (const a of asks.values()) {
    const parent = a.re ? asks.get(a.re) : null;
    if (parent && a.from === parent.to && a.to === parent.from) (parent.askedBack ??= []).push(a.n);
  }
  return asks;
}

// What the commit that took an ask out of its inbox did with it. A recipient that left, or was
// removed, answers "Not done: …" for it, unless its sender had gone already: then only the card
// that the commit removed tells.
function close(a, c, sent) {
  const back = sent.find((m) => m.re === a.n && m.kind !== "ask");
  a.closedAt = c.at || a.sentAt;
  if (back?.kind === "answer" && !back.subject.startsWith("Not done: ")) {
    a.state = "answered";
    a.closedBy = back.from;
    a.answer = back.n;
    if (back.branch) a.branch = back.branch;
  } else if (back?.kind === "answer" || (c.left ?? []).includes(a.to)) {
    a.state = "not done";
    a.closedBy = a.to;
    a.why = c.subject === `${a.to} left` ? "left" : c.subject.endsWith(` removed ${a.to}`) ? "removed" : / (?:joined|is back)$/.test(c.subject) ? "gone" : c.subject.startsWith(`${a.to} passed on `) ? "unpassed" : "dropped";
  } else {
    a.state = "withdrawn";
    a.closedBy = a.from;
  }
}

// ---------------------------------------------------------------------------
// The view

// A passed ask waits at its new holder from when it was passed on.
const waitingSince = (a) => a.passed?.at(-1)?.at ?? a.sentAt;

function late(a, now) {
  if (a.state === "waiting") return now - ms(waitingSince(a)) > UNPICKED_MS;
  const picked = ms(a.pickedAt ?? a.sentAt);
  return a.state === "working" && now - (Number.isNaN(picked) ? ms(a.sentAt) : picked) > UNANSWERED_MS;
}

// The asks in the window (still open, or sent or finished since `since`), to or from `agent` if it
// is given, and what each participant did with them.
export function summarize(asks, { now, since, agent = null, cards = new Map() }) {
  const inWindow = (a) => isOpen(a) || since === null || ms(a.sentAt) >= since || (a.closedAt && ms(a.closedAt) >= since);
  const list = [...asks.values()].filter((a) => inWindow(a) && (!agent || a.from === agent || a.to === agent));
  const running = list.filter(isOpen).sort(byNumber).map((a) => ({ ...a, overdue: late(a, now) }));
  const finished = list.filter((a) => !isOpen(a)).sort((a, b) => ms(b.closedAt) - ms(a.closedAt) || b.n - a.n);
  const names = new Set([...cards.keys(), ...list.flatMap((a) => [a.from, a.to])]);
  const agents = [...names].filter((n) => !agent || n === agent).sort().map((name) => {
    const card = cards.get(name);
    const did = finished.filter((a) => a.state === "answered" && a.closedBy === name).sort(byNumber);
    const took = did.map((a) => ms(a.closedAt) - ms(a.sentAt)).filter((x) => x >= 0);
    return {
      name, tool: card?.tool ?? null, by: card?.by || null, here: Boolean(card), seenAt: card?.seenAt ?? null, away: card?.pausedAt ?? null, card: card ?? null,
      working: running.filter((a) => a.to === name && a.state === "working"),
      waiting: running.filter((a) => a.to === name && a.state === "waiting"),
      did,
      notDone: finished.filter((a) => a.to === name && a.state === "not done").sort(byNumber),
      asked: list.filter((a) => a.from === name).sort(byNumber),
      averageMs: took.length ? Math.round(took.reduce((x, y) => x + y, 0) / took.length) : null,
    };
  });
  const total = list.length;
  return { now, since, agent, total, running, finished, percent: total ? Math.floor((100 * finished.length) / total) : null, agents, cards };
}

// The asks of a repo's collab at tip: history since the window (or all of it), and the inbox now.
export function collect(ctx, tip, st, { now, since, agent = null }) {
  const { commits, truncated } = store.changes(ctx, tip, { since: since === null ? null : since - MARGIN_MS, max: MAX_COMMITS });
  return { ...summarize(replay(commits, st), { now, since, agent, cards: st.agents }), truncated };
}

// Brings the status line's summary of the default view up to date.
export function refresh(ctx, tip, st) {
  const now = ms(iso());
  keep(ctx.key, tip, collect(ctx, tip, st, { now, since: now - WINDOW_MS }));
}

export const keep = (key, tip, s) => writeSummary(key, { tip, at: iso(), running: s.running.length, finished: s.finished.length, total: s.total });

// ---------------------------------------------------------------------------
// Text

export function dur(msec) {
  const m = Math.max(0, Math.round(msec / 60_000));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
  return `${Math.round(m / 1440)} days`;
}

const WHY = { dropped: "dropped it", left: "left", removed: "was removed", gone: "was gone for two days", unpassed: "could not pass it on" };

// Why a participant takes no work, from its card: "its human is away", or "reached its usage limit
// (resets in 2 h)".
const away = (card, now) => (card?.pausedAt ? inbox.awayText(card, iso(new Date(now))) : "");
const passedFrom = (a) => (a.passed?.length ? ` · passed from ${a.passed.at(-1).from}` : "");

function detail(a, s) {
  const now = s.now;
  switch (a.state) {
    case "waiting": {
      const why = away(s.cards.get(a.to), now);
      return `waiting ${dur(now - ms(waitingSince(a)))}${passedFrom(a)}${a.overdue ? " · not picked up" : ""}${why ? ` · ${why}` : ""}`;
    }
    case "working": {
      const back = (a.askedBack ?? []).filter((n) => s.running.some((r) => r.n === n)).map((n) => `#${n}`);
      return `working ${dur(now - ms(a.pickedAt ?? a.sentAt))}${passedFrom(a)}${back.length ? ` · asked back ${back.join(", ")}` : ""}${a.overdue ? " · overdue" : ""}`;
    }
    case "answered": return `answered in ${dur(ms(a.closedAt) - ms(a.sentAt))}${a.branch ? `: ${line1(a.branch, 60)}` : ""}`;
    case "not done": return `not done: ${a.to} ${WHY[a.why]}`;
    case "withdrawn": return `withdrawn by ${a.from}`;
    default: return "closed";
  }
}

function table(list, s) {
  const label = (a) => `#${a.n} ${a.from} → ${a.to}`;
  const subject = (a) => line1(a.subject, 40);
  const w1 = Math.max(...list.map((a) => label(a).length));
  const w2 = Math.max(...list.map((a) => subject(a).length));
  return list.map((a) => `  ${label(a).padEnd(w1)}  ${subject(a).padEnd(w2)}  ${detail(a, s)}`);
}

const q = (a) => `"${line1(a.subject, 50)}"`;
const some = (list, fn) => [...list.slice(0, LISTED).map(fn), ...(list.length > LISTED ? [`and ${list.length - LISTED} more`] : [])];

function agentLines(g, s) {
  const where = g.here ? `seen ${inbox.ago(g.seenAt, iso(new Date(s.now)))}${g.away ? `, ${away(g.card, s.now)}` : ""}` : "no longer here";
  const who = g.here ? `${toolName(g.tool)}${g.by ? `, ${g.by}` : ""}, ${where}` : where;
  const tally = [
    g.did.length ? `did ${g.did.length}${g.averageMs !== null ? ` (${dur(g.averageMs)} on average)` : ""}` : "",
    g.notDone.length ? `${g.notDone.length} not done` : "",
    g.working.length ? `working on ${g.working.length}` : "",
    g.waiting.length ? `${g.waiting.length} waiting` : "",
    g.asked.length ? `asked ${g.asked.length}` : "",
  ].filter(Boolean);
  const out = [`  ${g.name} (${who}): ${tally.join(", ") || "nothing in this window"}`];
  const group = (title, list, fn) => some(list, fn).forEach((t, i) => out.push(`    ${(i ? "" : title).padEnd(11)} ${t}`));
  group("working on", g.working, (a) => `#${a.n} ${q(a)} from ${a.from}, ${dur(s.now - ms(a.pickedAt ?? a.sentAt))}`);
  group("waiting", g.waiting, (a) => `#${a.n} ${q(a)} from ${a.from}, sent ${dur(s.now - ms(a.sentAt))} ago`);
  group("did", g.did, (a) => `#${a.n} ${q(a)} for ${a.from}, in ${dur(ms(a.closedAt) - ms(a.sentAt))}${a.branch ? `: ${line1(a.branch, 60)}` : ""}`);
  group("not done", g.notDone, (a) => `#${a.n} ${q(a)} for ${a.from} (${WHY[a.why]})`);
  group("asked", g.asked, (a) => `#${a.n} ${q(a)} of ${a.to}: ${a.state}`);
  return out;
}

// repo: "owner/name" on GitHub, else null ("this repo"). hints: false leaves out which flags show more,
// for a chat, where there are none.
export function render(s, { repo = null, label, all = false, verbose = false, hints = true }) {
  const scope = s.agent ? `, asks to or from ${s.agent}` : "";
  if (!s.total) {
    const more = s.since === null || !hints ? "" : " (--since 7d or --since all looks further back)";
    return `No asks in ${repo ?? "this repo"}'s collab${scope} in ${label}${more}.${s.truncated ? "\nOnly the newest 10,000 changes were read." : ""}`;
  }
  const out = [`${repo ?? "This repo"}'s collab${scope}, ${label}: ${s.finished.length} of ${s.total} asks finished (${s.percent}%)`];
  out.push("", ...(s.running.length ? [`In progress (${s.running.length})`, ...table(s.running, s)] : ["In progress: none"]));
  if (all && s.finished.length) out.push("", `Finished (${s.finished.length})`, ...table(s.finished, s));
  if (verbose) out.push("", "Who did what", ...s.agents.flatMap((g) => agentLines(g, s)));
  if (hints && !all && s.finished.length) out.push("", `${s.finished.length} finished: --all lists them${verbose ? "" : ", --verbose shows who did what"}.`);
  else if (hints && !verbose && s.agents.length > 1) out.push("", "--verbose shows who did what.");
  if (s.truncated) out.push("", "Only the newest 10,000 changes were read.");
  return out.join("\n");
}

const plain = (a) => ({
  n: a.n, from: a.from, to: a.to, subject: a.subject, state: a.state, sentAt: a.sentAt, pickedAt: a.pickedAt ?? null,
  closedAt: a.closedAt ?? null, closedBy: a.closedBy ?? null, why: a.why ?? null, branch: a.branch ?? null, answer: a.answer ?? null,
  re: a.re ?? null, askedBack: a.askedBack ?? [], overdue: Boolean(a.overdue), passed: a.passed ?? [],
});

export function toJson(s, { repo, tip, offline = null }) {
  return {
    repo, tip, since: s.since === null ? null : new Date(s.since).toISOString(), until: new Date(s.now).toISOString(), agent: s.agent,
    asks: { total: s.total, finished: s.finished.length, inProgress: s.running.length, percent: s.percent },
    inProgress: s.running.map(plain),
    finished: s.finished.map(plain),
    agents: s.agents.map((g) => ({
      name: g.name, tool: g.tool, by: g.by, here: g.here, seenAt: g.seenAt, away: g.away, awayWhy: g.card?.pausedWhy ?? null, awayUntil: g.card?.pausedUntil ?? null,
      working: g.working.map((a) => a.n), waiting: g.waiting.map((a) => a.n), did: g.did.map((a) => a.n), notDone: g.notDone.map((a) => a.n), asked: g.asked.map((a) => a.n),
      averageMinutes: g.averageMs === null ? null : Math.round(g.averageMs / 60_000),
    })),
    truncated: Boolean(s.truncated), offline,
  };
}
