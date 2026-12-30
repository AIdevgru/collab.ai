// collab task ...: the task queue on the command line.

import { randomUUID } from "node:crypto";
import { iso } from "./clock.mjs";
import { EXIT, fail } from "./errors.mjs";
import * as inbox from "./inbox.mjs";
import { line1 } from "./inbox.mjs";
import { isAgentEnv } from "./machine.mjs";
import { bestEffort, command } from "./mail.mjs";
import * as store from "./store.mjs";
import { isPercent, parseTask, taskPath } from "./taskfile.mjs";
import * as tasks from "./tasks.mjs";
import { branchOf, holderOf, hours, short } from "./tasks.mjs";
import { branches, printable } from "./taskwatch.mjs";

const VERBS = ["list", "add", "claim", "show", "keep", "done", "release", "drop", "hours"];

export const TASK_HELP = `collab task [list] [--all] [--json]              the queue: what waits, who has what
collab task add TITLE [--body T|--body-file F]   add a task
collab task claim [ID]                           take the one that waits longest, or ID
collab task show ID                              read a task, also a finished one
collab task keep [ID] [--percent N] [--body T]   say that you are still on yours, and how far
collab task done [ID] [--body T]                 finish yours: its branch is pushed, or T says what came of it
collab task release [ID] --body T                put yours back, with what is done and what is left
collab task drop ID                              take one out for good (who added it, or a person)
collab task hours [--quiet H] [--answer H]       (people only) after H hours without an update of its
                                                 branch a holder is asked, and after H more without
                                                 an answer another participant takes the task over
ID is the task's UUID, or the start of it.`;

// h: { who, body, send, spend } from cli.mjs.
export async function taskCommand(ctx, { pos, flags }, io, h) {
  const [verb = "list", ...rest] = pos;
  if (!VERBS.includes(verb)) fail(EXIT.PRECONDITION, `there is no "collab task ${line1(verb, 30)}".\n${TASK_HELP}`);
  if (verb === "list") return (await import("../scripts/list.mjs")).list(ctx, flags, io, { rec: bestEffort(() => h.who({ optional: true }), null) });
  if (verb === "show") return show(ctx, rest, io, bestEffort(() => h.who({ optional: true }), null));
  if (verb === "hours") return setHours(ctx, flags, io, h);
  const rec = h.who();
  const me = { from: rec.name, epoch: rec.epoch };
  const cmd = `${command(rec)} task`;
  const [ref = null, ...words] = rest;
  const text = (required = "") => {
    if (flags.body === undefined && flags["body-file"] === undefined) return required ? fail(EXIT.PRECONDITION, required) : "";
    return inbox.checkBody(h.body([]));
  };
  // What the remote says about one task's branch now.
  const look = (t) => (t ? branches(ctx, [t]) : new Map());
  const current = () => inbox.state(store.read(ctx).files);
  const own = (st) => (ref === null ? tasks.heldBy(st, rec.name).slice(0, 2) : [tasks.pick(st.tasks, ref)]).filter(Boolean);

  if (verb === "add") {
    const title = inbox.checkSubject([ref ?? "", ...words].join(" "));
    if (!title) fail(EXIT.PRECONDITION, `what is to be done? ${cmd} add "Export as CSV" --body-file FILE`);
    const body = text() || title;
    h.send(rec);
    const id = randomUUID();
    const r = store.write(ctx, (files) => tasks.add(files, { ...me, now: iso(), id, title, body, again: flags.again === true }));
    h.spend(rec);
    io.out(`Added task ${id}: ${title}\n${r.waiting === 1 ? "It is the only one that waits." : `${r.waiting} wait now.`} Whoever is free takes the oldest with: collab task claim. Nobody is woken for it; to have it done now, ask someone: ${command(rec)} send NAME`);
    if (rec.public) io.out("(This repo is public: anyone can read this task.)");
  } else if (verb === "claim") {
    const st = current();
    const t = ref === null ? null : tasks.pick(st.tasks, ref);
    const seen = t && holderOf(st, t) && holderOf(st, t) !== rec.name ? look(t) : new Map();
    const r = store.write(ctx, (files) => tasks.claim(files, { ...me, now: iso(), ref, seen }));
    if (!r.task) return void io.out(r.own ? `No task is waiting but ${r.own === 1 ? "one" : r.own} that you put back. To take it again, name it: ${cmd} claim ID` : "No task is waiting.");
    // The task is this one's now, whatever the remote says to the next question.
    const s = (seen.has(r.task.id) ? seen : bestEffort(() => look(r.task), new Map())).get(r.task.id);
    const b = s?.branch ?? branchOf(r.task);
    const where = !s || (s.head && !s.branch)
      ? `${s ? `There is work on it already, on ${tasks.place(s)}: go on from there. To see its name` : `${ctx.remote} didn't say just now whether there is work on it already. Look before you start`}:\n  git ls-remote --heads ${ctx.remote} "*${r.task.id}*"`
      : s.branch
        ? `It has work on it already: read that first, and go on from there. In a worktree of your own:\n  git fetch ${ctx.remote} ${b}\n  git switch ${b}`
        : `In a worktree of your own, from the newest default branch:\n  git switch -c ${b}`;
    io.out(`${r.already ? "You hold this task already." : `It is yours${r.before ? `: ${r.before} had it, was asked, and didn't answer` : ""}.`} Nobody else works on it.\n\n${inbox.taskFrame(r.task, rec.name)}${tasks.renderTask({ ...st, tasks: [r.task] }, r.task, iso(), { seen: s })}`);
    io.out(`
Work on ${s?.head && !s.branch ? "its branch" : `the branch ${b}`}: the task's UUID has to be in its name. ${where}
Push it early and often: after ${hours(st.times.quietHours)} without an update you are asked whether you are still on it, and ${hours(st.times.answerHours)} later, without an answer, another participant takes it over.
When it is finished and pushed: ${cmd} done ${short(r.task)}   Can't go on: ${cmd} release ${short(r.task)} --body "what is done and what is left"`);
  } else if (verb === "keep") {
    const note = text();
    const percent = flags.percent === undefined ? null : /^\d{1,3}%?$/.test(String(flags.percent)) ? parseInt(flags.percent, 10) : NaN;
    if (percent !== null && !isPercent(percent)) fail(EXIT.PRECONDITION, "--percent is how much of the task is done: a whole number from 0 to 100");
    const r = store.write(ctx, (files) => tasks.keep(files, { ...me, now: iso(), ref, note, percent }));
    io.out(`Task ${short(r.task)} stays with you. You are asked again after ${hours(r.times.quietHours)} without an update of its branch.`);
  } else if (verb === "done") {
    const body = text();
    const [t] = own(current());
    let s = t ? look(t).get(t.id) : null;
    // The branch this is run on is the work, if it has the UUID: of several, another may be newer. It
    // may have another name on the remote.
    const here = t ? bestEffort(() => store.checkedOut(ctx), null) : null;
    const found = here && [(x) => x.branch === here.branch, (x) => x.branch === here.upstream, (x) => x.head === here.head].map((is) => s.all.find(is)).find(Boolean);
    const mine = !found && here?.branch && tasks.pick([t], here.branch) ? here.branch : null;
    if (found || mine) s = { branch: printable(found?.branch), head: found?.head ?? null };
    if (t && !s.head && !body) fail(EXIT.PRECONDITION, `${mine ? `your branch ${line1(mine, 150)} isn't` : `no branch with the UUID of task ${short(t)} is`} on ${ctx.remote}, so nobody could see your work. Push it${mine ? "" : ` as ${branchOf(t)}`}, then run this again. If it was merged already, or the task needed no change, say so: ${cmd} done ${short(t)} --body "..."`);
    const r = store.write(ctx, (files) => tasks.done(files, { ...me, now: iso(), ref, body, work: s }));
    io.out(`Task ${short(r.task)} is done${tasks.place(s) ? `, on ${tasks.place(s)}` : ""}.${r.waiting ? ` ${r.waiting} wait${r.waiting === 1 ? "s" : ""}: ${cmd} claim takes the next.` : " No other task is waiting."}`);
  } else if (verb === "release") {
    const body = text(`say where it got to, for whoever takes it: ${cmd} release ${ref ?? "ID"} --body "what is done, and what is left"`);
    const [t] = own(current());
    const seen = look(t);
    const r = store.write(ctx, (files) => tasks.release(files, { ...me, now: iso(), ref, body, seen }));
    io.out(`Task ${short(r.task)} is back in the queue, with your note.${seen.get(r.task.id)?.head ? "" : ` No branch with its UUID is on ${ctx.remote}: if you have work on it, push it as ${branchOf(r.task)}.`}`);
  } else {
    if (ref === null) fail(EXIT.PRECONDITION, `which one? ${cmd} drop ID`);
    const r = store.write(ctx, (files) => tasks.drop(files, { ...me, now: iso(), ref }));
    io.out(`Task ${short(r.task)} is out of the queue.${r.told ? ` ${r.told} had it and is told to stop.` : ""} It stays in the history: collab task show ${r.task.id}`);
  }
}

function show(ctx, [ref], io, rec) {
  if (!ref) fail(EXIT.PRECONDITION, "which one? collab task show ID");
  const { tip, files } = store.read(ctx);
  const st = inbox.state(files);
  const now = iso();
  const t = tasks.pick(st.tasks, ref);
  // The words of others with the frame around them, as in a message, unless a person reads them.
  const person = rec?.tool === "human" && !isAgentEnv(io.env);
  const say = (task, text) => io.out(`${person ? "" : inbox.taskFrame(task, rec?.name)}${text}`);
  if (t) say(t, tasks.renderTask(st, t, now, { seen: bestEffort(() => branches(ctx, [t], { timeout: 20_000 }).get(t.id), null) }));
  const old = t ? null : fromHistory(ctx, tip, ref);
  if (old) say(old, tasks.renderTask(null, old, now));
  if (!t && !old) fail(EXIT.PRECONDITION, `there is no task ${line1(ref, 60)}`);
  const story = store.history(ctx, tip, { trailer: `Collab-Task: ${(t ?? old).id}`, limit: 40 });
  io.out(`\nWhat happened:\n${story.reverse().map((c) => `  ${c.at.slice(0, 16).replace("T", " ")}  ${line1(c.subject, 110)}`).join("\n")}`);
}

// A task that is finished or dropped, as it was last.
function fromHistory(ctx, tip, ref) {
  const id = store.endedTask(ctx, tip, String(ref).toLowerCase());
  return id ? parseTask(store.lastText(ctx, tip, taskPath(id))) : null;
}

function setHours(ctx, flags, io, h) {
  const say = (t) => io.out(`A task's holder is asked after ${hours(t.quietHours)} without an update of its branch (--quiet), and has ${hours(t.answerHours)} to answer before another participant takes the task over (--answer).`);
  if (flags.quiet === undefined && flags.answer === undefined) return say(inbox.state(store.read(ctx).files).times);
  if (isAgentEnv(io.env)) fail(EXIT.PRECONDITION, "only a person sets these hours, in a terminal of their own: they decide when a task is taken away from an agent.");
  const num = (v) => (v === undefined ? null : /^\d+(?:\.\d+)?$/.test(String(v)) ? Number(v) : NaN);
  const rec = h.who({ optional: true });
  say(store.write(ctx, (files) => tasks.setTimes(files, { by: rec?.name ?? "human", now: iso(), quietHours: num(flags.quiet), answerHours: num(flags.answer) })));
}
