#!/usr/bin/env node
// collab --dashboard: the repo's tasks as a board. A column for each state, a swim lane for each
// participant, how much is finished, and who is here.
//
//   node dashboard.mjs [--since 7d] [--width 110] [--watch [10s]] [--json]
//
// --since: how far back finished tasks count (7 days). It also runs by itself, in a clone of the repo;
// anyone with a clone may look.

import { bar, fit, inbox, iso, percent, runAlone, since, tasks, view, wrap } from "../lib/viewer.mjs";

const { ago, awayText, line1, toolName } = inbox;
const COLUMNS = [["waiting", "WAITING"], ["working", "WORKING"], ["quiet", "ASKED"], ["done", "DONE"]];
const LANE = 18; // columns for a lane's name
const QUEUE = "(queue)";
const SHOWN = 4; // cards per lane and column
const MIN = 74;
const MAX = 240;

// Who has what: [{ name, card, cells: { waiting, working, quiet, done }, done, all }]. The queue comes
// first, then the agents and people that have something, then those that only finished something.
function lanes(v) {
  const by = new Map();
  const lane = (name) => {
    if (!by.has(name)) by.set(name, { name, card: v.st.agents.get(name) ?? null, cells: { waiting: [], working: [], quiet: [], done: [] } });
    return by.get(name);
  };
  for (const t of v.tasks) lane(t.holder ?? QUEUE).cells[t.state].push(t);
  for (const t of v.ended) if (t.how === "done") lane(t.who).cells.done.push(t);
  const all = [...by.values()].map((l) => {
    const held = l.cells.working.length + l.cells.quiet.length;
    return { ...l, held, done: l.cells.done.length, all: held + l.cells.done.length };
  });
  return all.sort((a, b) => Number(b.name === QUEUE) - Number(a.name === QUEUE) || Number(b.held > 0) - Number(a.held > 0) || (a.name < b.name ? -1 : 1));
}

function card(t, state, now, w) {
  const note = {
    waiting: () => `${ago(t.at, now)}${t.was ? `, was ${t.was}'s` : ""}`,
    working: () => (t.pushed ? `updated ${ago(t.updatedAt, now)}` : t.pushed === false ? "no branch yet" : `since ${ago(t.claimedAt, now)}`),
    quiet: () => `asked ${ago(t.askedAt, now)}`,
    done: () => ago(t.at, now),
  }[state]();
  const pct = state === "done" || t.percent === undefined ? "" : ` ${t.percent}%`;
  return [`${tasks.short(t)}${pct}`, ...wrap(t.title, w, 2), note].map((l) => fit(l, w));
}

function cell(list, state, now, w) {
  const out = [];
  for (const t of list.slice(0, SHOWN)) out.push(...(out.length ? [" ".repeat(w)] : []), ...card(t, state, now, w));
  if (list.length > SHOWN) out.push(" ".repeat(w), fit(`and ${list.length - SHOWN} more`, w));
  return out;
}

export function render(v, { repo, label, width = 110 }) {
  const { now } = v;
  const all = lanes(v);
  const total = Object.fromEntries(COLUMNS.map(([k]) => [k, all.reduce((n, l) => n + l.cells[k].length, 0)]));
  const count = total.waiting + total.working + total.quiet + total.done;
  const pct = percent(total.done, count);
  const w = Math.floor((width - LANE - COLUMNS.length * 3) / COLUMNS.length);
  const row = (name, cells) => [fit(name, LANE), ...cells].join(" │ ").trimEnd();
  const rule = [LANE, ...COLUMNS.map(() => w)].map((n) => "─".repeat(n)).join("─┼─");
  const out = [`${repo ?? "This repo"}'s tasks, finished ones of ${label}`, `${bar(pct, 30)}  ${pct}% complete: ${total.done} of ${count} done, ${total.working + total.quiet} in work, ${total.waiting} waiting`, ""];
  if (!count) out.push("No task yet. To add one: collab task add TITLE --body-file FILE");
  else {
    out.push(row("", COLUMNS.map(([k, name]) => fit(`${name} (${total[k]})`, w))), rule);
    for (const l of all) {
      const side = l.name === QUEUE ? [QUEUE] : [l.name, `${percent(l.done, l.all)}%, ${l.done} of ${l.all}`, ...(l.card ? [] : ["not here any more"])];
      const cells = COLUMNS.map(([k]) => cell(l.cells[k], k, now, w));
      const high = Math.max(side.length, ...cells.map((c) => c.length));
      for (let i = 0; i < high; i++) out.push(row(side[i] ?? "", cells.map((c) => c[i] ?? " ".repeat(w))));
      out.push(rule);
    }
    out.pop();
  }
  const here = [...v.st.agents.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  out.push("", `Collaborators (${here.length})`);
  const boss = inbox.supervisorOf(v.st);
  const long = Math.max(0, ...here.map((c) => c.name.length));
  for (const c of here) {
    const l = all.find((x) => x.name === c.name);
    const has = [...(l?.cells.working ?? []), ...(l?.cells.quiet ?? [])].map(tasks.short);
    out.push(`  ${c.name.padEnd(long)}  ${[
      `${c.bot ? "chat bot" : toolName(c.tool)}${c.by ? `, ${c.by}` : ""}`, c.name === boss ? "supervisor" : "", c.pausedAt ? awayText(c, now) : `seen ${ago(c.seenAt, now)}`,
      has.length ? `on ${has.join(", ")}` : c.bot ? "" : "no task", l?.done ? `${l.done} done` : "",
    ].filter(Boolean).join(" · ")}`);
  }
  if (total.quiet) out.push("", `ASKED: the branch wasn't updated for ${tasks.hours(v.st.times.quietHours)}. Without an answer within ${tasks.hours(v.st.times.answerHours)} another participant takes the task over.`);
  if (v.offline) out.push("", `Note: the remote didn't answer (${line1(v.offline, 200)}), so this is what this machine last saw.`);
  return out.join("\n");
}

function toJson(v, repo) {
  const all = lanes(v);
  const done = all.reduce((n, l) => n + l.done, 0);
  const count = v.tasks.length + done;
  return {
    repo: repo ?? null, at: iso(), offline: v.offline, done, total: count, percent: percent(done, count),
    lanes: all.map((l) => ({ name: l.name === QUEUE ? null : l.name, here: Boolean(l.card), done: l.done, total: l.all, percent: percent(l.done, l.all), columns: Object.fromEntries(COLUMNS.map(([k]) => [k, l.cells[k].map((t) => ({ id: t.id, title: t.title, ...(k === "done" ? { at: t.at } : { percent: t.percent ?? null, updatedAt: t.updatedAt }) }))])) })),
    collaborators: [...v.st.agents.values()].map((c) => ({ name: c.name, tool: c.bot ? "bot" : c.tool, by: c.by, seenAt: c.seenAt, paused: Boolean(c.pausedAt) })),
  };
}

// One look, as text. maxAgeMs: how old what this machine knows of the remote may be.
export function dashboard(ctx, flags, io, { rec = null, maxAgeMs = 0 } = {}) {
  const from = since(flags);
  const v = view(ctx, { rec, since: from.at, maxAgeMs });
  if (flags.json === true) return JSON.stringify(toJson(v, ctx.repo), null, 2);
  const asked = Number(flags.width ?? io.columns ?? 110);
  return render(v, { repo: ctx.repo, label: from.label, width: Math.min(MAX, Math.max(MIN, Number.isFinite(asked) ? asked : 110)) });
}

runAlone(import.meta.url, "--dashboard");
