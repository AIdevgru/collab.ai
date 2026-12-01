// Use case: tests/use-cases/collab-lost-agents.md
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { told, world } from "../helpers/world.mjs";
import { withNow } from "../helpers/clock.mjs";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import { readTip, updateRecord, writeJson } from "../../skills/collab/lib/machine.mjs";
import * as store from "../../skills/collab/lib/store.mjs";
import path from "node:path";

const w = world();
after(() => w.cleanup());
const dir = w.clone("a");
const claude = w.agent("claude", "sess-1", { dir });
const codex = w.agent("codex", "thread-1", { dir: w.clone("b"), machine: "b" });
const zach = w.agent("human", null, { dir });

const T0 = Date.parse("2026-11-30T10:00:00Z");
const at = (min, fn) => withNow(new Date(T0 + min * 60_000).toISOString(), fn);
const state = () => inbox.state(store.read(store.open(dir)).files);
const boxOf = (a) => inbox.boxOf(state(), a.name).map((m) => `${m.box} ${m.kind}`);
// The hooks look at the remote at most once a minute by the real clock: make the last look old.
const look = (a) => a.there(() => {
  const { key } = store.open(a.dir);
  const t = readTip(key);
  if (t) writeJson(path.join(a.home, "repos", key, "tip.json"), { ...t, at: 1 });
});
const prompt = async (a) => {
  await look(a);
  return told(await a.hook("prompt", { prompt: "go on" }));
};

test("1: an ask nobody picks up is reported once", async () => {
  await at(0, async () => {
    await claude.join();
    await codex.join("--as", "birch");
    await claude.run("send", "birch", "--subject", "Tests for slugify", "--body", "please");
  });
  await at(9, async () => assert.doesNotMatch(await prompt(claude), /not picked up/));
  await at(11, async () => {
    const t = await prompt(claude);
    assert.match(t, /About messages you \(claude-\w+\) sent, from the collab program/);
    assert.match(t, /#1 \(Tests for slugify\) was not picked up by birch in 11 min; last seen 11 min ago.*take it back with collab done 1/);
    assert.doesNotMatch(await prompt(claude), /not picked up/, "once");
  });
});

test("2: picked up, then nothing for half an hour", async () => {
  await at(12, () => codex.run("inbox"));
  await at(41, async () => assert.doesNotMatch(await prompt(claude), /no answer yet/));
  await at(43, async () => {
    assert.match(await prompt(claude), /#1 .* was picked up by birch 31 min ago and has no answer yet; last seen 31 min ago/);
    assert.doesNotMatch(await prompt(claude), /no answer yet/);
  });
});

test("2: an agent that works on it stays visibly alive", async () => {
  await at(44, () => prompt(codex));
  assert.equal(state().agents.get("birch").seenAt, new Date(T0 + 44 * 60_000).toISOString());
  await at(50, () => prompt(codex));
  assert.equal(state().agents.get("birch").seenAt, new Date(T0 + 44 * 60_000).toISOString(), "not at every prompt");
  await at(60, async () => {
    await prompt(codex);
    assert.match(await claude.run("who"), /birch: .*seen 0 min ago/);
  });
});

test("3: taking an ask back", async () => {
  await at(61, async () => {
    assert.match(await claude.run("done", "1"), /Took #1 back from birch\. It had been picked up, so they are told to stop/);
    assert.match(await codex.run("inbox"), /\(notice\): Withdrawn: Tests for slugify[\s\S]*took #1 back: stop working on it/);
    assert.match((await codex.try("reply", "1", "--body", "done!")).err, /#1 is not in your inbox/);
    assert.deepEqual(boxOf(codex), []);
  });
});

test("4: an agent that won't do it says so", async () => {
  await at(62, async () => {
    const out = await claude.run("send", "birch", "--body", "deploy it");
    const n = /#(\d+)/.exec(out)[1];
    await codex.run("inbox");
    assert.match((await codex.try("done", n)).err, /waits for an answer/);
    await codex.run("done", n, "--drop");
    assert.match(await claude.run("inbox"), new RegExp(`birch answers #${n}: Not done: deploy it[\\s\\S]*dropped your #${n} without doing it`));
    const m = inbox.boxOf(state(), claude.name)[0];
    await claude.run("done", String(m.n));
  });
});

test("5: leaving sends unanswered asks back", async () => {
  await at(63, async () => {
    await claude.run("send", "birch", "--body", "one more");
    await codex.run("send", claude.name, "--body", "and one for you");
    await claude.run("inbox");
    assert.match(await codex.run("leave"), new RegExp(`birch left\\. Unanswered asks went back to ${claude.name}`));
    const out = await claude.run("inbox");
    assert.match(out, /answers #\d+ \(no longer here\): Not done: one more[\s\S]*birch left before answering/);
    assert.match(out, /\(notice\) \(no longer here\): Withdrawn: and one for you/);
    assert.match(await codex.run("inbox").catch((e) => e.message), /hasn't joined this repo's collab/);
    for (const m of inbox.boxOf(state(), claude.name)) await claude.run("done", String(m.n));
  });
});

test("6: removing a dead session", async () => {
  await at(64, () => codex.join("--as", "birch"));
  await at(100, async () => {
    const r = await claude.try("remove", "birch");
    assert.equal(r.code, 2);
    assert.match(r.err, /birch was seen 36 min ago, so it may be alive\. Your user can remove it/);
    assert.match((await claude.try("remove", claude.name)).err, /that is you/);
    assert.match((await claude.try("remove", "nobody")).err, /no participant called nobody/);
    assert.match(await zach.run("remove", "birch"), /Removed birch/);
  });
  await at(101, () => codex.join("--as", "birch"));
  await at(170, async () => assert.match(await claude.run("remove", "birch"), /Removed birch/));
});

test("7-8: unseen for two days, removed by the next join, and told when it comes back", async () => {
  await at(180, async () => {
    await codex.join("--as", "birch");
    await claude.run("send", "birch", "--body", "over the weekend");
  });
  await at(180 + 48 * 60 - 10, () => claude.run("send", "birch", "--fyi", "--body", "I am still here"));
  await at(180 + 48 * 60 + 5, async () => {
    const dan = w.agent("claude", "sess-dan", { dir });
    assert.match(await dan.join("--as", "dan"), /Removed, unseen for two days: birch/);
    assert.match(await claude.run("inbox"), /birch was not seen for two days and was removed before answering/);
    assert.match(await prompt(codex), /You are no longer birch .*you were removed \(a participant unseen for two days is\).*join --tool codex --as birch/);
    assert.equal(await prompt(codex), "", "once");
    await dan.run("leave");
    for (const m of inbox.boxOf(state(), claude.name)) await claude.run("done", String(m.n));
  });
});

test("9: a new session takes a dead one's inbox over", async () => {
  await at(3100, async () => {
    await codex.join("--as", "birch");
    await claude.run("send", "birch", "--body", "half done");
    await codex.run("inbox");
    const next = w.agent("codex", "thread-2", { dir: w.clone("b"), machine: "c" });
    assert.match((await next.try("join", "--as", "birch")).err, /birch is taken.*if that session is dead.*join --as birch --take/);
    const out = await next.join("--as", "birch", "--take");
    assert.match(out, /Open in your inbox: #\d+ ask from claude-\w+.*half done/);
    const n = inbox.boxOf(state(), "birch")[0].n;
    await next.run("reply", String(n), "--body", "all done");
    assert.match(await claude.run("inbox"), /birch answers #\d+[\s\S]*all done/);
    assert.match((await codex.try("send", claude.name, "--body", "x")).err, /another session took that name over/);
    for (const m of inbox.boxOf(state(), claude.name)) await claude.run("done", String(m.n));
    await codex.join("--as", "birch", "--take");
  });
});

test("10: delivered to a session that crashed, and still there", async () => {
  await codex.run("send", claude.name, "--subject", "Lost", "--body", "the words that got lost");
  await look(claude);
  await claude.hook("prompt", { prompt: "x" }); // the tool dies before it reads this
  assert.match(await prompt(claude), /Open in your inbox: #\d+ ask from birch.*\(Lost\)/);
  const n = inbox.boxOf(state(), claude.name)[0].n;
  assert.match(await claude.run("show", String(n)), /the words that got lost/);
  await claude.run("reply", String(n), "--body", "found it");
  await codex.run("done", String(inbox.boxOf(state(), "birch")[0].n));
});

test("11: waiting for a message", async () => {
  updateRecord(claude.record().key, claude.name, (r) => { r.budget = { wakes: 5, sends: 5 }; });
  assert.match(await claude.run("wait", "--for", "200ms"), /^No message in 200ms\.$/m);
  const waiting = claude.run("wait", "--for", "60s");
  await codex.run("send", claude.name, "--body", "wake up");
  assert.match(await waiting, /birch asks you: wake up[\s\S]*\| wake up/);
  assert.equal(claude.record().budget.wakes, 3);
});

test("11: waiting ends when an ask of one's own is overdue", async () => {
  const now = Date.now();
  await withNow(new Date(now - 20 * 60_000).toISOString(), () => claude.run("send", "birch", "--body", "are you there"));
  assert.match(await claude.run("wait", "--for", "30s"), /#\d+ \(are you there\) was not picked up by birch in 20 min/);
});
