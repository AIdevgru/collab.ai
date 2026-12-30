// Looks after the tasks that somebody holds: is a branch with the task's UUID in its name on the
// remote, and when was it updated? What follows from that is in tasks.mjs (tend). Every participant
// does it now and then for all of them, so it goes on when a holder's session is gone: the listeners
// of idle sessions, collab wait, collab task, and the chat bots. Whoever is first writes; the others
// find it done.
//
// Git doesn't say when something was pushed. A branch counts as updated at the time of its newest
// commit. When this machine saw it move between two looks, older commits were pushed after the first
// of them, so that one's time counts if it is later. When the commit's time can't be found out (the
// remote is slow), or is in the future, the branch counts as updated when this machine first saw that
// commit: a holder isn't asked because of what we don't know.
//
// Whether a holder that was asked has pushed since needs no time at all: the question remembers what
// the branches were (mark), and any change is an answer.

import { createHash } from "node:crypto";
import { iso } from "./clock.mjs";
import { readTaskHeads, taskLock, withLock, writeTaskHeads } from "./machine.mjs";
import { branchOf, holderOf, needs, stamp, tend } from "./tasks.mjs";
import * as store from "./store.mjs";

const EVERY_MS = 5 * 60_000; // this machine does a round for a repo at most this often
// A round's time, for the look at the branches and for writing what follows from it. A listener that
// does one delivers nothing meanwhile, and has to be done before it is taken for dead (30 s).
const LOOK_MS = 12_000;
const WRITE_MS = 15_000;
const MAX_BRANCHES = 500; // for one task, those that are remembered
const MAX_NEW = 50; // for one task, those whose commits are fetched in one look
const FORGET_MS = 30 * 24 * 3_600_000;
const HOUR = 3_600_000;
const ms = (d) => Date.parse(d);
const last = (...dates) => dates.filter(Boolean).reduce((a, b) => (a && ms(a) >= ms(b) ? a : b), null);
export const printable = (branch) => (branch && store.PLAIN_BRANCH.test(branch) ? branch : null);
const markOf = (list) => createHash("sha256").update(list.map((b) => `${b.branch} ${b.head}`).sort().join("\n")).digest("hex").slice(0, 12);

// Looks at the branches of these tasks now: Map(id -> { branch, head, at, mark, all }). Of several
// with a task's UUID, it is the one that was updated last; all has every one of them. Without any,
// branch and head are null, and at is when this machine last saw one, if it did. branch is null too
// when the name isn't plain (store.PLAIN_BRANCH): such a branch counts, but its name isn't printed.
export function branches(ctx, tasks, { timeout } = {}) {
  const now = iso();
  const found = new Map();
  if (!tasks.length) return found;
  const end = timeout === undefined ? Infinity : Date.now() + timeout;
  const left = () => (end === Infinity ? undefined : Math.max(0, end - Date.now()));
  const there = store.branchesWith(ctx, tasks.map((t) => t.id), { timeout: left() });
  const was = readTaskHeads(ctx.key);
  const looks = tasks.map((t) => {
    const all = there.filter((b) => b.branch.toLowerCase().includes(t.id));
    const known = was?.heads?.[t.id] ?? {};
    // First the ones that moved, then the one with collab's name, then the others that are new. A
    // head that was looked at before isn't again, also when its time wasn't found out: on a slow
    // remote the same fetch would be cut off in every round.
    const rank = (b) => (known[b.branch] ? (known[b.branch].head === b.head ? 3 : 0) : b.branch === branchOf(t) ? 1 : 2);
    const some = [...all].sort((x, y) => rank(x) - rank(y)).slice(0, MAX_BRANCHES);
    return { t, all, known, some, news: some.filter((b) => rank(b) < 3).slice(0, MAX_NEW) };
  });
  const times = store.commitTimes(ctx, looks.flatMap((l) => l.news), { timeout: left() });
  const heads = {};
  const gone = {};
  for (const { t, all, known, some } of looks) {
    let best = null;
    for (const { branch, head } of some) {
      const k = known[branch];
      const same = k?.head === head;
      const moved = (same ? k.moved : k?.seen) ?? null;
      const first = (same ? k.first : null) ?? now;
      const made = (same ? k.made : null) ?? times.get(head) ?? null;
      const at = made && ms(made) <= ms(now) ? last(made, moved) : first;
      (heads[t.id] ??= {})[branch] = { head, seen: now, moved, first, made };
      if (!best || ms(at) > ms(best.at)) best = { branch, head, at };
    }
    if (!best) {
      best = { branch: null, head: null, at: last(was?.gone?.[t.id], ...Object.values(known).map((k) => k.seen)) };
      if (best.at) gone[t.id] = best.at;
    }
    found.set(t.id, { ...best, branch: printable(best.branch), mark: markOf(all), all });
  }
  // Of the tasks that weren't looked at now, what isn't old stays.
  const young = (at) => ms(now) - ms(at) < FORGET_MS;
  const rest = (all, at) => Object.fromEntries(Object.entries(all ?? {}).filter(([id, v]) => !found.has(id) && young(at(v))));
  const file = readTaskHeads(ctx.key);
  writeTaskHeads(ctx.key, { ...(file?.watchedAt ? { watchedAt: file.watchedAt } : {}), heads: { ...rest(file?.heads, (v) => last(...Object.values(v).map((k) => k.seen))), ...heads }, gone: { ...rest(file?.gone, (v) => v), ...gone } });
  return found;
}

// The held tasks whose holder hasn't given a sign in the inbox for so long that the branch counts.
const suspects = (st, now) => st.tasks.filter((t) => holderOf(st, t) && ["ask", "take"].includes(needs(t, null, now, st.times)));

// One round, as the participant { name, epoch }. Cheap when there is nothing to look after: then it
// reads nothing but st. Returns what it did ({ asked, moved, back }), or null.
export function watch(ctx, { name, epoch }, st, { lookMs = LOOK_MS, writeMs = WRITE_MS, lockWaitMs, recordPushCutOff = false } = {}) {
  const now = iso();
  const list = suspects(st, now);
  if (!list.length) return null;
  const every = Math.min(EVERY_MS, (Math.min(st.times.quietHours, st.times.answerHours) * HOUR) / 4);
  return withLock(taskLock(ctx.key), () => {
    // Only a round counts here, not every look: an open board looks all the time.
    const was = readTaskHeads(ctx.key);
    const age = ms(now) - ms(was?.watchedAt);
    if (age >= 0 && age < every) return null;
    // Before the look: a remote that doesn't answer isn't asked again at once either.
    writeTaskHeads(ctx.key, { ...was, watchedAt: now });
    const seen = branches(ctx, list, { timeout: lookMs });
    if (!list.some((t) => ["ask", "take", "answered"].includes(needs(t, seen.get(t.id), now, st.times)))) return null;
    // A task that changed hands, or whose holder was asked or answered since st, isn't touched.
    for (const t of list) seen.get(t.id).of = stamp(t);
    return store.write(ctx, (files) => tend(files, { by: name, epoch, now: iso(), seen }), { budgetMs: writeMs, lockWaitMs, recordPushCutOff });
  }, { waitMs: 0, staleMs: 120_000 }) ?? null;
}
