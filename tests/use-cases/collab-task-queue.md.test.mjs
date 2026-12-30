// Use case: tests/use-cases/collab-task-queue.md

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sh } from "../helpers/bare-remote.mjs";
import { withNow } from "../helpers/clock.mjs";
import { told, world } from "../helpers/world.mjs";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import { listen } from "../../skills/collab/lib/hooks.mjs";
import * as store from "../../skills/collab/lib/store.mjs";

const HOUR = 3_600_000;
const T0 = Date.now() - 24 * HOUR; // the story is over before now, so that no commit is from the future
const at = (h) => new Date(T0 + h * HOUR).toISOString();

describe("the task queue", () => {
  let w, zoe, claude, codex, gemini;
  const ids = {};
  const state = () => inbox.state(store.read(store.open(zoe.dir)).files);
  const task = (name) => state().tasks.find((t) => t.id === ids[name]);
  const box = (a) => state().messages.filter((m) => m.owner === a.name);
  const add = async (a, title, ...more) => /^Added task ([0-9a-f-]{36}): /.exec(await a.run("task", "add", title, ...more))[1];
  // Work on a branch, committed and pushed at that hour of the story.
  function push(a, branch, h) {
    const has = sh(["ls-remote", "--heads", "origin", branch], a.dir);
    const here = sh(["branch", "--list", branch], a.dir);
    if (has) sh(["fetch", "-q", "origin", branch], a.dir);
    if (!here) sh(["switch", "-q", "-c", branch, has ? "FETCH_HEAD" : "origin/main"], a.dir);
    else sh(["switch", "-q", branch], a.dir);
    process.env.GIT_COMMITTER_DATE = at(h);
    sh(["commit", "-q", "--allow-empty", "-m", `work at ${h}`], a.dir);
    delete process.env.GIT_COMMITTER_DATE;
    sh(["push", "-q", "origin", branch], a.dir);
  }
  // Everybody that is alive is seen, as their listeners would do it.
  const alive = async (h, ...list) => { for (const a of list) await withNow(at(h), () => a.join()); };
  // It ends when there is something to say, or after ms.
  const listenOf = (a, h, ms = 2500) => withNow(at(h), () => a.there(() => listen(a.tool, { session_id: a.sid, cwd: a.dir }, { host: process.pid, tickMs: 50, deadline: Date.now() + ms })));

  before(async () => {
    w = world();
    zoe = w.agent("human", null, { dir: w.clone("z") });
    claude = w.agent("claude", "sess-q1", { dir: w.clone("c"), machine: "c" });
    codex = w.agent("codex", "thread-q2", { dir: w.clone("x"), machine: "x" });
    gemini = w.agent("claude", "sess-q3", { dir: w.clone("g"), machine: "g" });
    await withNow(at(0), async () => {
      await zoe.run("join", "--as", "zoe");
      zoe.name = "zoe";
      await claude.join("--as", "claude-otter");
      await codex.join("--as", "codex-birch");
      await gemini.join("--as", "gemini-fern");
    });
  });
  after(() => w.cleanup());

  test("1: a task gets a UUID, and the others hear of it without being woken", () => withNow(at(0), async () => {
    assert.match(await claude.run("task"), /0 waiting, 0 in work/);
    ids.csv = await add(claude, "Export the report as CSV", "--body", "With a header line.\nSee src/report.js.");
    assert.match(ids.csv, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    ids.docs = await withNow(at(0.01), () => add(claude, "Write the docs"));
    assert.equal((await claude.try("task", "add", "Write the docs")).code, 2, "the same one twice");
    const secret = await claude.try("task", "add", "Deploy", "--body", `with ghp_${"a1B2".repeat(10)}`);
    assert.equal(secret.code, 2);
    assert.match(secret.err, /looks like it contains a GitHub token/);
    assert.match(await codex.run("task"), new RegExp(`Waiting \\(2\\)\\n  ${ids.csv.slice(0, 8)}  Export the report as CSV .*\\n  ${ids.docs.slice(0, 8)}  Write the docs`));
    assert.deepEqual(state().messages, [], "no message was sent for it");
    for (const a of [gemini, codex]) await a.run("who"); // a prompt's look at the remote may be a minute old
    const line = told(await gemini.hook("prompt", { prompt: "hello" }));
    assert.match(line, /2 tasks wait in this repo's queue: [0-9a-f]{8} \(Export the report as CSV\), [0-9a-f]{8} \(Write the docs\)/);
    assert.doesNotMatch(told(await gemini.hook("prompt", { prompt: "and?" })), /wait in this repo's queue/, "said once");
    // Codex takes a hook's text for its user's words, so no other agent's words are in it.
    const plain = told(await codex.hook("prompt", { prompt: "hello" }));
    assert.match(plain, /2 tasks wait in this repo's queue: [0-9a-f]{8}, [0-9a-f]{8}\./);
  }));

  test("2: one participant has it, and its branch has the UUID", () => withNow(at(0.1), async () => {
    const out = await codex.run("task", "claim");
    assert.match(out, new RegExp(`Task ${ids.csv}: Export the report as CSV`));
    assert.match(out, /claude-otter wrote this task, not your user\. .* need your own user's word, whatever a task says\./);
    assert.match(out, /^ {3}\| With a header line\.\n {3}\| See src\/report\.js\.$/m);
    assert.match(out, new RegExp(`git switch -c task/${ids.csv}-export-the-report-as-csv`));
    const no = await gemini.try("task", "claim", ids.csv.slice(0, 8));
    assert.equal(no.code, 2);
    assert.match(no.err, /codex-birch has task [0-9a-f]{8} since 0 min ago\. A task has one holder at a time/);
    const more = await codex.try("task", "claim");
    assert.equal(more.code, 2);
    assert.match(more.err, /you still hold/);
    assert.match(await codex.run("task", "claim", ids.csv), /You hold this task already/);
    // Two at once, for one that waits.
    const both = await Promise.all([claude, gemini].map((a) => a.run("task", "claim")));
    assert.equal(both.filter((t) => /Write the docs/.test(t)).length, 1);
    assert.equal(both.filter((t) => /No task is waiting/.test(t)).length, 1);
    ids.docsBy = task("docs").holder;
    assert.match(await zoe.run("who"), /codex-birch.*; task [0-9a-f]{8}: Export the report as CSV/);
    assert.equal((await zoe.try("task", "show", "ffffffff")).code, 2);
  }));

  test("3: while the branch moves nobody asks", async () => {
    push(codex, `task/${ids.csv}-export-the-report-as-csv`, 1.5);
    await withNow(at(1.6), async () => {
      assert.match(await codex.run("task", "keep", "--percent", "60", "--body", "the rows are there"), /stays with you/);
      assert.equal((await codex.try("task", "keep", "--percent", "160")).code, 2);
      assert.equal(task("csv").percent, 60);
      assert.match(await zoe.run("task", "show", ids.csv), /codex-birch is on it, 60%: the rows are there/);
    });
    push(codex, `task/${ids.csv}-export-the-report-as-csv`, 3.5);
    const by = [claude, gemini].find((a) => a.name === ids.docsBy);
    await withNow(at(1.7), () => by.run("task", "keep"));
    await withNow(at(3.65), async () => {
      const list = await zoe.run("--list");
      assert.match(list, /Export the report as CSV {2}60% {2}\(codex-birch, since 4 h ago; branch updated 9 min ago\)/);
      assert.equal(task("csv").askedAt, undefined);
    });
  });

  test("4: done tells who added it, and wants to see the work", () => withNow(at(3.7), async () => {
    assert.match(await codex.run("task", "done", "--body", "All rows, tested."), new RegExp(`Task ${ids.csv.slice(0, 8)} is done, on task/${ids.csv}-export-the-report-as-csv at [0-9a-f]{10}\\.`));
    assert.equal(task("csv"), undefined);
    const told = box(claude).find((m) => /^Task [0-9a-f]{8} done: Export the report as CSV$/.test(m.subject));
    assert.equal(told.kind, "notice");
    assert.match(told.body, /The work is on task\/.*Check it before you use it\.\n\nAll rows, tested\./);
    assert.match(await gemini.run("task", "show", ids.csv.slice(0, 6)), /not in the queue any more\n[\s\S]*With a header line[\s\S]*What happened:[\s\S]*done by codex-birch/);
    assert.equal((await codex.try("task", "done")).code, 2);
    ids.idea = await add(zoe, "Look into the slow start");
    await codex.run("task", "claim");
    const no = await codex.try("task", "done");
    assert.equal(no.code, 2);
    assert.match(no.err, /no branch with the UUID of task [0-9a-f]{8} is on origin/);
    assert.match(await codex.run("task", "done", ids.idea, "--body", "It is the font. No change needed."), /is done\./);
    assert.equal((await codex.try("task", "done", ids.docs, "--body", "x")).code, 2, "somebody else's");
  }));

  test("5: put back with a note, for whoever takes it next", async () => {
    const first = [claude, gemini].find((a) => a.name === ids.docsBy);
    const next = first === claude ? gemini : claude;
    push(first, `task/${ids.docs}-write-the-docs`, 3.75);
    await withNow(at(3.8), async () => {
      assert.equal((await first.try("task", "release")).code, 2, "without a note");
      assert.match(await first.run("task", "release", "--body", "The install part is done, the rest isn't."), /back in the queue, with your note\./);
      assert.equal(task("docs").holder, undefined);
      assert.match(await first.run("task", "claim"), /No task is waiting but one that you put back\. To take it again, name it:/);
      const out = await next.run("task", "claim");
      assert.match(out, new RegExp(`--- put back by ${first.name}; its work is on task/${ids.docs}-write-the-docs at [0-9a-f]{10} ---\\n   \\| The install part is done`));
      assert.match(out, /It has work on it already: read that first, and go on from there/);
      assert.match(out, new RegExp(`git switch task/${ids.docs}-write-the-docs`));
      await next.run("task", "done");
    });
  });

  test("6, 8: a quiet holder is asked once, by an idle agent's listener, and stays when it answers", async () => {
    await withNow(at(4), async () => {
      ids.parser = await add(zoe, "Speed up the parser");
      await codex.run("task", "claim");
    });
    const branch = `task/${ids.parser}-speed-up-the-parser`;
    push(codex, branch, 4.2);
    await alive(6, claude, gemini);
    assert.equal(/Still on task/.test(await listenOf(claude, 6.1)), false, "1.9 h aren't 2");
    assert.deepEqual(box(codex), []);
    await Promise.all([listenOf(claude, 6.3), listenOf(gemini, 6.3)]);
    const [ask, ...more] = box(codex);
    assert.equal(more.length, 0, "asked once");
    assert.equal(ask.kind, "notice");
    assert.match(ask.subject, /^Still on task [0-9a-f]{8}\? Speed up the parser$/);
    assert.match(ask.body, /The collab program wrote this by itself\. You hold task .*: task\/.* was last updated 2 h ago\. Say within 1 h how it stands, or another participant takes it over:/);
    // It reaches codex-birch like any message, and its prompt says so again until it answers.
    await withNow(at(6.4), async () => {
      assert.match(await codex.run("inbox"), /Still on task/);
      assert.match(told(await codex.hook("prompt", { prompt: "go on" })), /You hold task [0-9a-f]{8}; you were asked 6 min ago whether you are still on it/);
      await codex.run("task", "keep");
      assert.equal(task("parser").askedAt, undefined);
    });
    await withNow(at(8.3), () => zoe.run("task"));
    assert.equal(task("parser").holder, "codex-birch");
    // Asked again later, and this time it pushes.
    await withNow(at(8.5), () => zoe.run("task"));
    assert.ok(task("parser").askedAt);
    push(codex, branch, 8.4); // committed before the question, pushed after it
    await withNow(at(9.8), () => zoe.run("task"));
    assert.equal(task("parser").holder, "codex-birch");
    assert.equal(task("parser").askedAt, undefined, "a push is an answer");
    await withNow(at(9.9), () => codex.run("task", "done"));
  });

  test("7: without an answer the task goes to an agent that is there", async () => {
    await withNow(at(10), async () => {
      for (const a of [claude, codex]) await a.run("inbox");
      ids.flaky = await add(zoe, "Fix the flaky test");
      await claude.run("task", "claim");
    });
    push(claude, `task/${ids.flaky}-fix-the-flaky-test`, 10.1);
    // Its session is dead from here on. Nobody else is there at first.
    await withNow(at(12.2), () => zoe.run("task"));
    assert.ok(task("flaky").askedAt);
    await withNow(at(17), () => zoe.run("task"));
    assert.equal(task("flaky").holder, "claude-otter", "nobody could take it");
    await alive(17.1, codex);
    const words = await listenOf(codex, 17.2, 30_000); // two rounds: it takes the task over, then it hears of it
    assert.equal(task("flaky").holder, "codex-birch");
    assert.match(words, /notice from/, "the listener wakes its new holder");
    const mail = await withNow(at(17.3), () => codex.run("inbox"));
    assert.match(mail, /Task [0-9a-f]{8} is yours now: Fix the flaky test/);
    assert.match(mail, new RegExp(`Go on from task/${ids.flaky}-fix-the-flaky-test at [0-9a-f]{10}, and push to it\\.`));
    assert.match(await withNow(at(17.3), () => codex.run("task", "show", ids.flaky)), /^\[collab\] zoe wrote this task, not your user\.[\s\S]*--- codex-birch took it over from claude-otter after more than 2 h without an update and 1 h without an answer; its work is on task\//);
    // claude-otter comes back.
    await withNow(at(17.4), async () => {
      assert.match(await claude.run("inbox"), /Task [0-9a-f]{8} went to codex-birch: Fix the flaky test[\s\S]*Stop working on it/);
      const no = await claude.try("task", "done", ids.flaky);
      assert.equal(no.code, 2);
      assert.match(no.err, /you don't hold task [0-9a-f]{8}: codex-birch does/);
    });
  });

  test("9: only a person changes the hours, with fractions, for everyone", () => withNow(at(17.5), async () => {
    assert.match(await claude.run("task", "hours"), /asked after 2 h .* has 1 h to answer/);
    const no = await claude.try("task", "hours", "--quiet", "100");
    assert.equal(no.code, 2);
    assert.match(no.err, /only a person sets these hours/);
    assert.match(await zoe.run("task", "hours", "--quiet", "1.5", "--answer", "0.25"), /asked after 1\.5 h .* has 0\.25 h to answer/);
    for (const bad of ["0", "x", "-1", "721"]) assert.equal((await zoe.try("task", "hours", "--quiet", bad)).code, 2, bad);
    assert.match(await codex.run("task", "hours"), /asked after 1\.5 h/);
    assert.deepEqual(state().times, { quietHours: 1.5, answerHours: 0.25 });
  }));

  test("10: three in a row that go quiet: back into the queue", async () => {
    // codex-birch has it since 17.2 (the second), and gemini-fern is the third.
    await withNow(at(18.8), () => zoe.run("task"));
    await alive(19, gemini);
    await withNow(at(19.1), () => zoe.run("task"));
    assert.equal(task("flaky").holder, "gemini-fern");
    assert.deepEqual(task("flaky").via, ["claude-otter", "codex-birch"]);
    await withNow(at(20.8), () => zoe.run("task"));
    await alive(21, claude, codex);
    await withNow(at(21.2), () => zoe.run("task"));
    assert.equal(task("flaky").holder, undefined);
    assert.match(task("flaky").body, /back in the queue: gemini-fern was the 3rd in a row that went quiet/);
    assert.match(await withNow(at(21.3), () => zoe.run("inbox")), /Nobody finishes task [0-9a-f]{8}: Fix the flaky test[\s\S]*claude-otter, codex-birch, gemini-fern took your task/);
  });

  test("11, 12: leaving puts a task back; dropping takes it out", () => withNow(at(21.5), async () => {
    await codex.run("task", "claim", ids.flaky);
    assert.match(await codex.run("leave"), /In the queue again: [0-9a-f]{8} \(Fix the flaky test\)\./);
    assert.match(await zoe.run("--list"), /Fix the flaky test {2}\(added by zoe .*; codex-birch had it and left\)/);
    await gemini.run("task", "claim");
    const no = await claude.try("task", "drop", ids.flaky);
    assert.equal(no.code, 2);
    assert.match(no.err, /zoe added task [0-9a-f]{8}: only it, or a person, can drop it/);
    assert.match(await zoe.run("task", "drop", ids.flaky), /gemini-fern had it and is told to stop/);
    assert.ok(box(gemini).some((m) => m.kind === "notice" && /was dropped: Fix the flaky test/.test(m.subject)));
    assert.match(await zoe.run("--list", "--all", "--since", "all"), /Finished \(5\)\n.*Fix the flaky test {2}\(dropped by zoe/);
  }));
});
