// The small parts of the command line: arguments, git URLs, the launcher, the status line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BIN, HOME, world } from "../helpers/world.mjs";
import { duration, list, parseArgs } from "../../skills/collab/lib/args.mjs";
import { HOUR_MS, iso, ms } from "../../skills/collab/lib/clock.mjs";
import { normText, parseGithubUrl } from "../../skills/collab/lib/git.mjs";
import { bindSession, saveRecord, writeTip } from "../../skills/collab/lib/machine.mjs";
import { main as statusline, segment } from "../../skills/collab/lib/statusline.mjs";

const collab = (args, o = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", cwd: HOME, env: process.env, ...o });

describe("time", () => {
  test("a date string to milliseconds and back; anything else is no number", () => {
    assert.equal(ms("2026-12-30T12:00:00.000Z") - ms("2026-12-30T11:00:00Z"), HOUR_MS);
    assert.equal(iso(ms("2026-12-30T12:00:00.000Z")), "2026-12-30T12:00:00.000Z");
    for (const d of [undefined, null, "", "soon"]) assert.ok(Number.isNaN(ms(d)), String(d));
  });
});

describe("arguments", () => {
  test("a command, positions and flags, in any order", () => {
    assert.deepEqual(parseArgs(["--as", "ann", "send", "bob", "--fyi", "--body", "hi"]), { cmd: "send", pos: ["bob"], flags: { as: "ann", fyi: true, body: "hi" } });
    assert.deepEqual(parseArgs(["reply", "3", "--ask", "why?", "--body=x=y"]), { cmd: "reply", pos: ["3", "why?"], flags: { ask: true, body: "x=y" } });
    assert.deepEqual(parseArgs(["log", "-n", "5"]).flags, { n: "5" });
    assert.deepEqual(parseArgs(["-h"]).flags, { help: true });
    assert.deepEqual(parseArgs(["send", "bob", "--", "--not-a-flag"]).pos, ["bob", "--not-a-flag"]);
  });

  test("a text may start with dashes", () => {
    assert.equal(parseArgs(["send", "bob", "--body", "--force is bad"]).flags.body, "--force is bad");
    assert.equal(parseArgs(["send", "bob", "--subject", "--x", "--body", "y"]).flags.subject, "--x");
    assert.equal(parseArgs(["send", "--body"]).flags.body, true);
  });

  test("lists and durations", () => {
    assert.deepEqual(list("a, b;c,,"), ["a", "b", "c"]);
    assert.deepEqual(list(undefined), []);
    assert.deepEqual(["9m", "90s", "2h", "1500", "0.5s", "soon", undefined].map((d) => duration(d, 7)), [540_000, 90_000, 7_200_000, 1500, 500, 7, 7]);
  });
});

test("which URLs are GitHub's", () => {
  for (const u of ["https://github.com/a/b", "https://x:y@github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@ssh.github.com:443/a/b.git"]) assert.equal(parseGithubUrl(u), "a/b", u);
  for (const u of ["https://gitlab.com/a/b", "C:/x/y", "https://evil.com/github.com/a/b", "", null]) assert.equal(parseGithubUrl(u), null, String(u));
});

test("one spelling for every text", () => {
  assert.equal(normText(`${String.fromCharCode(0xfeff)}a\r\nb\rc\n\n\n`), "a\nb\nc\n");
  assert.equal(normText("\n\n"), "");
});

describe("the launcher", () => {
  test("help, version, an unknown command, and one of the old collab's", () => {
    assert.match(collab(["help"]).stdout, /collab send NAME/);
    assert.match(collab([]).stdout, /an inbox for every agent/);
    assert.match(collab(["--version"]).stdout, /^collab \d+\.\d+\.\d+$/m);
    const bad = collab(["frobnicate"]);
    assert.deepEqual([bad.status, bad.stdout], [2, ""]);
    assert.match(bad.stderr, /unknown command "frobnicate"/);
    assert.match(collab(["claim", "T1"]).stderr, /collab is an inbox for the whole repo now, so there is no "claim" any more. Join with: node ".*collab\.mjs" join/);
  });

  test("outside a clone it says so", () => {
    const r = collab(["who"]);
    assert.equal(r.status, 5);
    assert.match(r.stderr, /run collab inside a clone/);
  });

  test("it uses nothing but node", () => {
    const lib = fileURLToPath(new URL("../../skills/collab/lib/", import.meta.url));
    for (const f of readdirSync(lib)) {
      for (const [, from] of readFileSync(path.join(lib, f), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)) assert.match(from, /^(node:|\.\/)/, `${f}: ${from}`);
    }
  });

  test("every module parses on its own", () => {
    const lib = fileURLToPath(new URL("../../skills/collab/lib/", import.meta.url));
    for (const f of readdirSync(lib)) assert.equal(spawnSync(process.execPath, ["--check", path.join(lib, f)]).status, 0, f);
  });
});

describe("the status line", () => {
  const rec = { name: "claude-otter", key: "k1", tool: "claude", session: "claude-s1", env: true, epoch: "e", open: 0 };
  const line = async (argv, session = "s1") => {
    let out = "";
    await statusline(argv, { stdin: JSON.stringify({ session_id: session }), stdout: (s) => { out += s; } });
    return out;
  };

  test("the session's name, what it holds, and what is wrong", async () => {
    assert.equal(segment("s1"), "");
    saveRecord("k1", "claude-otter", rec);
    bindSession("claude-s1", "k1", "claude-otter");
    assert.equal(segment("s1"), "(collab claude-otter)");
    saveRecord("k1", "claude-otter", { ...rec, open: 2, paused: true });
    writeTip("k1", { tip: null, error: "no network" });
    assert.equal(segment("s1"), "(collab claude-otter, 2 open, paused, offline)");
    assert.equal(segment("other"), "");
    assert.equal(segment(undefined), "");
  });

  test("another status line's output stays, with the segment at the end", async () => {
    const inner = path.join(HOME, "inner.mjs");
    writeFileSync(inner, "console.log('first');console.log('model x');");
    assert.equal(await line(["--", "node", inner]), "first\nmodel x (collab claude-otter, 2 open, paused, offline)\n");
    assert.equal(await line(["--", "node", inner], "nobody"), "first\nmodel x\n");
    assert.equal(await line([], "nobody"), "");
    assert.equal(await line(["--", "no-such-program-here"]), "(collab claude-otter, 2 open, paused, offline)\n");
  });

  test("broken input prints nothing and doesn't fail", () => {
    const r = collab(["statusline"], { input: "not json" });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
  });

  test("over its usage limit it says so, instead of paused", () => {
    saveRecord("k1", "claude-otter", { ...rec, open: 1, paused: true, usage: { limit: 80, over: true } });
    writeTip("k1", { tip: null });
    assert.equal(segment("s1"), "(collab claude-otter, 1 open, usage limit)");
    saveRecord("k1", "claude-otter", { ...rec, open: 1, paused: true, usage: { limit: 80 } });
    assert.equal(segment("s1"), "(collab claude-otter, 1 open, paused)");
  });
});

describe("Claude Code's check after each tool call", () => {
  const hook = (input) => collab(["hook", "claude", "tool"], { input });

  test("a session without a usage limit, or none at all, stops at once and says nothing", () => {
    saveRecord("k1", "claude-otter", { name: "claude-otter", key: "k1", tool: "claude", session: "claude-s1", env: true, epoch: "e" });
    bindSession("claude-s1", "k1", "claude-otter");
    for (const input of [JSON.stringify({ session_id: "s1", tool_name: "Bash" }), JSON.stringify({ session_id: "nobody" }), "{}", "not json", ""]) {
      const r = hook(input);
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], input);
    }
  });

  test("with a limit and no reading, it says nothing either", () => {
    saveRecord("k1", "claude-otter", { name: "claude-otter", key: "k1", tool: "claude", session: "claude-s1", env: true, epoch: "e", clone: HOME, usage: { limit: 80 } });
    const r = collab(["hook", "claude", "tool"], { input: JSON.stringify({ session_id: "s1" }), env: { ...process.env, USAGE_HANDOFF_HOME: path.join(HOME, "no-usage-here") } });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
  });
});

test("test worlds never use this computer's own home", () => {
  const w = world();
  try {
    assert.ok(process.env.COLLAB_HOME.startsWith(HOME));
    assert.equal(process.env.CLAUDE_CODE_SESSION_ID, undefined);
  } finally {
    w.cleanup();
  }
});
