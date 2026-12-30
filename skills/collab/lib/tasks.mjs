// The task queue: what its operations do, as pure functions over the files of refs/collab/inbox, like
// the ones in inbox.mjs. A task has a UUID, waits until one participant claims it, and is that
// participant's alone from then on. Its work is on a branch with the UUID in its name, so anyone can
// see from the remote whether it moves (taskwatch.mjs looks).
//
// A holder whose branch wasn't updated for quietHours gets a message. If it neither updates the
// branch nor says anything within answerHours, the task goes to another participant (tend).

import { EXIT, fail } from "./errors.mjs";
import { Draft, MAX_BODY, RECENT_MS, ago, mins, workers } from "./inbox.mjs";
import { ID_RE, MAX_HOURS, MAX_NAMES, MIN_HOURS, formatTask, idIn, isHours, taskPath } from "./taskfile.mjs";
import { clean, line1 } from "./text.mjs";

export const MAX_TASKS = 200;
export const MAX_VIA = 3; // after so many holders in a row that went quiet, it waits in the queue again
const MAX_TEXT = 3 * MAX_BODY; // a task's text with the notes of everybody who had it
const TWIN_MS = 10 * 60_000;
const FRESH_MS = 3_600_000; // seen this recently: more likely alive than others

const ms = (d) => Date.parse(d);
const HOUR = 3_600_000;
export const short = (t) => t.id.slice(0, 8);
export const hours = (n) => `${Number(n.toFixed(2))} h`;

// The branch for a task: its UUID, and some words of its title for the people who read branch lists.
// Any branch with the UUID in its name counts.
export function branchOf(t) {
  let words = t.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (words.length > 32) words = words.slice(0, 33).replace(/-[^-]*$/, "").slice(0, 32); // whole words
  return `task/${t.id}${words ? `-${words}` : ""}`;
}

// Who has it: null when nobody does, also when its holder left the collab or was removed.
export const holderOf = (st, t) => (t.holder && st.agents.get(t.holder)?.epoch === t.epoch ? t.holder : null);
export const heldBy = (st, name) => st.tasks.filter((t) => t.holder === name && holderOf(st, t));
// In the order they are handed out: the one that waits longest first.
const since = (t) => ms(t.backAt ?? t.at);
const gaveUp = (t, name) => Boolean(t.backBy?.includes(name));
export const waiting = (st) => st.tasks.filter((t) => !holderOf(st, t)).sort((a, b) => since(a) - since(b));

// Did the task's branches change since its holder was asked?
export const pushed = (t, seen) => Boolean(t.askedAt && seen && seen.mark !== t.askedMark);

// The last sign of the holder: when it took the task, said that it is on it, or updated the branch.
// seen: what taskwatch found, { branch, head, at, mark }, at null when no branch has the UUID yet.
export const lastSign = (t, seen = null) => Math.max(ms(t.claimedAt), t.keptAt ? ms(t.keptAt) : 0, seen?.at ? ms(seen.at) : 0, pushed(t, seen) ? ms(t.askedAt) : 0);

// Which holding of the task, and which question, this is.
export const stamp = (t) => [t.epoch, t.claimedAt, t.keptAt, t.askedAt].join(" ");

// What a held task needs now: "" nothing; "ask" its holder; "wait" for its answer; "take" it over;
// "answered": the branch was updated since the holder was asked.
export function needs(t, seen, now, times) {
  if (t.askedAt && !pushed(t, seen)) return ms(now) - ms(t.askedAt) > times.answerHours * HOUR ? "take" : "wait";
  if (ms(now) - lastSign(t, seen) > times.quietHours * HOUR) return "ask";
  return t.askedAt ? "answered" : "";
}

// ---------------------------------------------------------------------------

const nothing = (by, result) => ({ changes: new Map(), message: "", by, result });

// The task somebody means: its UUID, the start of it, or a branch's name that has it.
export function pick(tasks, ref) {
  const want = line1(ref, 200).toLowerCase();
  const id = idIn(want);
  const hits = id ? tasks.filter((t) => t.id === id) : /^[0-9a-f][0-9a-f-]{3,35}$/.test(want) ? tasks.filter((t) => t.id.startsWith(want)) : [];
  if (hits.length > 1) fail(EXIT.PRECONDITION, `${want} is the start of ${hits.length} tasks' UUIDs: ${hits.map((t) => t.id).join(", ")}`);
  return hits[0] ?? null;
}

const find = (d, ref) => pick(d.st.tasks, ref) ?? fail(EXIT.PRECONDITION, `no task ${line1(ref, 60)} is waiting or held. collab task lists them; a finished one: collab task show ${line1(ref, 60)}`, { noTask: true });

// The task a command of the holder's is about: the one named, or the only one it has.
function mine(d, name, ref, verb) {
  if (ref === undefined || ref === null) {
    const own = heldBy(d.st, name);
    if (own.length === 1) return own[0];
    fail(EXIT.PRECONDITION, own.length ? `which one? You hold ${own.map((t) => `${short(t)} (${t.title})`).join(", ")}` : "you hold no task. collab task lists them.");
  }
  const t = find(d, ref);
  const who = holderOf(d.st, t);
  if (who !== name) fail(EXIT.PRECONDITION, `you don't hold task ${short(t)}: ${who ? `${who} does` : "nobody does; collab task claim takes it"}. So you can't ${verb} it.`);
  return t;
}

const put = (d, t) => {
  d.put(taskPath(t.id), formatTask(t));
  d.trailers.add(`Collab-Task: ${t.id}`);
};
// A task that ends is only in the history from then on. The title is there in full for the lists,
// because a commit's subject is cut.
const ended = (d, t, how) => d.trailers.add(`Collab-Task: ${t.id}`).add(`Collab-Task-End: ${how}`).add(`Collab-Task-Title: ${t.title}`);
const free = ({ holder, epoch, claimedAt, keptAt, askedAt, askedMark, backAt, via, ...rest }) => rest;
const holding = (t, card, now) => ({ ...free(t), holder: card.name, epoch: card.epoch, claimedAt: now });

// A task's text with a note about it below, as in a passed ask.
function noted(t, head, note = "") {
  const body = `${t.body}\n\n--- ${head} ---${note ? `\n${note}` : ""}`;
  return Buffer.byteLength(body) > MAX_TEXT ? null : body;
}
const withNote = (t, head, note) => noted(t, head, note) ?? fail(EXIT.PRECONDITION, "the task's text and its notes are too long together. Put the note on the branch, and only say where it is.");
// Where a task's work is, as text; "" when nothing was pushed. A branch without a name here has one
// that isn't printed (taskwatch.mjs); its commit says which it is.
export const place = (b) => (b?.branch ? `${line1(b.branch, 150)} at ${b.head.slice(0, 10)}` : b?.head ? `a branch with an unusual name, at commit ${b.head.slice(0, 10)}` : "");
const at = (seen) => (place(seen) ? `its work is on ${place(seen)}` : "no branch with its UUID was pushed");

// Tells whoever added the task, if that is somebody else who is still here.
function tellAdder(d, t, kind, subject, body) {
  if (t.by !== d.by && d.st.agents.has(t.by)) d.send(t.by, { kind, subject: line1(`${subject}: ${t.title}`, 110), body });
}

export function add(files, { from, epoch, now, id, title, body, again = false }) {
  const d = new Draft(files, { by: from, now });
  d.me(epoch);
  if (!ID_RE.test(id)) throw new Error("a task needs a UUID");
  if (d.st.tasks.length >= MAX_TASKS) fail(EXIT.PRECONDITION, `the queue has ${d.st.tasks.length} tasks already. Finish or drop some first.`);
  const twin = again ? null : d.st.tasks.find((t) => t.by === from && t.title === title && t.body === body && ms(now) - ms(t.at) < TWIN_MS);
  if (twin) fail(EXIT.PRECONDITION, `you added exactly this ${mins(twin.at, now)} ago, as ${twin.id}. To add it again on purpose: --again`);
  const t = { id, title, by: from, at: now, body };
  put(d, t);
  d.saw();
  return d.result(`task ${short(t)} added by ${from}: ${title}`, { task: t, waiting: waiting(d.st).length + 1 });
}

// Takes a task: the one named, or without a name the one that waits longest and that this participant
// didn't put back itself. seen: id -> what taskwatch found, for tasks somebody holds. { task: null,
// own } when none is there; own: how many wait that it put back.
export function claim(files, { from, epoch, now, ref = null, seen = new Map() }) {
  const d = new Draft(files, { by: from, now });
  const card = d.me(epoch);
  let t;
  if (ref === null) {
    const own = heldBy(d.st, from);
    if (own.length) fail(EXIT.PRECONDITION, `you still hold ${own.map((x) => `${short(x)} (${x.title})`).join(", ")}. Finish it (collab task done) or put it back (collab task release) first. To hold another one as well, name it: collab task claim ID`);
    const all = waiting(d.st);
    t = all.find((x) => !gaveUp(x, from));
    if (!t) return nothing(from, { task: null, own: all.length });
  } else {
    t = find(d, ref);
  }
  const before = holderOf(d.st, t);
  if (before === from) return nothing(from, { task: t, already: true });
  if (before) {
    const need = needs(t, seen.get(t.id), now, d.st.times);
    if (need !== "take") fail(EXIT.PRECONDITION, `${before} has task ${short(t)} since ${ago(t.claimedAt, now)}${need === "wait" ? `, and was asked ${ago(t.askedAt, now)} whether it is still on it` : ""}. A task has one holder at a time. Ask ${before} for it: collab send ${before}`);
  }
  const next = { ...holding(t, card, now), body: before ? noted(t, `${from} took it over from ${before}, which didn't answer; ${at(seen.get(t.id))}`) ?? t.body : t.body };
  put(d, next);
  if (before) d.send(before, lost(t, from));
  d.saw();
  return d.result(`task ${short(t)} claimed by ${from}: ${t.title}`, { task: next, before });
}

// The holder says that it is still on it.
export function keep(files, { from, epoch, now, ref = null, note = "", percent = null }) {
  const d = new Draft(files, { by: from, now });
  d.me(epoch);
  const t = mine(d, from, ref, "keep");
  const { askedAt, askedMark, ...rest } = t;
  // Not before the question, or a holder whose clock is behind would be asked again and again.
  const keptAt = [now, t.claimedAt, t.keptAt, askedAt].filter(Boolean).reduce((a, b) => (ms(b) > ms(a) ? b : a));
  put(d, { ...rest, keptAt, ...(percent === null ? {} : { percent }) });
  d.saw();
  return d.result(`task ${short(t)}: ${from} is on it${percent === null ? "" : `, ${percent}%`}${note ? `: ${line1(note, 80)}` : ""}`, { task: t, times: d.st.times });
}

export function done(files, { from, epoch, now, ref = null, body = "", work = null }) {
  const d = new Draft(files, { by: from, now });
  d.me(epoch);
  const t = mine(d, from, ref, "finish");
  d.put(taskPath(t.id), null);
  ended(d, t, "done");
  tellAdder(d, t, "notice", `Task ${short(t)} done`, `${from} finished your task ${t.id}${place(work) ? `. The work is on ${place(work)}` : ""}. Check it before you use it.${body ? `\n\n${body}` : ""}`);
  d.saw();
  return d.result(`task ${short(t)} done by ${from}: ${t.title}`, { task: t, waiting: waiting(d.st).filter((x) => x.id !== t.id && !gaveUp(x, from)).length });
}

// Puts a task back into the queue, with a note of where it got to.
export function release(files, { from, epoch, now, ref = null, body, seen = new Map() }) {
  const d = new Draft(files, { by: from, now });
  d.me(epoch);
  const t = mine(d, from, ref, "put back");
  put(d, { ...free(t), backAt: now, backBy: [...new Set([...(t.backBy ?? []), from])].slice(-MAX_NAMES), body: withNote(t, `put back by ${from}; ${at(seen.get(t.id))}`, body) });
  tellAdder(d, t, "note", `Task ${short(t)} is back in the queue`, `${from} put your task ${t.id} back: ${body}`);
  d.saw();
  return d.result(`task ${short(t)} put back by ${from}: ${t.title}`, { task: t });
}

// Takes a task out for good: whoever added it may, and any person.
export function drop(files, { from, epoch, now, ref }) {
  const d = new Draft(files, { by: from, now });
  const card = d.me(epoch);
  const t = find(d, ref);
  if (t.by !== from && (card.tool !== "human" || card.bot)) fail(EXIT.PRECONDITION, `${t.by} added task ${short(t)}: only it, or a person, can drop it.`);
  const who = holderOf(d.st, t);
  d.put(taskPath(t.id), null);
  ended(d, t, "dropped");
  if (who && who !== from) d.send(who, { kind: "notice", subject: line1(`Task ${short(t)} was dropped: ${t.title}`, 110), body: `${from} took task ${t.id} out of the queue: stop working on it.` });
  if (t.by !== who) tellAdder(d, t, "note", `Task ${short(t)} was dropped`, `${from} took your task ${t.id} out of the queue.`);
  d.saw();
  return d.result(`task ${short(t)} dropped by ${from}: ${t.title}`, { task: t, told: who && who !== from ? who : null });
}

// Sets when a quiet holder is asked, and how long it has to answer, for everyone in this collab.
export function setTimes(files, { by, now, quietHours = null, answerHours = null }) {
  const d = new Draft(files, { by, now });
  const times = { ...d.st.times };
  for (const [k, v] of Object.entries({ quietHours, answerHours })) {
    if (v === null) continue;
    if (!isHours(v)) fail(EXIT.PRECONDITION, `hours are a number from ${MIN_HOURS} to ${MAX_HOURS}, with a fraction if you like: 1.5`);
    times[k] = v;
  }
  if (Object.keys(times).every((k) => times[k] === d.st.times[k])) return nothing(by, times);
  let all = {};
  try {
    all = JSON.parse(files.get("settings.json") ?? "{}");
  } catch {
    // whatever it was, it wasn't settings
  }
  d.put("settings.json", `${JSON.stringify({ ...(all && typeof all === "object" && !Array.isArray(all) ? all : {}), tasks: times }, null, 2)}\n`);
  return d.result(`tasks: ask after ${hours(times.quietHours)}, hand on after ${hours(times.answerHours)} more`, times);
}

// ---------------------------------------------------------------------------
// Looking after the ones that are held

const SELF = "The collab program wrote this by itself.";
const idle = (t, seen, now) => {
  const since = new Date(lastSign(t, seen)).toISOString();
  return seen?.head ? `${seen.branch ? line1(seen.branch, 150) : "its branch"} was last updated ${ago(seen.at ?? since, now)}` : `you took it ${ago(t.claimedAt, now)}, and no branch with its UUID is on the remote`;
};

const question = (t, seen, now, times) => ({
  kind: "notice",
  subject: line1(`Still on task ${short(t)}? ${t.title}`, 110),
  body: `${SELF} You hold task ${t.id}: ${idle(t, seen, now)}. Say within ${hours(times.answerHours)} how it stands, or another participant takes it over:
- still on it: push what you have${seen?.head && !seen.branch ? "" : ` to ${line1(seen?.branch ?? branchOf(t), 150)}`}, or: collab task keep ${short(t)} --body "where it stands"
- finished: collab task done ${short(t)}
- can't go on: collab task release ${short(t)} --body "what is done and what is left"`,
});

const lost = (t, to) => ({
  kind: "notice",
  subject: line1(`Task ${short(t)} went to ${to}: ${t.title}`, 110),
  body: `${SELF} ${to} has task ${t.id} now, because you were asked and didn't answer. Stop working on it, and don't push to its branch any more. If you have work on it that isn't pushed, push it to a branch without the task's UUID in its name and tell ${to}: collab send ${to}`,
});

const yours = (t, from, seen, times) => ({
  kind: "notice",
  subject: line1(`Task ${short(t)} is yours now: ${t.title}`, 110),
  body: `${SELF} You take over task ${t.id} from ${from}: it was quiet for more than ${hours(times.quietHours)}, and then didn't answer within ${hours(times.answerHours)}. Read the task first: collab task show ${short(t)}
${place(seen) ? `Go on from ${place(seen)}, and push to it.` : `No branch with its UUID was pushed. Start one: ${branchOf(t)}`}
If you can't do it, put it back: collab task release ${short(t)} --body "why"`,
});

// Who takes over a task that `from` lost: an agent that isn't paused and was seen lately. The ones
// that lost it or put it back before come last; then who is most likely alive, has the least to do, was seen last.
export function nextHolder(st, t, { from, now, load = new Map() }) {
  const busy = (n) => heldBy(st, n).length + st.messages.filter((m) => m.owner === n && m.kind === "ask").length + (load.get(n) ?? 0);
  const rank = (c) => [Number((t.via ?? []).includes(c.name) || gaveUp(t, c.name)), Number(ms(now) - ms(c.seenAt) > FRESH_MS), busy(c.name), -ms(c.seenAt)];
  const can = workers(st).filter((c) => c.name !== from && !c.pausedAt && ms(now) - ms(c.seenAt) <= RECENT_MS).map((c) => ({ c, r: rank(c) }));
  can.sort((a, b) => a.r.map((v, i) => v - b.r[i]).find(Boolean) ?? (a.c.name < b.c.name ? -1 : 1));
  return can[0]?.c ?? null;
}

// Asks the holders that went quiet, and hands on the tasks of those that didn't answer. seen: id ->
// { branch, head, at, mark, of } for the tasks that were looked at; only those are touched, and only
// while they are as they were at the look (of, see stamp). With nobody to take
// a task over it stays where it is, and the next look tries again.
export function tend(files, { by, epoch, now, seen }) {
  const d = new Draft(files, { by, now });
  d.me(epoch);
  const out = { asked: [], moved: [], back: [] };
  const load = new Map();
  let answered = 0;
  for (const t of d.st.tasks) {
    const who = holderOf(d.st, t);
    if (!who || !seen.has(t.id)) continue;
    const s = seen.get(t.id);
    if (s.of !== undefined && s.of !== stamp(t)) continue;
    const need = needs(t, s, now, d.st.times);
    if (need === "ask") {
      put(d, { ...t, askedAt: now, askedMark: s.mark });
      d.send(who, question(t, s, now, d.st.times));
      out.asked.push({ id: t.id, who });
    } else if (need === "answered") {
      const { askedAt, askedMark, ...rest } = t;
      put(d, { ...rest, keptAt: new Date(lastSign(t, s)).toISOString() });
      answered += 1;
    } else if (need === "take") {
      const via = [...(t.via ?? []), who];
      const why = `after more than ${hours(d.st.times.quietHours)} without an update and ${hours(d.st.times.answerHours)} without an answer; ${at(s)}`;
      if (via.length >= MAX_VIA) {
        put(d, { ...free(t), backAt: now, body: noted(t, `back in the queue: ${who} was the ${via.length}rd in a row that went quiet, ${why}`) ?? t.body });
        d.send(who, { ...lost(t, "the queue"), body: `${SELF} Task ${t.id} is back in the queue, because you were asked and didn't answer. Stop working on it, or claim it again: collab task claim ${short(t)}` });
        // Also when it is the one whose look this is: it didn't decide anything here.
        if (d.st.agents.has(t.by)) d.send(t.by, { kind: "notice", subject: line1(`Nobody finishes task ${short(t)}: ${t.title}`, 110), body: `${SELF} ${via.join(", ")} took your task ${t.id} one after the other and went quiet. It waits in the queue again. Maybe it is too big, or not clear: look at it before somebody else takes it (collab task show ${short(t)}).` });
        out.back.push({ id: t.id, from: who });
        continue;
      }
      const next = nextHolder(d.st, t, { from: who, now, load });
      if (!next) continue;
      load.set(next.name, (load.get(next.name) ?? 0) + 1);
      put(d, { ...holding(t, next, now), via, body: noted(t, `${next.name} took it over from ${who} ${why}`) ?? t.body });
      d.send(next.name, yours(t, who, s, d.st.times));
      d.send(who, lost(t, next.name));
      out.moved.push({ id: t.id, from: who, to: next.name });
    }
  }
  if (!out.asked.length && !out.moved.length && !out.back.length && !answered) return nothing(by, out);
  d.saw();
  const said = [...out.asked.map((x) => `asked ${x.who} about ${x.id.slice(0, 8)}`), ...out.moved.map((x) => `${x.id.slice(0, 8)} from ${x.from} to ${x.to}`), ...out.back.map((x) => `${x.id.slice(0, 8)} back from ${x.from}`), ...(answered ? [`${answered} updated`] : [])];
  return d.result(`tasks: ${said.join(", ")}`, out);
}

// ---------------------------------------------------------------------------
// Showing

// What an agent is reminded of when its user writes: the task it holds (it may have forgotten, after
// its context was compacted), and tasks that wait and are new to it (news: their ids). subjects
// false: only collab's own words, for a hook that speaks in the user's voice.
export function taskReminder(st, name, { news = [], cmd, subjects = true, now }) {
  const title = (t) => (subjects ? ` (${line1(t.title, 60)})` : "");
  const out = [];
  for (const t of heldBy(st, name).slice(0, 3)) {
    const asked = t.askedAt ? `; you were asked ${ago(t.askedAt, now)} whether you are still on it. If you haven't pushed since, answer now: ${cmd} task keep ${short(t)}` : "";
    out.push(`You hold task ${short(t)}${title(t)}${asked}.`);
  }
  const fresh = waiting(st).filter((t) => news.includes(t.id) && !gaveUp(t, name));
  if (fresh.length) out.push(`${fresh.length === 1 ? "A task waits" : `${fresh.length} tasks wait`} in this repo's queue: ${fresh.slice(0, 3).map((t) => `${short(t)}${title(t)}`).join(", ")}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""}. If your user wants you to work on the queue: ${cmd} task claim`);
  return out.join(" ");
}

// A task as agents see it. The text is indented behind a bar, like a message's.
export function renderTask(st, t, now, { seen = null } = {}) {
  const who = st ? holderOf(st, t) : null;
  return [
    `Task ${t.id}: ${t.title}`,
    `   added by ${t.by} ${ago(t.at, now)}; ${who ? `held by ${who} since ${ago(t.claimedAt, now)}${t.percent === undefined ? "" : `, ${t.percent}% done`}` : st ? "waits for somebody to claim it" : "not in the queue any more"}`,
    `   branch: ${place(seen) ? `${place(seen)}, updated ${ago(seen.at, now)}` : `${branchOf(t)}${seen ? " (not pushed yet)" : ""}`}`,
    ...clean(t.body).split("\n").map((l) => `   | ${l}`),
  ].join("\n");
}
