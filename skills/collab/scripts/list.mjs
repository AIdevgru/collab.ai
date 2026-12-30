#!/usr/bin/env node
// collab --list (or collab task): the repo's tasks, one line each.
//
//   node list.mjs [--all] [--since 7d] [--json]
//
// --all adds the finished ones, of the last 7 days unless --since says otherwise. It also runs by
// itself, in a clone of the repo; anyone with a clone may look.

import { inbox, iso, runAlone, since, tasks, view } from "../lib/viewer.mjs";

const { ago, line1 } = inbox;

export function list(ctx, flags, io, { rec = null } = {}) {
  const from = since(flags);
  const v = view(ctx, { rec, since: from.at, ended: flags.all === true });
  if (flags.json === true) return void io.out(JSON.stringify(toJson(ctx, v, flags), null, 2));
  const of = (...states) => v.tasks.filter((t) => states.includes(t.state));
  const part = (name, all, line) => (all.length ? ["", `${name} (${all.length})`, ...all.map((t) => `  ${tasks.short(t)}  ${line(t)}`)] : []);
  const out = [
    `${ctx.repo ?? "This repo"}'s tasks: ${of("waiting").length} waiting, ${of("working", "quiet").length} in work${flags.all === true ? `, ${v.ended.filter((t) => t.how === "done").length} finished in ${from.label}` : ""}`,
    ...part("In work", of("working", "quiet"), (t) => `${t.title}${t.percent === undefined ? "" : `  ${t.percent}%`}  (${t.holder}, since ${ago(t.claimedAt, v.now)}; ${t.pushed === null ? "branch not looked at" : t.pushed ? `branch updated ${ago(t.updatedAt, v.now)}` : "no branch yet"}${t.state === "quiet" ? `; asked ${ago(t.askedAt, v.now)} whether it is still on it` : ""})`),
    ...part("Waiting", of("waiting"), (t) => `${t.title}  (added by ${t.by} ${ago(t.at, v.now)}${t.was ? `; ${t.was} had it and left` : ""})`),
    ...part("Finished", v.ended, (t) => `${t.title}  (${t.how === "done" ? "done" : "dropped"} by ${t.who} ${ago(t.at, v.now)})`),
    "",
    v.tasks.length ? `Read one: collab task show ID. Take the oldest that waits: collab task claim. A holder is asked after ${tasks.hours(v.st.times.quietHours)} without an update of its branch, and loses the task after ${tasks.hours(v.st.times.answerHours)} more without an answer.` : "To add a task: collab task add TITLE --body-file FILE",
  ];
  if (v.offline) out.push(`Note: the remote didn't answer (${line1(v.offline, 200)}), so this is what this machine last saw.`);
  io.out(out.join("\n"));
}

const toJson = (ctx, v, flags) => ({
  repo: ctx.repo ?? null, at: iso(), offline: v.offline, hours: { quiet: v.st.times.quietHours, answer: v.st.times.answerHours },
  tasks: v.tasks.map(({ id, title, by, at, state, holder, claimedAt, askedAt, percent, branch, pushed, updatedAt }) => ({ id, title, by, at, state, holder, claimedAt: holder ? claimedAt : null, askedAt: holder ? askedAt ?? null : null, percent: percent ?? null, branch, pushed, updatedAt })),
  ...(flags.all === true ? { ended: v.ended } : {}),
});

runAlone(import.meta.url, "--list");
