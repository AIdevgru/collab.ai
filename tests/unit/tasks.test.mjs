// The task queue's rules (tasks.mjs, taskfile.mjs) on files in memory, and what taskwatch.mjs reads
// from a remote's branches.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { sh } from "../helpers/bare-remote.mjs";
import { withNow } from "../helpers/clock.mjs";
import { HOME, world } from "../helpers/world.mjs";
import { listen } from "../../skills/collab/lib/hooks.mjs";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import * as store from "../../skills/collab/lib/store.mjs";
import { TIMES, formatTask, idIn, parseTask, readTasks, taskPath } from "../../skills/collab/lib/taskfile.mjs";
import * as tasks from "../../skills/collab/lib/tasks.mjs";
import { branches, watch } from "../../skills/collab/lib/taskwatch.mjs";
import { fit, widthOf, wrap } from "../../skills/collab/lib/taskview.mjs";
import { usageLine } from "../../skills/collab/lib/usage.mjs";

const T0 = Date.parse("2026-12-01T08:00:00Z");
const at = (h) => new Date(T0 + h * 3_600_000).toISOString();
const apply = (files, r) => {
  const next = new Map(files);
  for (const [p, t] of r.changes) if (t === null) next.delete(p); else next.set(p, t);
  return next;
};
// Files with these agents, who joined at hour 0.
function start(...names) {
  let files = new Map();
  for (const name of names) files = apply(files, inbox.join(files, { name, tool: name === "zoe" ? "human" : "claude", by: "zoe", epoch: `e-${name}`, now: at(0) }));
  return files;
}
const me = (name, h) => ({ from: name, epoch: `e-${name}`, now: at(h) });
const add = (files, name, h, title = "Do it", body = title) => {
  const r = tasks.add(files, { ...me(name, h), id: randomUUID(), title, body });
  return [apply(files, r), r.result.task.id];
};
const one = (files, id) => inbox.state(files).tasks.find((t) => t.id === id);
const [MARK, OTHER] = ["0".repeat(12), "1".repeat(12)]; // what the task's branches were, and after a push
const seen = (id, branch = null, h = null, mark = MARK) => new Map([[id, { branch, head: branch ? "a".repeat(40) : null, at: h === null ? null : at(h), mark }]]);
const refused = (fn, re) => assert.throws(fn, (e) => e.code === 2 && re.test(e.message));

describe("the files", () => {
  const good = { id: randomUUID(), title: "T", by: "claude-a", at: at(0), body: "text\n--- not a head ---\nid: 1" };

  test("what is written is read back", () => {
    const full = { ...good, holder: "codex-b", epoch: "e", claimedAt: at(1), keptAt: at(2), askedAt: at(3), askedMark: MARK, percent: 0, via: ["codex-c"] };
    assert.deepEqual(parseTask(formatTask(full)), full);
    assert.deepEqual(parseTask(formatTask(good)), good);
    const back = { ...good, backAt: at(1), backBy: ["codex-b"] };
    assert.deepEqual(parseTask(formatTask(back)), back);
  });

  test("what doesn't look like ours is skipped, or loses what is wrong", () => {
    for (const bad of [{ id: "x" }, { by: "Not A Name" }, { at: "yesterday" }, { title: 7 }]) assert.equal(parseTask(formatTask({ ...good, ...bad })), null, JSON.stringify(bad));
    assert.equal(parseTask("no head"), null);
    const t = parseTask(formatTask({ ...good, title: "a\u001b[31mb\nc", holder: "codex-b", epoch: "e", claimedAt: "now", askedAt: at(1), askedMark: "x", backAt: "soon", backBy: ["NO"], percent: 101, via: ["BAD NAME"] }));
    assert.deepEqual(Object.keys(t).sort(), ["at", "body", "by", "id", "title"], "half a holder is none");
    assert.equal(t.title, "a[31mb c");
    const other = randomUUID();
    const files = new Map([[taskPath(other), formatTask(good)], ["tasks/../x.md", formatTask(good)], [taskPath(good.id), formatTask(good)]]);
    assert.deepEqual(readTasks(files).tasks.map((x) => x.id), [good.id], "a file is the task in its name");
  });

  test("settings: the defaults for whatever isn't a sensible number of hours", () => {
    const times = (v) => readTasks(new Map([["settings.json", typeof v === "string" ? v : JSON.stringify(v)]])).times;
    assert.deepEqual(times("{"), TIMES);
    assert.deepEqual(times("null"), TIMES);
    assert.deepEqual(times({ tasks: { quietHours: "3", answerHours: -1 } }), TIMES);
    assert.deepEqual(times({ tasks: { quietHours: 0.5 } }), { ...TIMES, quietHours: 0.5 });
  });

  test("a UUID is found in a branch's name, and only a whole one", () => {
    assert.equal(idIn(`zoe/${good.id.toUpperCase()}_x`), good.id);
    assert.equal(idIn(`task/${good.id}0`), null);
    assert.equal(idIn("task/123"), null);
    assert.equal(tasks.branchOf({ id: good.id, title: "Größe: the CSV/TSV export, with a header" }), `task/${good.id}-gro-e-the-csv-tsv-export-with-a`);
    assert.equal(tasks.branchOf({ id: good.id, title: "日本語" }), `task/${good.id}`);
    assert.ok(tasks.branchOf({ id: good.id, title: "x".repeat(200) }).length <= 74);
  });
});

describe("what a held task needs", () => {
  const t = { claimedAt: at(0) };
  const need = (task, h, branch, mark = MARK) => tasks.needs(task, branch === undefined ? null : { branch: "b", at: at(branch), mark }, at(h), TIMES);

  test("asked after the quiet hours, handed on after the answer hours", () => {
    assert.equal(need(t, 2), "");
    assert.equal(need(t, 2.01), "ask");
    assert.equal(need(t, 3, 1.5), "", "the branch moved");
    assert.equal(need({ ...t, keptAt: at(1.5) }, 3), "", "it said so");
    const asked = { ...t, askedAt: at(2.1), askedMark: MARK };
    assert.equal(need(asked, 3.1), "wait");
    assert.equal(need(asked, 3.2), "take");
    assert.equal(need(asked, 3.2, 1), "take", "nothing was pushed since");
    assert.equal(need(asked, 3.2, 2.5, OTHER), "answered");
    assert.equal(need(asked, 3.2, 1, OTHER), "answered", "committed before the question, pushed after it");
    assert.equal(need(asked, 2, 1, OTHER), "answered", "whatever the clocks say");
    assert.equal(need(asked, 5, 2.5, OTHER), "ask", "it moved, and then was quiet again");
  });
});

describe("the operations", () => {
  test("a task has one holder; which one is asked for by the start of its UUID", () => {
    let [files, a] = add(start("claude-a", "codex-b"), "claude-a", 0);
    let b;
    [files, b] = add(files, "claude-a", 0.1, "Another");
    refused(() => tasks.claim(files, { ...me("codex-b", 1), ref: "abc" }), /no task abc is waiting or held/);
    const r = tasks.claim(files, me("codex-b", 1));
    assert.equal(r.result.task.id, a, "the oldest");
    files = apply(files, r);
    refused(() => tasks.claim(files, { ...me("claude-a", 1), ref: a.slice(0, 8) }), /codex-b has task/);
    refused(() => tasks.claim(files, me("codex-b", 1)), /you still hold/);
    files = apply(files, tasks.claim(files, { ...me("codex-b", 1), ref: `origin/task/${b}-another` }));
    refused(() => tasks.keep(files, me("codex-b", 1)), /which one\? You hold/);
    refused(() => tasks.done(files, { ...me("claude-a", 1), ref: a }), /you don't hold task .*codex-b does/);
    refused(() => tasks.keep(files, { ...me("codex-b", 1), epoch: "older", ref: a }), /this session no longer is codex-b/);
    assert.equal(tasks.claim(files, me("claude-a", 1)).result.task, null);
  });

  test("somebody else under the holder's name isn't the holder", () => {
    let [files, id] = add(start("claude-a", "codex-b"), "claude-a", 0);
    files = apply(files, tasks.claim(files, me("codex-b", 1)));
    files = apply(files, inbox.leave(files, { name: "codex-b", by: "codex-b", now: at(1), epoch: "e-codex-b" }));
    assert.equal(tasks.waiting(inbox.state(files)).length, 1);
    files = apply(files, inbox.join(files, { name: "codex-b", tool: "codex", by: "z", epoch: "new", now: at(2) }));
    assert.equal(tasks.holderOf(inbox.state(files), one(files, id)), null);
    files = apply(files, tasks.claim(files, me("claude-a", 2)));
    assert.equal(one(files, id).holder, "claude-a");
  });

  test("a person may drop any task, a chat bot and other agents may not", () => {
    let [files, id] = add(start("claude-a", "codex-b", "zoe"), "claude-a", 0);
    files = apply(files, inbox.join(files, { name: "po-discord", tool: "human", by: "z", epoch: "e-po-discord", now: at(0), extra: { bot: "discord" } }));
    for (const n of ["codex-b", "po-discord"]) refused(() => tasks.drop(files, { ...me(n, 1), ref: id }), /only it, or a person/);
    assert.equal(one(apply(files, tasks.drop(files, { ...me("zoe", 1), ref: id })), id), undefined);
    assert.equal(one(apply(files, tasks.drop(files, { ...me("claude-a", 1), ref: id })), id), undefined);
  });

  test("notes don't make a task too long to be read", () => {
    let [files, id] = add(start("claude-a"), "claude-a", 0, "Big", "x".repeat(60_000));
    let n = 0;
    assert.throws(() => {
      for (; n < 10; n++) {
        files = apply(files, tasks.claim(files, { ...me("claude-a", 1), ref: id }));
        files = apply(files, tasks.release(files, { ...me("claude-a", 1), ref: id, body: "y".repeat(50_000) }));
      }
    }, /too long together/);
    assert.ok(n >= 2);
    assert.ok(one(files, id).holder, "it stays with its holder");
    assert.ok(Buffer.byteLength(files.get(taskPath(id))) < 256 * 1024);
  });

  test("the queue has an end", () => {
    let files = start("claude-a");
    for (let i = 0; i < tasks.MAX_TASKS; i++) files.set(taskPath(randomUUID()), formatTask({ id: "x", title: "T", by: "claude-a", at: at(0), body: "b" }));
    files = new Map([...files].map(([p, t]) => [p, p.startsWith("tasks/") ? t.replace('"x"', JSON.stringify(p.slice(6, -3))) : t]));
    refused(() => add(files, "claude-a", 1), /the queue has 200 tasks already/);
  });

  test("the hours are kept beside other settings", () => {
    const files = new Map([...start("zoe"), ["settings.json", JSON.stringify({ later: 1, tasks: { quietHours: 3 } })]]);
    const r = tasks.setTimes(files, { by: "zoe", now: at(1), answerHours: 0.5 });
    assert.deepEqual(JSON.parse(r.changes.get("settings.json")), { later: 1, tasks: { quietHours: 3, answerHours: 0.5 } });
    assert.equal(tasks.setTimes(files, { by: "zoe", now: at(1), quietHours: 3 }).changes.size, 0);
    for (const bad of [0, NaN, 721]) refused(() => tasks.setTimes(files, { by: "zoe", now: at(1), quietHours: bad }), /hours are a number/);
  });
});

describe("looking after held tasks", () => {
  const held = (...names) => {
    let [files, id] = add(start(...names), names[0], 0, "Fix it");
    files = apply(files, tasks.claim(files, me(names[1], 0)));
    return [files, id];
  };
  const tend = (files, name, h, s) => tasks.tend(files, { by: name, epoch: `e-${name}`, now: at(h), seen: s });
  const alive = (files, h, ...names) => names.reduce((f, n) => apply(f, inbox.touch(f, { name: n, epoch: `e-${n}`, now: at(h) })), files);

  test("whoever comes second finds it done, and a task nobody looked at is left alone", () => {
    const [files, id] = held("claude-a", "codex-b");
    assert.equal(tend(files, "claude-a", 3, new Map()).changes.size, 0);
    const first = tend(files, "claude-a", 3, seen(id));
    assert.deepEqual(first.result.asked, [{ id, who: "codex-b" }]);
    const next = apply(files, first);
    assert.equal(tend(next, "claude-a", 3, seen(id)).changes.size, 0);
    // It can answer up to the last moment: what was looked at before that is overtaken.
    const answered = apply(next, tasks.keep(next, me("codex-b", 4)));
    assert.equal(tend(answered, "claude-a", 4.5, seen(id)).changes.size, 0);
    // Somebody who looked before the question was asked doesn't take what it saw for an answer.
    const early = seen(id, "task/x", 1, OTHER);
    early.get(id).of = tasks.stamp(one(files, id));
    assert.equal(tend(next, "claude-a", 3.1, early).changes.size, 0);
  });

  test("a push after the question is an answer, also of older commits; the next question comes later", () => {
    let [files, id] = held("claude-a", "codex-b", "gemini-c");
    files = apply(files, tend(files, "claude-a", 3, seen(id, "task/x", 0.5)));
    files = apply(files, tend(files, "claude-a", 4.5, seen(id, "task/x", 0.6, OTHER)));
    const t = one(files, id);
    assert.deepEqual([t.holder, t.askedAt, t.askedMark, t.keptAt], ["codex-b", undefined, undefined, at(3)]);
    assert.equal(tend(files, "claude-a", 4.9, seen(id, "task/x", 0.6, OTHER)).changes.size, 0);
    assert.equal(tend(files, "claude-a", 5.1, seen(id, "task/x", 0.6, OTHER)).result.asked.length, 1);
  });

  test("a holder whose clock is behind isn't asked again at once after its answer", () => {
    let [files, id] = held("claude-a", "codex-b");
    files = apply(files, tend(files, "claude-a", 3, seen(id)));
    files = apply(files, tasks.keep(files, me("codex-b", 0.9)));
    assert.equal(one(files, id).keptAt, at(3));
    assert.equal(tend(files, "claude-a", 3.1, seen(id)).changes.size, 0);
  });

  test("what an agent put back goes to the end of the queue, and not to that agent again", () => {
    let [files, a] = add(start("claude-a", "codex-b"), "claude-a", 0, "Hard");
    files = apply(files, tasks.claim(files, me("codex-b", 1)));
    files = apply(files, tasks.release(files, { ...me("codex-b", 2), body: "can't" }));
    assert.deepEqual(tasks.claim(files, me("codex-b", 2)).result, { task: null, own: 1 });
    let b;
    [files, b] = add(files, "claude-a", 1.5, "Easy");
    assert.deepEqual(tasks.waiting(inbox.state(files)).map((t) => t.id), [b, a]);
    assert.equal(tasks.claim(files, me("codex-b", 3)).result.task.id, b);
    assert.equal(tasks.claim(files, { ...me("codex-b", 3), ref: a }).result.task.id, a, "when it asks for it");
    files = apply(files, tasks.claim(files, { ...me("claude-a", 3), ref: a }));
    assert.equal(one(files, a).backAt, undefined);
    // Also when somebody else had it and gave up in between.
    files = apply(files, tasks.release(files, { ...me("claude-a", 4), body: "nor I" }));
    assert.deepEqual(one(files, a).backBy, ["codex-b", "claude-a"]);
    files = apply(files, tasks.drop(files, { ...me("claude-a", 4), ref: b }));
    for (const n of ["codex-b", "claude-a"]) {
      assert.equal(tasks.claim(files, me(n, 5)).result.own, 1);
      assert.equal(tasks.taskReminder(inbox.state(files), n, { news: [a], cmd: "collab", now: at(5) }), "", "nor is it offered");
    }
  });

  test("the words of others in a task are marked as not the user's, also under one's own name", () => {
    let [files, id] = add(start("claude-a", "codex-b"), "claude-a", 0);
    assert.match(inbox.taskFrame(one(files, id), "codex-b"), /claude-a wrote this task, not your user\. .*force-pushing/);
    assert.match(inbox.taskFrame(one(files, id), "claude-a"), /This is a task from the queue\. Your user did not write this\. .*force-pushing/);
  });

  test("who takes over: seen lately, with the least to do; no person, no bot, nobody who is away", () => {
    let [files, id] = held("claude-a", "codex-b", "gemini-c", "gemini-d", "gemini-e", "zoe");
    files = apply(files, tend(files, "claude-a", 3, seen(id)));
    files = alive(files, 4, "gemini-c", "gemini-d", "zoe");
    files = apply(files, inbox.touch(files, { name: "gemini-e", epoch: "e-gemini-e", now: at(4), paused: true }));
    files = apply(files, inbox.send(files, { ...me("zoe", 4), to: ["gemini-c"], kind: "ask", subject: "s", body: "b" }));
    const r = tend(files, "zoe", 4.2, seen(id, "task/x", 0.5));
    assert.deepEqual(r.result.moved, [{ id, from: "codex-b", to: "gemini-d" }]);
    const t = one(apply(files, r), id);
    assert.deepEqual([t.holder, t.epoch, t.claimedAt, t.askedAt, t.via], ["gemini-d", "e-gemini-d", at(4.2), undefined, ["codex-b"]]);
    // Nobody but a dead one: it stays, and is tried again.
    let [few, x] = held("zoe", "codex-b");
    few = apply(few, tend(few, "zoe", 3, seen(x)));
    assert.equal(tend(few, "zoe", 9, seen(x)).changes.size, 0);
    assert.equal(one(few, x).holder, "codex-b");
  });

  test("two tasks don't both go to the same agent when there is another", () => {
    let files = start("claude-a", "codex-b", "gemini-c", "gemini-d");
    const ids = [];
    for (let i = 0; i < 2; i++) {
      let id;
      [files, id] = add(files, "claude-a", 0, `T${i}`);
      files = apply(files, tasks.claim(files, { ...me("codex-b", 0), ref: id }));
      ids.push(id);
    }
    const both = new Map(ids.flatMap((id) => [...seen(id)]));
    files = apply(files, tend(files, "claude-a", 3, both));
    files = alive(files, 4, "gemini-c", "gemini-d");
    const moved = tend(files, "gemini-c", 4.1, both).result.moved.map((m) => m.to);
    assert.deepEqual(moved.sort(), ["gemini-c", "gemini-d"]);
  });

  test("claiming one whose holder didn't answer; before that it is refused", () => {
    let [files, id] = held("claude-a", "codex-b", "gemini-c");
    files = apply(files, tend(files, "claude-a", 3, seen(id)));
    refused(() => tasks.claim(files, { ...me("gemini-c", 3.5), ref: id, seen: seen(id, null, null) }), /was asked 30 min ago whether it is still on it/);
    refused(() => tasks.claim(files, { ...me("gemini-c", 5), ref: id, seen: seen(id, "task/x", 1, OTHER) }), /codex-b has task/);
    const r = tasks.claim(files, { ...me("gemini-c", 5), ref: id, seen: seen(id) });
    assert.equal(r.result.before, "codex-b");
    assert.ok(inbox.state(apply(files, r)).messages.some((m) => m.owner === "codex-b" && /went to gemini-c/.test(m.subject)));
  });

  test("an agent at its usage limit is told to put its task back", () => {
    const [files, id] = held("claude-a", "codex-b");
    const rec = { name: "codex-b", env: true, usage: { limit: 80 } };
    const own = tasks.heldBy(inbox.state(files), "codex-b");
    assert.match(usageLine(rec, { pct: 82 }, [], own), new RegExp(`Stop working on your task now: commit and push your branch, then put ${id.slice(0, 8)} back into the task queue .* task release ${id.slice(0, 8)} --body "\\.\\.\\."$`));
    assert.match(usageLine(rec, { pct: 82 }, [{ n: 5 }], own), /pass 5 --body "\.\.\."\. Asks: #5\. And put [0-9a-f]{8} back/);
  });
});

describe("branches on the remote", () => {
  const w = world();
  after(() => w.cleanup());
  const commit = (dir, when) => {
    process.env.GIT_COMMITTER_DATE = when;
    sh(["commit", "-q", "--allow-empty", "-m", "w"], dir);
    delete process.env.GIT_COMMITTER_DATE;
  };

  test("found by the UUID in any name; the one updated last counts; older commits pushed late do too", async () => {
    const a = w.agent("claude", "sess-b1", { dir: w.clone("a") });
    const other = w.clone("other");
    await a.join();
    const id = randomUUID();
    const none = randomUUID();
    commit(other, at(1));
    sh(["push", "-q", "origin", `HEAD:refs/heads/zoe/fix-${id.toUpperCase()}`], other);
    commit(other, at(2));
    sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}-b`], other);
    commit(other, at(3));
    sh(["push", "-q", "origin", "HEAD:refs/heads/something-else"], other);
    await a.there(async () => {
      const ctx = store.open(a.dir);
      const look = (h) => withNow(at(h), () => branches(ctx, [{ id, title: "b" }, { id: none, title: "c" }]));
      const refs = sh(["for-each-ref"], a.dir);
      let r = await look(4);
      assert.deepEqual([r.get(id).branch, r.get(id).at], [`task/${id}-b`, at(2)]);
      assert.equal(r.get(id).all.length, 2);
      const { mark } = r.get(id);
      assert.equal((await look(4)).get(id).mark, mark);
      assert.deepEqual([r.get(none).branch, r.get(none).head, r.get(none).at], [null, null, null]);
      assert.equal(sh(["for-each-ref"], a.dir), refs, "looking leaves the clone's refs alone");
      // Commits from hour 2.5, pushed after the look at 4.
      sh(["reset", "-q", "--hard", "HEAD~1"], other);
      commit(other, at(2.5));
      sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}-b`], other);
      r = await look(6);
      assert.equal(r.get(id).at, at(4));
      assert.notEqual(r.get(id).mark, mark);
      assert.equal((await look(7)).get(id).at, at(4));
      // The clock of whoever committed runs ahead: when it was first seen counts, and stays.
      commit(other, "2030-01-01T00:00:00Z");
      sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}-b`], other);
      assert.equal((await look(8)).get(id).at, at(8));
      assert.equal((await look(9)).get(id).at, at(8));
      // Merged and deleted: it was there at the last look.
      sh(["push", "-q", "origin", "--delete", `task/${id}-b`, `zoe/fix-${id.toUpperCase()}`], other);
      for (const h of [10, 11]) assert.deepEqual([(await look(h)).get(id)].map((x) => [x.branch, x.at])[0], [null, at(9)]);
    });
  });

  test("a branch with a command in its name counts, but the name is never printed; one for two tasks counts for both", async () => {
    const a = w.agent("claude", "sess-b3", { dir: w.clone("a") });
    const other = w.clone("evil");
    const [id, id2] = [randomUUID(), randomUUID()];
    sh(["commit", "-q", "--allow-empty", "-m", "w"], other);
    for (const name of [`task/${id};touch${"$"}{IFS}x`, `--upload-pack=x;#${id}`, `task/${id}\u009b31m`]) sh(["push", "-q", "origin", `HEAD:refs/heads/${name}`], other);
    await a.there(async () => {
      const ctx = store.open(a.dir);
      const odd = branches(ctx, [{ id, title: "x" }]).get(id);
      assert.equal(odd.all.length, 3);
      assert.deepEqual([odd.branch, odd.head], [null, sh(["rev-parse", "HEAD"], other)]);
      assert.equal(tasks.place(odd), `a branch with an unusual name, at commit ${odd.head.slice(0, 10)}`);
      sh(["commit", "-q", "--allow-empty", "-m", "newer"], other);
      sh(["push", "-q", "origin", `HEAD:refs/heads/both/${id}/${id2}`], other);
      const r = branches(ctx, [{ id, title: "x" }, { id: id2, title: "y" }]);
      for (const x of [id, id2]) assert.equal(r.get(x).branch, `both/${id}/${id2}`);
    });
  });

  test("a commit's time doesn't depend on the user's git settings, and is left open when there is no time to fetch it", async () => {
    const a = w.agent("claude", "sess-b4", { dir: w.clone("d") });
    const other = w.clone("other2");
    const id = randomUUID();
    commit(other, at(1));
    sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}`], other);
    const head = sh(["rev-parse", "HEAD"], other);
    sh(["config", "log.showSignature", "true"], a.dir);
    sh(["config", "log.date", "relative"], a.dir);
    await a.there(() => {
      const ctx = store.open(a.dir);
      const list = [{ branch: `task/${id}`, head }];
      assert.equal(store.commitTimes(ctx, list, { timeout: 100 }).size, 0);
      assert.equal(store.commitTimes(ctx, list).get(head), at(1));
      assert.equal(store.commitTimes(ctx, [{ branch: "gone", head: "1".repeat(40) }, ...list]).get(head), at(1));
    });
  });

  test("done: the branch it is run on is the work, not a newer one of somebody else", async () => {
    const a = w.agent("claude", "sess-b5", { dir: w.clone("e") });
    const other = w.clone("other3");
    await a.join("--as", "claude-done");
    const id = /^Added task ([0-9a-f-]{36})/.exec(await a.run("task", "add", "Two branches"))[1];
    await a.run("task", "claim", id);
    commit(other, new Date().toISOString());
    sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}-late`], other);
    sh(["switch", "-q", "-c", `task/${id}-mine`], a.dir);
    commit(a.dir, at(1));
    const no = await a.try("task", "done");
    assert.equal(no.code, 2);
    assert.match(no.err, /your branch task\/.*-mine isn't on origin, so nobody could see your work\. Push it, then run this again/);
    sh(["push", "-q", "origin", "HEAD"], a.dir);
    assert.match(await a.run("task", "done"), /is done, on task\/[0-9a-f-]{36}-mine at /);
    // Under another name on the remote, and under one that isn't printed.
    const more = async (title, local, remote) => {
      const x = /^Added task ([0-9a-f-]{36})/.exec(await a.run("task", "add", title))[1];
      await a.run("task", "claim", x);
      sh(["switch", "-q", "-c", `${local}-${x}`], a.dir);
      commit(a.dir, at(2));
      sh(["push", "-q", "origin", `HEAD:refs/heads/${remote}-${x}`], a.dir);
      return a.run("task", "done");
    };
    assert.match(await more("Other name", "wip", "task/x"), /is done, on task\/x-[0-9a-f-]{36} at /);
    assert.match(await more("Umlaut", "zoe/größe", "zoe/größe"), /is done, on a branch with an unusual name, at commit [0-9a-f]{10}\./);
  });

  test("of many branches, the one that moves is the one that counts", async () => {
    const a = w.agent("claude", "sess-b8", { dir: w.clone("h") });
    const other = w.clone("other4");
    const id = randomUUID();
    commit(other, at(1));
    sh(["push", "-q", "origin", ...Array.from({ length: 60 }, (_, i) => `HEAD:refs/heads/try/${id}/${i}`), `HEAD:refs/heads/zoe/${id}`], other);
    await a.there(async () => {
      const ctx = store.open(a.dir);
      const look = (h) => withNow(at(h), () => branches(ctx, [{ id, title: "x" }]).get(id));
      await look(2);
      commit(other, at(3));
      sh(["push", "-q", "origin", `HEAD:refs/heads/zoe/${id}`], other);
      const r = await look(4);
      assert.deepEqual([r.branch, r.at, r.all.length], [`zoe/${id}`, at(3), 61]);
    });
  });

  test("a remote that takes 5 s for each connection: the holder is asked all the same", async () => {
    const a = w.agent("claude", "sess-b9", { dir: w.clone("i"), machine: "i" });
    const other = w.clone("other5");
    let id;
    await withNow(at(0), async () => {
      await a.join("--as", "claude-slow");
      id = /^Added task ([0-9a-f-]{36})/.exec(await a.run("task", "add", "Far away"))[1];
      await a.run("task", "claim", id);
    });
    commit(other, at(0.5));
    sh(["push", "-q", "origin", `HEAD:refs/heads/task/${id}`], other);
    const slow = path.join(HOME, "slow-task.mjs");
    writeFileSync(slow, 'import { spawn } from "node:child_process";\nsetTimeout(() => spawn("git", process.argv.slice(3), { stdio: "inherit" }).on("exit", (x) => process.exit(x ?? 1)), Number(process.argv[2]));\n');
    const q = (p) => `"${p.replaceAll("\\", "/")}"`;
    await a.there(async () => {
      const ctx = store.open(a.dir);
      const { files } = store.read(ctx);
      const st = inbox.state(files);
      const delay = (ms) => { for (const k of ["upload-pack", "receive-pack"]) sh(["config", `remote.origin.${k.replace("-", "")}`, `${q(process.execPath)} ${q(slow)} ${ms} ${k}`], a.dir); };
      // 5 s in all, with what this machine needs for a connection anyway.
      delay(0);
      const since = Date.now();
      sh(["ls-remote", "origin"], a.dir);
      delay(Math.max(0, 5000 - (Date.now() - since)));
      const r = await withNow(at(3), () => watch(ctx, { name: "claude-slow", epoch: st.agents.get("claude-slow").epoch }, st));
      assert.equal(r?.asked.length, 1);
    });
  });

  test("this machine looks once in a while, and not at all when nothing is due", async () => {
    const a = w.agent("claude", "sess-b2", { dir: w.clone("b"), machine: "b" });
    await withNow(at(0), async () => {
      await a.join("--as", "claude-watch");
      await a.run("task", "add", "Watch me");
      await a.run("task", "claim");
    });
    await a.there(async () => {
      const ctx = store.open(a.dir);
      const st = inbox.state(store.read(ctx).files);
      const who = { name: "claude-watch", epoch: st.agents.get("claude-watch").epoch };
      const go = (h) => withNow(at(h), () => watch(ctx, who, st));
      assert.equal(await go(1), null);
      await withNow(at(2.99), () => branches(ctx, st.tasks)); // a board that is open looks too
      assert.equal((await go(3)).asked.length, 1, "also about its own");
      assert.equal(await go(3.05), null, "looked 3 min ago");
      assert.equal((await go(3.2))?.asked.length ?? 0, 0, "asked already");
    });
  });

  test("a listener delivers first, and looks after the queue when nothing waits", async () => {
    const [a, b] = [w.agent("claude", "sess-b6", { dir: w.clone("f"), machine: "f" }), w.agent("codex", "thread-b7", { dir: w.clone("g"), machine: "g" })];
    let id;
    await withNow(at(0), async () => {
      await a.join("--as", "claude-ear");
      await b.join("--as", "codex-gone");
      id = /^Added task ([0-9a-f-]{36})/.exec(await a.run("task", "add", "Gone quiet"))[1];
      await b.run("task", "claim", id);
    });
    const hear = (h) => withNow(at(h), () => a.there(() => listen("claude", { session_id: a.sid, cwd: a.dir }, { host: process.pid, tickMs: 50, deadline: Date.now() + 2500 })));
    const asked = () => one(store.read(store.open(a.dir)).files, id).askedAt;
    await withNow(at(2.9), () => b.run("send", a.name, "--subject", "Look", "--body", "please"));
    await withNow(at(2.95), () => a.run("who")); // a listener's look at the remote may be some seconds old
    assert.match(await hear(3), /Look/);
    assert.equal(asked(), undefined);
    assert.doesNotMatch(await hear(3), /Gone quiet/);
    assert.equal(asked(), at(3));
  });
});

test("columns: wide characters, marks and cuts", () => {
  assert.equal(widthOf("日本a"), 5);
  assert.equal(widthOf("e\u0301"), 1);
  assert.equal(fit("日本語", 4), "日… ");
  assert.equal(widthOf(fit("日本語", 4)), 4);
  assert.deepEqual(wrap("one two three four", 8, 2), ["one two", "three f…"]);
  assert.deepEqual(wrap("", 8, 2), []);
});
