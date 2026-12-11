// Reading an agent's usage for the usage limit: what a source may print, the shared usage-handoff
// reading, collab's own cache of a command's reading, and that unknown is null.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { held } from "../../skills/collab/lib/heartbeat.mjs";
import { setUsageCommand, usageCommands } from "../../skills/collab/lib/machine.mjs";
import { fromHandoffCache, parseReading, readUsage, runCommand } from "../../skills/collab/lib/usage.mjs";

const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "collab-usage-")));
const before = process.env.COLLAB_HOME;
let n = 0;
let env;
beforeEach(() => {
  const home = path.join(dir, String(n++));
  process.env.COLLAB_HOME = path.join(home, ".collab");
  env = { USAGE_HANDOFF_HOME: path.join(home, "usage-handoff") };
});
after(() => {
  if (before === undefined) delete process.env.COLLAB_HOME;
  else process.env.COLLAB_HOME = before;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const T0 = Date.parse("2026-12-10T10:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const claude = { name: "claude-y", key: "k", tool: "claude", usage: { limit: 80 } };
const codex = { name: "codex-x", key: "k", tool: "codex", usage: { limit: 80 } };
const handoff = (cache) => {
  mkdirSync(env.USAGE_HANDOFF_HOME, { recursive: true });
  writeFileSync(path.join(env.USAGE_HANDOFF_HOME, "usage-cache.json"), JSON.stringify(cache));
};

describe("what a usage command may print", () => {
  test("a number, or JSON with pct and resetsAt", () => {
    assert.deepEqual(parseReading("82"), { pct: 82, resetsAt: null });
    assert.deepEqual(parseReading(" 82.5%\r\n"), { pct: 82.5, resetsAt: null });
    assert.deepEqual(parseReading('{"pct": 82, "resetsAt": "2026-12-10T15:00:00Z"}'), { pct: 82, resetsAt: "2026-12-10T15:00:00.000Z" });
    assert.deepEqual(parseReading(`{"pct": 0, "resetsAt": ${T0}}`), { pct: 0, resetsAt: "2026-12-10T10:00:00.000Z" });
    assert.deepEqual(parseReading('{"pct": 100, "resetsAt": "after lunch"}'), { pct: 100, resetsAt: null }, "a reset time it can't read doesn't spoil the number");
    assert.deepEqual(parseReading('{"pct": 50, "resetsAt": 1e300}'), { pct: 50, resetsAt: null });
  });

  test("anything else is unknown", () => {
    for (const bad of [undefined, null, "", "lots", "-5", "101", "1e9", "82 percent", '{"pct": "82"}', '{"percent": 82}', "null", "[82]", "{", "NaN"]) {
      assert.equal(parseReading(bad), null, String(bad));
    }
  });
});

describe("usage-handoff's reading", () => {
  const window = (pct, resetsAt, name = "five_hour") => ({ name, pct, resetsAt });

  test("the fullest window that hasn't reset", () => {
    const cache = { at: T0, windows: [window(91, T0 - MIN, "seven_day"), window(82, T0 + 2 * HOUR), window(40, T0 + 50 * HOUR, "opus")] };
    assert.deepEqual(fromHandoffCache(cache, T0), { pct: 82, resetsAt: "2026-12-10T12:00:00.000Z", source: "usage-handoff" });
  });

  test("an old reading still counts until its window resets: usage only rises in a window", () => {
    const cache = { at: T0 - 3 * HOUR, windows: [window(85, T0 + HOUR), window(30, null, "other")] };
    assert.equal(fromHandoffCache(cache, T0).pct, 85);
    assert.equal(fromHandoffCache(cache, T0 + HOUR), null, "reset since: nothing is known");
    assert.equal(fromHandoffCache({ at: T0, windows: [window(30, null)] }, T0 + 5 * MIN).pct, 30, "no reset time: only while fresh");
    assert.equal(fromHandoffCache({ at: T0, windows: [window(30, null)] }, T0 + 11 * MIN), null);
  });

  test("a utilization over 100 is 100, and what isn't a reading is unknown", () => {
    assert.equal(fromHandoffCache({ at: T0, windows: [window(120, T0 + HOUR)] }, T0).pct, 100);
    for (const bad of [null, {}, { at: T0 }, { at: T0, windows: [] }, { at: "x", windows: [window(50, T0 + HOUR)] }, { at: T0, windows: [{ pct: "50" }, null, 7] }, { at: T0, windows: null }]) {
      assert.equal(fromHandoffCache(bad, T0), null, JSON.stringify(bad));
    }
  });
});

describe("readUsage", () => {
  const counting = (out) => {
    const f = (cmd, ms) => { f.calls.push([cmd, ms]); return typeof out === "function" ? out() : out; };
    f.calls = [];
    return f;
  };

  test("no limit set: nothing is read or run", () => {
    const run = counting("90");
    handoff({ at: T0, windows: [{ pct: 90, resetsAt: T0 + HOUR }] });
    for (const rec of [{ ...claude, usage: undefined }, { ...claude, usage: {} }, null]) assert.equal(readUsage(rec, { env: { ...env, COLLAB_USAGE_CMD: "x" }, now: T0, run }), null);
    assert.equal(run.calls.length, 0);
  });

  test("Claude Code: usage-handoff's reading; without usage-handoff, unknown", () => {
    assert.equal(readUsage(claude, { env, now: T0 }), null);
    handoff({ at: T0, windows: [{ name: "five_hour", pct: 82, resetsAt: T0 + 2 * HOUR }] });
    assert.deepEqual(readUsage(claude, { env, now: T0 }), { pct: 82, resetsAt: "2026-12-10T12:00:00.000Z", source: "usage-handoff" });
    assert.equal(readUsage(codex, { env, now: T0 }), null, "another tool has no built-in source");
  });

  test("a command: run once, its reading kept for 2 minutes, 30 seconds near the limit", () => {
    const run = counting('{"pct": 50, "resetsAt": "2026-12-10T12:00:00Z"}');
    const e = { ...env, COLLAB_USAGE_CMD: "print-usage" };
    assert.deepEqual(readUsage(codex, { env: e, now: T0, run }), { pct: 50, resetsAt: "2026-12-10T12:00:00.000Z", source: "command" });
    assert.deepEqual(run.calls, [["print-usage", 5000]]);
    readUsage(codex, { env: e, now: T0 + 119_000, run });
    assert.equal(run.calls.length, 1);
    readUsage(codex, { env: e, now: T0 + 121_000, run });
    assert.equal(run.calls.length, 2);
    const near = counting("77");
    readUsage(codex, { env: { ...e, COLLAB_USAGE_CMD: "another" }, now: T0, run: near });
    readUsage(codex, { env: { ...e, COLLAB_USAGE_CMD: "another" }, now: T0 + 29_000, run: near });
    assert.equal(near.calls.length, 1, "another command isn't answered from the first one's reading");
    readUsage(codex, { env: { ...e, COLLAB_USAGE_CMD: "another" }, now: T0 + 31_000, run: near });
    assert.equal(near.calls.length, 2, "within 5 points of the limit it is read again after 30 s");
  });

  test("a command that fails or prints rubbish is unknown, and isn't run again at once", () => {
    for (const out of [null, "lots", ""]) {
      const run = counting(out);
      const e = { ...env, COLLAB_USAGE_CMD: `cmd-${String(out)}` };
      assert.equal(readUsage(codex, { env: e, now: T0, run }), null);
      assert.equal(readUsage(codex, { env: e, now: T0 + MIN, run }), null);
      assert.equal(run.calls.length, 1);
    }
    const throws = () => { throw new Error("boom"); };
    assert.equal(readUsage(codex, { env: { ...env, COLLAB_USAGE_CMD: "boom" }, now: T0, run: throws }), null, "it never throws");
  });

  test("a failing command doesn't fall back to usage-handoff", () => {
    handoff({ at: T0, windows: [{ pct: 90, resetsAt: T0 + HOUR }] });
    assert.equal(readUsage(claude, { env: { ...env, COLLAB_USAGE_CMD: "x" }, now: T0, run: () => null }), null);
  });

  test("the command a person set for a tool, and the time a hook has left", () => {
    assert.equal(setUsageCommand("codex", "codex-usage --json"), true);
    assert.deepEqual(usageCommands(), { codex: "codex-usage --json" });
    const run = counting("12");
    assert.equal(readUsage(codex, { env, now: T0, run, timeoutMs: 2000 }).pct, 12);
    assert.deepEqual(run.calls, [["codex-usage --json", 2000]]);
    assert.equal(readUsage({ ...codex, tool: "gemini" }, { env, now: T0, run }), null);
    assert.equal(readUsage(codex, { env, now: T0 + 3 * MIN, run, timeoutMs: 100 }), null, "too little time left to run it");
    assert.equal(run.calls.length, 1);
    setUsageCommand("codex", null);
    assert.deepEqual(usageCommands(), {});
  });
});

describe("running a usage command", () => {
  const script = (body) => {
    const f = path.join(dir, `s${n++}.mjs`);
    writeFileSync(f, body);
    return `"${process.execPath}" "${f}"`;
  };

  test("what it prints, or null when it fails", () => {
    assert.equal(runCommand(script("console.log(JSON.stringify({ pct: 82 }))"), 10_000).trim(), '{"pct":82}');
    assert.equal(runCommand(script("process.exit(3)"), 10_000), null);
    assert.equal(runCommand("no-such-program-for-collab-usage", 10_000), null);
  });

  test("one that takes too long is cut off", () => {
    const t = Date.now();
    assert.equal(runCommand(script("setTimeout(() => console.log(50), 20_000)"), 500), null);
    assert.ok(Date.now() - t < 10_000, `${Date.now() - t} ms`);
  });
});

test("an agent over its usage limit holds nothing a heartbeat would wake it for", () => {
  const st = { agents: new Map(), messages: [{ n: 4, owner: "claude-y", kind: "ask", box: "open", from: "zach", to: ["claude-y"] }] };
  assert.equal(held(st, "claude-y").length, 1);
  assert.equal(held(st, "claude-y", { usage: { limit: 80 } }).length, 1);
  assert.deepEqual(held(st, "claude-y", { usage: { limit: 80, over: true } }), []);
});
