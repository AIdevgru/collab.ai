// The files of the task queue on refs/collab/inbox, read and written:
//
//   tasks/<uuid>.md   a task that waits or is held; a finished one is only in the history
//   settings.json     { tasks: { quietHours, answerHours } }, when somebody changed them
//
// An older collab doesn't know these files. It leaves them alone.

import { NAME_RE } from "./machine.mjs";
import { isDate, line1, pack, unpack } from "./text.mjs";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const ID_RE = new RegExp(`^${UUID}$`);
// The UUID in a branch's name, or in any other text.
export const idIn = (text) => new RegExp(`(?<![0-9a-f])${UUID}(?![0-9a-f])`).exec(String(text ?? "").toLowerCase())?.[0] ?? null;

// A holder whose branch wasn't updated for quietHours is asked; one that doesn't answer within
// answerHours loses the task to another participant.
export const TIMES = Object.freeze({ quietHours: 2, answerHours: 1 });
export const MIN_HOURS = 0.01;
export const MAX_HOURS = 720;
export const isHours = (n) => typeof n === "number" && n >= MIN_HOURS && n <= MAX_HOURS;

export const isPercent = (n) => Number.isInteger(n) && n >= 0 && n <= 100;

// by        who added it, at when
// holder    who has it, with the epoch of its card (a later participant of the same name isn't the
//           holder), and since when (claimedAt)
// keptAt    when the holder last said that it is still on it
// askedAt   when it was asked, and hasn't said anything since; askedMark: what the task's branches were
//           then (taskwatch.mjs), so any change since is an answer
// percent   how much of it is done, as its holder last said
// backAt    when it was put back into the queue: it goes to the end
// backBy    who put it back so far: they don't get it again unless they ask for it
// via       who lost it by not answering since somebody last claimed it, oldest first
const HEADERS = ["id", "title", "by", "at", "holder", "epoch", "claimedAt", "keptAt", "askedAt", "askedMark", "backAt", "backBy", "percent", "via"];
const HELD = ["holder", "epoch", "claimedAt", "keptAt", "askedAt", "askedMark"];
export const MAX_NAMES = 20;
export const taskPath = (id) => `tasks/${id}.md`;
export const formatTask = (t) => pack(HEADERS, t);

export function parseTask(text) {
  const t = unpack(HEADERS, text);
  if (!t || !ID_RE.test(t.id ?? "") || typeof t.title !== "string" || !NAME_RE.test(t.by ?? "") || !isDate(t.at)) return null;
  t.title = line1(t.title);
  if (!NAME_RE.test(t.holder ?? "") || typeof t.epoch !== "string" || !isDate(t.claimedAt)) for (const k of HELD) delete t[k];
  for (const k of ["keptAt", "askedAt"]) if (!isDate(t[k])) delete t[k];
  if (!/^[0-9a-f]{12}$/.test(t.askedMark ?? "")) delete t.askedMark;
  if (!isDate(t.backAt)) delete t.backAt;
  if (!isPercent(t.percent)) delete t.percent;
  for (const k of ["via", "backBy"]) if (!(Array.isArray(t[k]) && t[k].length <= MAX_NAMES && t[k].every((v) => NAME_RE.test(v)))) delete t[k];
  return t;
}

// { tasks, times }: the tasks, the one that was added first first.
export function readTasks(files) {
  const tasks = [];
  for (const [path, text] of files) {
    const id = /^tasks\/([^/]+)\.md$/.exec(path)?.[1];
    const t = id && ID_RE.test(id) ? parseTask(text) : null;
    if (t?.id === id && t) tasks.push(t);
  }
  tasks.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : 1));
  const times = { ...TIMES };
  try {
    const s = JSON.parse(files.get("settings.json") ?? "{}")?.tasks;
    for (const k of Object.keys(TIMES)) if (isHours(s?.[k])) times[k] = s[k];
  } catch {
    // not settings
  }
  return { tasks, times };
}
