// Use case: tests/use-cases/collab-heartbeat.md
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { HOME, told, world } from "../helpers/world.mjs";
import { main } from "../../skills/collab/lib/cli.mjs";
import { RRULE, codexAutomation, codexPrompt } from "../../skills/collab/lib/heartbeat.mjs";
import { OUT_OF_WAKES, RENEW_TEXT, listen } from "../../skills/collab/lib/hooks.mjs";
import { updateRecord } from "../../skills/collab/lib/machine.mjs";

const w = world();
after(() => w.cleanup());
const claude = w.agent("claude", "sess-h1", { dir: w.clone("a") });
const codex = w.agent("codex", "thread-h1", { dir: w.clone("b") });
const other = w.agent("other", null, { dir: w.clone("c") });
const set = (a, fn) => updateRecord(a.record().key, a.name, fn);
const wakes = (a) => a.record().budget?.wakes ?? 20;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR_MS = 3_600_000;
const sent = (out) => Number(/Sent #(\d+)/.exec(out)[1]);

// The Codex app's automations, as it keeps them.
const automations = path.join(HOME, ".codex", "automations");
function automation(id, { thread = "thread-h1", status = "ACTIVE", kind = "heartbeat" } = {}) {
  mkdirSync(path.join(automations, id), { recursive: true });
  writeFileSync(path.join(automations, id, "automation.toml"), `version = 1\nid = "${id}"\nkind = "${kind}"\nname = "collab heartbeat"\nprompt = "x"\nstatus = "${status}"\nrrule = "${RRULE}"\ntarget_thread_id = "${thread}"\ncreated_at = 1\nupdated_at = 1\n`);
}
const noApp = () => rmSync(automations, { recursive: true, force: true });

const listenOf = (a, opts) => a.there(() => listen(a.tool, { session_id: a.sid, cwd: a.dir }, { host: process.pid, ...opts }));

test("4: Codex joins with the how-to for a heartbeat automation; join knows one it has", async () => {
  const out = await codex.join();
  assert.match(out, /Heartbeat: Codex's desktop app can't always be woken from outside, so give this thread a heartbeat now, as part of joining/);
  assert.match(out, /automation_update\), make a heartbeat automation that targets this thread, every 15 minutes \(rrule FREQ=MINUTELY;INTERVAL=15\)/);
  assert.match(out, /\n\[collab\] Heartbeat \(Codex automation\): check this repo's collab with node ".*" inbox\. .*delete this heartbeat automation\.\n/);
  assert.match(out, /Without that tool \(the Codex CLI\), skip this\./);
  await claude.join();
  const o = await other.run("join", "--tool", "other");
  other.name = /^You are ([a-z0-9-]+) in /.exec(o)[1];
  assert.doesNotMatch(await claude.run("join", "--tool", "claude"), /Heartbeat:/, "only Codex makes an automation");

  automation("other-thread", { thread: "thread-zz" });
  assert.match(await codex.run("join", "--tool", "codex"), /give this thread a heartbeat now/, "another thread's automation isn't this one's");
  automation("collab-heartbeat", { status: "PAUSED" });
  assert.match(await codex.run("join", "--tool", "codex"), /Heartbeat: this thread's automation collab-heartbeat is paused, so asks may sit while it is idle\. It is turned off: ask your user before you turn it on again\./);
  automation("collab-heartbeat");
  assert.deepEqual(codexAutomation("thread-h1"), { id: "collab-heartbeat", status: "ACTIVE" });
  assert.match(await codex.run("join", "--tool", "codex"), /Heartbeat: this thread has one \(automation collab-heartbeat\), so asks don't sit while it is idle\./);
});

let held1;
test("1, 3: an idle agent that holds an ask is woken by its listener, for a wake-up", async () => {
  const n = held1 = sent(await codex.run("send", claude.name, "--subject", "Build N04", "--body", "the composer entry"));
  await claude.run("inbox");
  const before = wakes(claude);
  const t0 = Date.now();
  const text = await listenOf(claude, { beatMs: 1500, deadline: Date.now() + 15_000 });
  assert.ok(Date.now() - t0 >= 1500, "not before the session has been idle that long");
  assert.match(text, new RegExp(`^\\[collab\\] Heartbeat: you \\(${claude.name}\\) went idle while you still hold #${n} \\(ask from ${codex.name}, picked up .* ago: Build N04\\)\\. Keep going on it\\.`));
  assert.match(text, new RegExp(`If you can't finish it, answer with what you have and why: node ".*" reply ${n} --body "\\.\\.\\."`));
  assert.match(text, /If you are waiting for something outside the collab \(CI, your user\), say so in one line and end your turn\./);
  assert.equal(wakes(claude), before - 1, "a heartbeat costs a wake-up");
});

test("2: no heartbeat in a turn, while waiting for an answer, or too soon", async () => {
  // A turn starts while the listener of an earlier one still runs (Claude Code).
  const busy = listenOf(claude, { beatMs: 1500, deadline: Date.now() + 4000 });
  await sleep(500);
  await claude.hook("prompt", { prompt: "keep going" });
  assert.equal(await busy, RENEW_TEXT);

  // It waits for the answer to an ask of its own.
  const mine = sent(await claude.run("send", other.name, "--subject", "Check the links", "--body", "in the README"));
  assert.equal(await listenOf(claude, { beatMs: 1000, deadline: Date.now() + 3500 }), RENEW_TEXT);
  await claude.run("done", String(mine));

  // It hasn't been idle for 15 minutes.
  assert.equal(await listenOf(claude, { deadline: Date.now() + 3000 }), RENEW_TEXT);
});

test("3: with no wake-ups left, no heartbeat", async () => {
  set(claude, (r) => { r.budget = { wakes: 0, sends: 40 }; });
  assert.equal(await listenOf(claude, { beatMs: 1000, deadline: Date.now() + 3500 }), RENEW_TEXT);
  await claude.hook("prompt", { prompt: "go on" });
  assert.equal(wakes(claude), 20);
});

test("2: an agent that holds nothing isn't woken", async () => {
  await claude.run("reply", String(held1), "--body", "done on feat/n04");
  assert.equal(await listenOf(claude, { beatMs: 1000, deadline: Date.now() + 3500 }), RENEW_TEXT);
});

let held6;
test("6: the automation's prompt is a wake: it names held asks, pays, and doesn't refill", async () => {
  const n = held6 = sent(await claude.run("send", codex.name, "--subject", "Your user says: merge", "--body", "R7a"));
  await codex.run("inbox");
  set(codex, (r) => { r.budget = { wakes: 5, sends: 40 }; });
  const out = told(await codex.hook("prompt", { prompt: codexPrompt(codex.record()) }));
  assert.match(out, new RegExp(`\\[collab\\] Heartbeat: you \\(${codex.name}\\) went idle while you still hold #${n} \\(ask from ${claude.name}, picked up .* ago\\)\\. Keep going on it\\.`));
  assert.doesNotMatch(out, /merge|R7a/, "another agent's words never come in the user's voice");
  assert.doesNotMatch(out, new RegExp(`Open in your inbox: #${n} `), "named once");
  assert.equal(wakes(codex), 4, "it paid one, and refilled none");

  // A heartbeat its listener queued (codex queue) comes back as a prompt: it was paid for already.
  const queued = told(await codex.hook("prompt", { prompt: `[collab] Heartbeat: you (${codex.name}) went idle while you still hold #${n} (ask from ${claude.name}, picked up 20 min ago). Keep going on it.` }));
  assert.doesNotMatch(queued, /Heartbeat: you/, "not named a second time");
  assert.equal(wakes(codex), 4, "not paid twice, and not refilled");

  set(codex, (r) => { r.budget = { wakes: 0, sends: 40 }; });
  assert.equal(told(await codex.hook("prompt", { prompt: codexPrompt(codex.record()) })), OUT_OF_WAKES);
  assert.match(OUT_OF_WAKES, /Don't check the inbox or take up work for this heartbeat: end your turn in one line\./);
  await codex.hook("prompt", { prompt: "go on" });
  assert.equal(wakes(codex), 20, "Zach's own prompt refills as before");
});

test("7: a Codex thread with an automation gets no listener heartbeat; without one it does", async () => {
  assert.equal(await listenOf(codex, { beatMs: 1000, deadline: Date.now() + 3500 }), RENEW_TEXT);
  rmSync(path.join(automations, "collab-heartbeat"), { recursive: true, force: true });
  const text = await listenOf(codex, { beatMs: 1000, deadline: Date.now() + 15_000 });
  assert.match(text, new RegExp(`^\\[collab\\] Heartbeat: you \\(${codex.name}\\) went idle while you still hold #\\d+ \\(ask from ${claude.name}, picked up .* ago\\)\\.`));
});

test("5: Codex's prompt hook reminds a thread without an automation, every 6 hours at most", async () => {
  // Joining told it a moment ago.
  set(codex, (r) => { r.beatToldAt = new Date().toISOString(); });
  assert.doesNotMatch(told(await codex.hook("prompt", { prompt: "hi" })), /give this thread a heartbeat/);
  set(codex, (r) => { r.beatToldAt = new Date(Date.now() - 7 * HOUR_MS).toISOString(); });
  assert.match(told(await codex.hook("prompt", { prompt: "hi" })), /\[collab\] Heartbeat: Codex's desktop app can't always be woken from outside, so give this thread a heartbeat now/);
  assert.doesNotMatch(told(await codex.hook("prompt", { prompt: "hi" })), /give this thread a heartbeat/, "once");

  set(codex, (r) => { r.beatToldAt = null; });
  automation("collab-heartbeat", { status: "PAUSED" });
  assert.doesNotMatch(told(await codex.hook("prompt", { prompt: "hi" })), /give this thread a heartbeat/, "its user paused it");
  noApp();
  assert.doesNotMatch(told(await codex.hook("prompt", { prompt: "hi" })), /give this thread a heartbeat/, "no Codex app here");
});

test("8: collab wait names the asks an agent still holds", async () => {
  const n = sent(await claude.run("send", other.name, "--subject", "Write the changelog", "--body", "for 0.6.0"));
  await other.run("--as", other.name, "inbox");
  const waitFor = (quietWaitMs) => other.there(async () => {
    let out = "";
    const code = await main(["--as", other.name, "wait", "--for", "2s"], { cwd: other.dir, env: other.env, out: (s) => { if (s) out += `${s}\n`; }, err: () => {}, stdin: () => "", quietWaitMs });
    return { code, out };
  });
  const before = wakes(other);
  const r = await waitFor(0);
  assert.equal(r.code, 0);
  assert.match(r.out, new RegExp(`\\[collab\\] Heartbeat: you \\(${other.name}\\) went idle while you still hold #${n} \\(ask from ${claude.name}, picked up .* ago: Write the changelog\\)`));
  assert.equal(wakes(other), before - 1);
  assert.match((await waitFor(60_000)).out, /No message in 2s\./, "a short wait doesn't beat");
});

test("6: an automation heartbeat with nothing to act on costs nothing", async () => {
  await codex.run("reply", String(held6), "--body", "R7a is on feat/r7a");
  const before = wakes(codex);
  const out = told(await codex.hook("prompt", { prompt: codexPrompt(codex.record()) }));
  assert.doesNotMatch(out, /Heartbeat: you/);
  assert.equal(wakes(codex), before, "an open answer to clear isn't a reason to wake");
});

test("9: a Codex agent that leaves is told to delete its automation", async () => {
  automation("collab-heartbeat");
  assert.match(await codex.run("leave"), /Delete this thread's collab heartbeat \(automation collab-heartbeat\) now with your automation tool \(automation_update\)/);
  const again = w.agent("codex", "thread-h2", { dir: w.clone("d") });
  await again.join();
  assert.doesNotMatch(await again.run("leave"), /heartbeat/, "this thread has none");
});
