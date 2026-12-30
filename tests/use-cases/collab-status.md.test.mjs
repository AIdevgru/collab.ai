// Use case: tests/use-cases/collab-status.md
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { told, world } from "../helpers/world.mjs";
import { withNow } from "../helpers/clock.mjs";
import { sh } from "../helpers/bare-remote.mjs";
import { readSummary, readTip, writeJson } from "../../skills/collab/lib/machine.mjs";
import * as store from "../../skills/collab/lib/store.mjs";

const { main } = await import("../../skills/collab/lib/cli.mjs");
const { segment } = await import("../../skills/collab/lib/statusline.mjs");

const w = world();
after(() => w.cleanup());
const dir = w.clone("a");
const claude = w.agent("claude", "sess-1", { dir });
const codex = w.agent("codex", "thread-1", { dir: w.clone("b"), machine: "b" });
const fern = w.agent("other", null, { dir: w.clone("c"), machine: "c", extraEnv: { AI_AGENT: "custom-agent" } });
const zach = w.agent("human", null, { dir });

// The views are taken "now"; everything before happened that many minutes earlier.
const BASE = Math.floor(Date.now() / 60_000) * 60_000;
const T = (min) => new Date(BASE + min * 60_000).toISOString();
const at = (min, fn) => withNow(T(min), fn);
const tipOf = () => { try { return sh(["rev-parse", "refs/collab/inbox"], w.repo.remote); } catch { return null; } };
// Make this machine's last look at the remote old, so the next one asks it.
const stale = (a) => a.there(() => {
  const { key } = store.open(a.dir);
  const t = readTip(key);
  if (t) writeJson(path.join(a.home, "repos", key, "tip.json"), { ...t, at: 1 });
});
let C; // claude's name

test("9: before anything was sent, it says so", async () => {
  await at(-1900, async () => {
    assert.equal(await zach.run("status"), "Nothing has been sent in this repo's collab yet.\n");
    const j = JSON.parse(await zach.run("status", "--json"));
    assert.equal(j.tip, null);
    assert.deepEqual(j.asks, { total: 0, finished: 0, inProgress: 0, percent: null });
  });
});

test("the work: three agents ask each other", async () => {
  await at(-1800, async () => {
    await claude.join("--as", "claude-otter"); // not a name by chance: that may be claude-birch
    C = claude.name;
    await codex.join("--as", "birch");
    await claude.run("send", "birch", "--subject", "Old cleanup", "--body", "x"); // #1
  });
  await at(-1795, () => codex.run("inbox"));
  await at(-1790, () => codex.run("reply", "1", "--branch", "feat/x", "--body", "done")); // #2
  await at(-200, () => fern.join("--as", "fern"));
  await at(-120, () => claude.run("send", "birch", "--subject", "Tests for slugify", "--body", "x")); // #3
  await at(-115, () => codex.run("inbox"));
  await at(-60, () => codex.run("reply", "3", "--branch", "feat/x", "--body", "added")); // #4
  await at(-50, () => codex.run("send", C, "--subject", "Migrate the config", "--body", "x")); // #5
  await at(-45, () => claude.run("inbox"));
  await at(-40, () => claude.run("reply", "5", "--ask", "--subject", "Pick a format", "--body", "YAML or TOML?")); // #6
  await at(-38, () => codex.run("inbox"));
  await at(-37, async () => {
    const out = await zach.run("status");
    assert.match(out, /^This repo's collab, the last 24 h: 1 of 3 asks finished \(33%\)$/m);
    assert.match(out, new RegExp(`#5 birch → ${C}\\s+Migrate the config\\s+working 8 min · asked back #6$`, "m"), "2: names the question back while it is open");
    assert.match(out, new RegExp(`#6 ${C} → birch\\s+Pick a format\\s+working 1 min$`, "m"));
  });
  await at(-35, () => codex.run("reply", "6", "--body", "YAML")); // #7
  await at(-30, () => claude.run("send", "fern", "--subject", "Old idea", "--body", "x")); // #8
  await at(-25, () => claude.run("done", "8"));
  await at(-20, () => claude.run("send", "birch", "--subject", "Deploy to staging", "--body", "x")); // #9
  await at(-19, () => codex.run("inbox"));
  await at(-18, () => codex.run("done", "9", "--drop")); // #10
  await at(-15, () => claude.run("send", "fern", "--subject", "Review the README", "--body", "x")); // #11
});

test("1-2: the asks in progress, and how many are finished", async () => {
  const before = tipOf();
  await at(0, async () => {
    const out = await zach.run("status");
    assert.match(out, /^This repo's collab, the last 24 h: 4 of 6 asks finished \(66%\)\n\nIn progress \(2\)\n/);
    assert.match(out, new RegExp(`^  #5 birch → ${C}\\s+Migrate the config\\s+working 45 min · overdue$`, "m"), "the question back is answered");
    assert.match(out, new RegExp(`^  #11 ${C} → fern\\s+Review the README\\s+waiting 15 min · not picked up$`, "m"));
    assert.doesNotMatch(out, /Old cleanup/, "finished before the window");
    assert.match(out, /\n\n4 finished: --all lists them, --verbose shows who did what\.\n$/);
    assert.match(await claude.run("status"), /4 of 6 asks finished/, "an agent may look too");
  });
  assert.equal(tipOf(), before, "nothing is written to the inbox");
});

test("3: --all lists the finished asks, newest first", async () => {
  const out = await at(0, () => zach.run("status", "--all"));
  const [finished, footer] = (out.split("\n\nFinished (4)\n")[1] ?? "").split("\n\n");
  assert.ok(finished, out);
  const lines = finished.split("\n");
  assert.equal(lines.length, 4, out);
  assert.equal(footer, "--verbose shows who did what.\n");
  assert.match(lines[0], new RegExp(`^  #9 ${C} → birch\\s+Deploy to staging\\s+not done: birch dropped it$`));
  assert.match(lines[1], new RegExp(`^  #8 ${C} → fern\\s+Old idea\\s+withdrawn by ${C}$`));
  assert.match(lines[2], new RegExp(`^  #6 ${C} → birch\\s+Pick a format\\s+answered in 5 min$`));
  assert.match(lines[3], new RegExp(`^  #3 ${C} → birch\\s+Tests for slugify\\s+answered in 1 h: feat/x$`));
  assert.doesNotMatch(out, /--all lists them/);
});

test("4: --verbose shows who did what", async () => {
  const out = await at(0, () => zach.run("status", "--verbose"));
  const who = out.split("\n\nWho did what\n")[1];
  assert.ok(who, out);
  assert.match(who, /^  birch \(Codex, [^)]*\): did 2 \(33 min on average\), 1 not done, asked 1$/m);
  assert.match(who, new RegExp(`^    did {9}#3 "Tests for slugify" for ${C}, in 1 h: feat/x$`, "m"));
  assert.match(who, new RegExp(`^ {16}#6 "Pick a format" for ${C}, in 5 min$`, "m"));
  assert.match(who, new RegExp(`^    not done {4}#9 "Deploy to staging" for ${C} \\(dropped it\\)$`, "m"));
  assert.match(who, new RegExp(`^    asked {7}#5 "Migrate the config" of ${C}: working$`, "m"));
  assert.match(who, new RegExp(`^  ${C} \\(Claude Code, [^)]*\\): working on 1, asked 5$`, "m"));
  assert.match(who, new RegExp(`^    working on {2}#5 "Migrate the config" from birch, 45 min$`, "m"));
  assert.match(who, /^    asked {7}#3 "Tests for slugify" of birch: answered\n {16}#6 "Pick a format" of birch: answered\n {16}#8 "Old idea" of fern: withdrawn\n {16}#9 "Deploy to staging" of birch: not done\n {16}#11 "Review the README" of fern: waiting$/m);
  assert.match(who, new RegExp(`^  fern \\([^)]*\\): 1 waiting\\n    waiting {5}#11 "Review the README" from ${C}, sent 15 min ago$`, "m"));
  assert.match(out, /\n\n4 finished: --all lists them\.\n$/);
});

test("5: --since and --agent", async () => {
  await at(0, async () => {
    assert.match(await zach.run("status", "--since", "2d"), /^This repo's collab, the last 2 days: 5 of 7 asks finished \(71%\)$/m);
    assert.match(await zach.run("status", "--since", "all", "--all"), /^This repo's collab, all time: 5 of 7 asks finished \(71%\)$[\s\S]*#1 \S+ → birch\s+Old cleanup\s+answered in 10 min: feat\/x$/m);
    assert.match(await zach.run("status", "--since", "10m"), /^This repo's collab, the last 10 min: 0 of 2 asks finished \(0%\)$/m, "asks still open count, however old");
    const since = await zach.run("status", "--since", T(-32));
    assert.match(since, new RegExp(`^This repo's collab, since ${T(-32).slice(0, 16).replace("T", " ")} UTC: 2 of 4 asks finished \\(50%\\)$`, "m"));
    const fernOnly = await zach.run("status", "--agent", "fern", "--all");
    assert.match(fernOnly, /^This repo's collab, asks to or from fern, the last 24 h: 1 of 2 asks finished \(50%\)$/m);
    assert.doesNotMatch(fernOnly, /birch/);
    assert.match(await zach.run("status", "--agent", "birch"), /asks to or from birch, the last 24 h: 3 of 4 asks finished \(75%\)/);
    assert.equal(await zach.run("status", "--agent", "nobody"), "No asks in this repo's collab, asks to or from nobody in the last 24 h (--since 7d or --since all looks further back).\n");
  });
});

test("6: --json", async () => {
  const j = JSON.parse(await at(0, () => zach.run("status", "--json")));
  assert.equal(j.since, T(-24 * 60));
  assert.equal(j.until, T(0));
  assert.equal(j.tip, tipOf());
  assert.equal(j.offline, null);
  assert.deepEqual(j.asks, { total: 6, finished: 4, inProgress: 2, percent: 66 });
  assert.deepEqual(j.inProgress.map((a) => [a.n, a.state, a.overdue]), [[5, "working", true], [11, "waiting", true]]);
  assert.deepEqual(j.inProgress[0].askedBack, [6]);
  assert.equal(j.inProgress[0].pickedAt, T(-45));
  assert.deepEqual(j.finished.map((a) => [a.n, a.state]), [[9, "not done"], [8, "withdrawn"], [6, "answered"], [3, "answered"]]);
  assert.deepEqual(j.finished[0], { ...j.finished[0], closedBy: "birch", why: "dropped", closedAt: T(-18) });
  assert.deepEqual(j.finished[3], { ...j.finished[3], from: C, to: "birch", subject: "Tests for slugify", branch: "feat/x", answer: 4, sentAt: T(-120), closedAt: T(-60) });
  const birch = j.agents.find((g) => g.name === "birch");
  assert.deepEqual(birch, { ...birch, tool: "codex", here: true, did: [3, 6], notDone: [9], asked: [5], working: [], waiting: [], averageMinutes: 33 });
  assert.deepEqual(j.agents.map((g) => g.name), ["birch", C, "fern"]);
});

test("7: --watch redraws in a terminal of one's own, and an agent's shell refuses it", async () => {
  let out = "";
  const io = { cwd: dir, env: zach.env, out: (s) => { out += `${s}\n`; }, err: (s) => { out += s; }, stdin: () => "" };
  const started = Date.now();
  assert.equal(await at(0, () => main(["status", "--watch", "2"], { ...io, tty: false, watchTimes: 2 })), 0, out);
  assert.ok(Date.now() - started >= 1900, "waits between frames");
  assert.equal(out.match(/4 of 6 asks finished/g).length, 2);
  assert.equal(out.match(new RegExp(`^${T(0).slice(11, 19)} UTC, every 2 s\\. Ctrl\\+C stops\\.$`, "gm")).length, 2);
  assert.doesNotMatch(out, /\x1b/);
  out = "";
  await at(0, () => main(["status", "--watch"], { ...io, tty: true, watchTimes: 1 }));
  assert.ok(out.startsWith("\x1b[H\x1b[2J"), "clears the screen in a terminal");
  assert.match(out, /every 10 s\./);
  for (const a of [claude, codex]) {
    const r = await a.try("status", "--watch");
    assert.equal(r.code, 2);
    assert.match(r.err, /--watch is for a terminal of your own: it never ends\. An agent runs collab status without it\./);
  }
});

test("8: the status line shows how the asks stand, while the summary is fresh", async () => {
  const key = store.open(dir).key;
  const seg = (min) => claude.there(() => at(min, () => segment("sess-1")));
  await at(0, () => zach.run("status"));
  assert.deepEqual(readSummary(key), { tip: tipOf(), at: T(0), running: 2, finished: 4, total: 6 });
  assert.match(await seg(1), new RegExp(`^\\(collab ${C}[^)]* · 2 running, 66% done\\)$`));
  assert.match(await seg(59), / · 2 running, 66% done\)$/);
  assert.doesNotMatch(await seg(61), /running/, "an hour old: the window has moved too far");
  assert.doesNotMatch(await seg(-1), /running/, "from the future: not trusted");

  // The inbox moved on: the old summary counts only until the listener has had time to catch up.
  await at(1, () => codex.run("send", C, "--subject", "One more thing", "--body", "x")); // #12
  await at(1, () => zach.run("status", "--agent", "birch")); // looks at the remote, keeps no summary
  assert.notEqual(readTip(key).tip, readSummary(key).tip);
  assert.match(await seg(4), / · 2 running, 66% done\)$/);
  assert.doesNotMatch(await seg(6), /running/);

  // The listener brings it up to date when it sees the change.
  await stale(claude);
  const woke = await at(7, () => Promise.race([
    claude.hook("listen"),
    new Promise((_, no) => setTimeout(() => no(new Error("the listener didn't wake")), 60_000)),
  ]));
  assert.match(told(woke), /One more thing/);
  const s = readSummary(key);
  assert.equal(s.at, T(7));
  assert.deepEqual({ running: s.running, finished: s.finished, total: s.total }, { running: 3, finished: 4, total: 7 });
  assert.match(await seg(8), / · 3 running, 57% done\)$/);
});

test("9: anyone with a clone may look, and offline it shows what this machine saw last", async () => {
  const viewer = w.agent("human", null, { dir: w.clone("viewer"), machine: "viewer" });
  const before = tipOf();
  assert.match(await at(8, () => viewer.run("status")), /^This repo's collab, the last 24 h: 4 of 7 asks finished \(57%\)$/m);
  assert.equal(tipOf(), before, "looking writes nothing");

  await stale(claude);
  const gone = `${w.repo.remote}.away`;
  renameSync(w.repo.remote, gone);
  try {
    const r = await at(8, () => claude.try("status"));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /4 of 7 asks finished/);
    assert.match(r.out, /\n\nNote: the remote didn't answer \(.+\), so this is the inbox as this machine last saw it\.\n$/);
    const j = JSON.parse((await at(8, () => claude.try("status", "--json"))).out);
    assert.equal(j.asks.total, 7);
    assert.equal(typeof j.offline, "string");
    const none = await at(8, () => w.agent("human", null, { dir: w.clone("viewer"), machine: "new" }).try("status"));
    assert.equal(none.code, 5);
    assert.match(none.err, /could not read the inbox/);
  } finally {
    renameSync(gone, w.repo.remote);
  }
});

test("10: what it can't read is refused, with an example", async () => {
  const cases = [
    [["--since", "yesterday"], /--since takes a time like 45m, 2h, 3d or 1w, a date like 2026-12-01, or all/],
    [["--since"], /--since takes a time/],
    [["--since", "0h"], /--since takes a time/],
    [["--since", "2999-01-01"], /--since takes a time/],
    [["--agent"], /--agent needs a participant's name, as in: collab status --agent codex-birch/],
    [["--agent", "Birch!"], /--agent needs a participant's name/],
    [["--watch", "1s"], /--watch takes how often to redraw, 2s or more, as in: collab status --watch 10s/],
    [["--watch", "soon"], /--watch takes how often/],
  ];
  for (const [flags, why] of cases) {
    const r = await zach.try("status", ...flags);
    assert.equal(r.code, 2, flags.join(" "));
    assert.match(r.err, why, flags.join(" "));
  }
});
