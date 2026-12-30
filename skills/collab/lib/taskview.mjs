// What the task list and the dashboard show (scripts/list.mjs, scripts/dashboard.mjs), and how text is
// fitted into columns.

import { iso } from "./clock.mjs";
import * as inbox from "./inbox.mjs";
import { bestEffort } from "./mail.mjs";
import * as store from "./store.mjs";
import { branchOf, holderOf, pushed, waiting } from "./tasks.mjs";
import { branches, watch } from "./taskwatch.mjs";

// The queue now, and the tasks that ended since `since` (ms, null for all). rec: the participant who
// looks, if one does: whoever looks at the queue looks after it too.
// { now, st, tasks: [{ ...task, state, holder, was, branch, pushed, updatedAt }], ended, offline }
// state: "waiting", "working", or "quiet": asked whether its holder is still on it, no answer yet.
export function view(ctx, { since = null, rec = null, maxAgeMs = 0, ended = true } = {}) {
  let at = store.latest(ctx, { maxAgeMs });
  let st = inbox.state(at.files);
  if (rec && !at.offline && bestEffort(() => watch(ctx, rec, st, { lookMs: 30_000, writeMs: 30_000 }))) {
    at = store.latest(ctx);
    st = inbox.state(at.files);
  }
  const held = st.tasks.filter((t) => holderOf(st, t));
  const seen = at.offline ? new Map() : bestEffort(() => branches(ctx, held, { timeout: 30_000 }), new Map());
  const tasks = [...held, ...waiting(st)].map((t) => {
    const holder = holderOf(st, t);
    const s = seen.get(t.id);
    return { ...t, holder, was: holder ? null : t.holder ?? null, state: !holder ? "waiting" : t.askedAt && !pushed(t, s) ? "quiet" : "working", branch: s?.branch ?? (s?.head ? null : branchOf(t)), pushed: s ? Boolean(s.head) : null, updatedAt: s?.at ?? null };
  });
  return { now: iso(), st, tasks, ended: ended ? store.endedTasks(ctx, at.tip, { since }) : [], offline: at.offline };
}

export const percent = (done, all) => (all ? Math.floor((100 * done) / all) : 0);
export function bar(pct, width) {
  const full = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width);
  return "█".repeat(full) + "░".repeat(width - full);
}

// How many columns of a terminal a character takes.
const WIDE = [[0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1faff], [0x20000, 0x3fffd]];
const cols = (c) => (/\p{Mark}/u.test(c) ? 0 : WIDE.some(([a, b]) => c.codePointAt(0) >= a && c.codePointAt(0) <= b) ? 2 : 1);
export const widthOf = (s) => [...s].reduce((n, c) => n + cols(c), 0);

// The text in exactly w columns, cut with "…" when it is longer.
export function fit(s, w) {
  if (widthOf(s) <= w) return s + " ".repeat(w - widthOf(s));
  let out = "";
  let n = 0;
  for (const c of s) {
    if (n + cols(c) > w - 1) break;
    out += c;
    n += cols(c);
  }
  return `${out}…${" ".repeat(Math.max(0, w - n - 1))}`;
}

// The text in at most `max` lines of w columns, broken between words where that works.
export function wrap(s, w, max) {
  const out = [];
  let line = "";
  for (const word of s.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (widthOf(next) <= w || !line) line = next;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line) out.push(line);
  if (out.length > max) out.splice(max - 1, out.length, out.slice(max - 1).join(" "));
  return out.map((l) => fit(l, w).trimEnd());
}
