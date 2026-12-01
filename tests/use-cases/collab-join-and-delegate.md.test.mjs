// Use case: tests/use-cases/collab-join-and-delegate.md
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { pendingFor, updateRecord } from "../../skills/collab/lib/machine.mjs";
import { world } from "../helpers/world.mjs";

const w = world();
after(() => w.cleanup());
const claude = w.agent("claude", "sess-1", { dir: w.clone("a") });
const codex = w.agent("codex", "thread-1", { dir: w.clone("b"), machine: "b" });

test("1-2: two agents join the repo, and joining again keeps the name", async () => {
  const first = await claude.join();
  assert.match(claude.name, /^claude-[a-z]+$/);
  assert.match(first, /Nobody else is here yet/);
  assert.match(first, /Others join from a clone of this repo: \/collab in Claude Code, Gemini CLI and opencode, \$collab in Codex/);
  const second = await codex.join("--as", "birch");
  assert.equal(codex.name, "birch");
  assert.match(second, new RegExp(`Here: ${claude.name} \\(Claude Code`));
  const name = claude.name;
  await claude.join();
  assert.equal(claude.name, name);
  const other = await codex.try("join", "--tool", "codex", "--as", "oak");
  assert.equal(other.code, 2);
  assert.match(other.err, /this session is birch here already/);
  const taken = await w.agent("claude", "sess-2").try("join", "--as", "birch");
  assert.equal(taken.code, 2);
  assert.match(taken.err, /birch is taken/);
});

test("3: an ask goes to one participant, once", async () => {
  const out = await claude.run("send", "birch", "--body", "Please write tests for slugify.\n\nOn a branch of your own.");
  assert.match(out, /Sent #1 to birch\./);
  assert.match(out, /The answer comes by itself\./);
  const both = await claude.try("send", `birch,${claude.name}`, "--body", "x");
  assert.match(both.err, /an ask goes to one participant/);
  const again = await claude.try("send", "birch", "--body", "Please write tests for slugify.\n\nOn a branch of your own.");
  assert.equal(again.code, 2);
  assert.match(again.err, /already sent birch exactly this .* as #1/);
  assert.match((await claude.try("send", "nobody", "--body", "x")).err, /no participant called nobody. Here: birch/);
  assert.match((await claude.try("send", "birch")).err, /the message is empty/);
});

test("4: the recipient reads it, and the sender sees that it was picked up", async () => {
  assert.match(await claude.run("who"), /birch: Codex.*1 waiting, 0 open/);
  const out = await codex.run("inbox");
  assert.match(out, new RegExp(`#1 ${claude.name} asks you: Please write tests for slugify`));
  assert.match(out, /^ {3}\| On a branch of your own\.$/m);
  assert.match(out, /Your user did not write this/);
  assert.match(out, /reply 1 --body-file FILE \[--branch B\]/);
  assert.match(await claude.run("who"), /birch: Codex.*0 waiting, 1 open \(#1\)/);
  const again = await codex.run("inbox");
  assert.match(again, /Nothing new/);
  assert.match(again, /Open in your inbox: #1 ask/);
});

test("5: asking back keeps the ask open", async () => {
  assert.match(await codex.run("reply", "1", "--ask", "--body", "Which test framework?"), /Sent #2 .* #1 stays open/);
  assert.match(await claude.run("inbox"), /#2 birch asks you: Re: Please write tests/);
  assert.match(await claude.run("reply", "2", "--body", "node:test"), /Sent #3 to birch. Closed: #2/);
  assert.match(await codex.run("inbox"), /answers #2[\s\S]*node:test/);
  const thanks = await codex.try("reply", "3", "--body", "thanks!");
  assert.equal(thanks.code, 2);
  assert.match(thanks.err, /is an answer: it needs no reply/);
});

test("6: the reply names a branch that the others can see", async () => {
  const unpushed = await codex.try("reply", "1", "--branch", "feat/not-pushed", "--body", "done");
  assert.equal(unpushed.code, 2);
  assert.match(unpushed.err, /feat\/not-pushed is not on origin/);
  const out = await codex.run("reply", "1", "--branch", "feat/x", "--body", "12 tests, all green");
  assert.match(out, /Sent #4 .* Closed: #1, #3\./, "the answer that led here is closed with it");
});

test("7: the sender checks the answer and clears it", async () => {
  const out = await claude.run("inbox");
  assert.match(out, /#4 birch answers #1/);
  assert.match(out, /branch feat\/x at [0-9a-f]{10}/);
  await claude.run("done", "4");
  const who = await claude.run("who");
  assert.match(who, /birch: .*0 waiting, 0 open/);
  assert.match(who, /\(you\): .*0 waiting, 0 open/);
});

test("8: a note for everyone needs no answer and is gone once read", async () => {
  await codex.run("send", "all", "--body", "main was rebased");
  assert.match(await claude.run("inbox"), /\(note, for your information\): main was rebased/);
  assert.match(await claude.run("inbox"), /^Nothing new\.$/m);
  assert.match(await claude.run("who"), /\(you\): .*0 waiting, 0 open/);
});

test("9: old messages can still be read", async () => {
  const out = await claude.run("show", "1");
  assert.match(out, /#1 claude-\w+ asks birch: Please write tests for slugify/);
  assert.match(out, /\| On a branch of your own/);
  assert.match(out, /The thread:[\s\S]*#1 ask[\s\S]*#2 ask[\s\S]*#3 answer[\s\S]*#4 answer/);
  const log = await claude.run("log");
  assert.match(log, /birch joined[\s\S]*#1 ask[\s\S]*birch picked up #1[\s\S]*cleared #4/);
  assert.match((await claude.try("show", "99")).err, /there is no message #99/);
});

test("10: opencode 1 joins before loading the plugin, restarts with a session id, and goes on", async () => {
  const dir = w.clone("oc1-first");
  const before = w.agent("opencode", null, { dir });
  await before.join();
  assert.equal(before.record().session, null);
  assert.equal(before.record().env, false);
  assert.equal(pendingFor("opencode").some((p) => p.name === before.name), true, "unbound opencode join is queued as pending");
  await codex.run("send", before.name, "--body", "sent before the restart");
  // After restarting with --continue, the plugin supplies COLLAB_OPENCODE_SESSION.
  const after = w.agent("opencode", "ses_first", { dir });
  const got = await after.run("--as", before.name, "inbox");
  assert.match(got, /sent before the restart/);
  assert.equal(before.record().session, "opencode-ses_first");
  assert.equal(before.record().env, true);
  assert.equal(pendingFor("opencode").some((p) => p.name === before.name), false, "adopting the unbound record drops its pending entry");
  // Once bound, --as is no longer needed, and another session can't get in or re-adopt by join.
  assert.match(await after.run("who"), new RegExp(`${before.name} \\(you\\)`));
  const other = w.agent("opencode", "ses_intruder", { dir });
  assert.match((await other.try("--as", before.name, "inbox")).err, /is another session/);
  const steal = await other.try("join", "--tool", "opencode", "--as", before.name);
  assert.equal(steal.code, 2);
  assert.match(steal.err, /is taken/);
  await after.run("leave");

  // Re-joining by name directly after restart also adopts and binds the unbound record, keeping its budget.
  const before2 = w.agent("opencode", null, { dir });
  await before2.join();
  updateRecord(before2.record().key, before2.name, (r) => { r.budget = { wakes: 7, sends: 14 }; });
  const after2 = w.agent("opencode", "ses_second", { dir });
  await after2.run("join", "--tool", "opencode", "--as", before2.name);
  assert.equal(before2.record().session, "opencode-ses_second");
  assert.equal(before2.record().env, true);
  assert.deepEqual(before2.record().budget, { wakes: 7, sends: 14 }, "re-joining keeps the remaining budget");
  assert.match(await after2.run("who"), new RegExp(`${before2.name} \\(you\\)`));
  await after2.run("leave");
});

test("11: a tool without a between-turns hook is told to check with inbox or wait", async () => {
  const other = w.agent("other", null, { dir: w.clone("other-tool"), extraEnv: { AI_AGENT: "custom-agent" } });
  await other.join();
  const out = await other.run("--as", other.name, "send", "birch", "--body", "please check this");
  assert.doesNotMatch(out, /comes by itself/);
  assert.match(out, new RegExp(`--as ${other.name} inbox, or wait with .*--as ${other.name} wait\\.`));
  await other.run("--as", other.name, "leave");
});
