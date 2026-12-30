// Use case: tests/use-cases/collab-supervisor.md

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { world } from "../helpers/world.mjs";
import { RENEW_TEXT, listen } from "../../skills/collab/lib/hooks.mjs";

describe("the supervisor", () => {
  let w, claude, codex, gemini;
  let id;
  // What an idle session hears from its listener within a moment: RENEW_TEXT when nothing wakes it.
  const wakes = async (a) => {
    await a.run("who"); // a listener's look at the remote may be some seconds old
    return String((await a.there(() => listen(a.tool, { session_id: a.sid, cwd: a.dir }, { host: process.pid, tickMs: 50, deadline: Date.now() + 2500 }))) ?? "");
  };
  const line = async (name) => (await claude.run("who")).split("\n").find((l) => l.startsWith(name));
  const add = async (title) => /^Added task ([0-9a-f-]{36}): /.exec(await claude.run("task", "add", title))[1];

  before(async () => {
    w = world();
    claude = w.agent("claude", "sess-v1", { dir: w.clone("c"), machine: "c" });
    codex = w.agent("claude", "sess-v2", { dir: w.clone("x"), machine: "x" });
    gemini = w.agent("claude", "sess-v3", { dir: w.clone("g"), machine: "g" });
    await claude.join("--as", "claude-otter");
    await codex.join("--as", "codex-birch");
    await gemini.join("--as", "gemini-fern");
  });
  after(() => w.cleanup());

  test("1: collab who shows who holds nothing", async () => {
    await claude.run("send", "codex-birch", "--subject", "Tests for slugify", "--body", "Please write them.");
    await codex.run("inbox");
    assert.match(await line("codex-birch"), /0 waiting, 1 open \(#1\)/);
    assert.match(await line("gemini-fern"), /0 waiting, 0 open$/);
  });

  test("2: an ask with a task wakes the idle one, and then it is seen to have it", async () => {
    id = await add("Export the report as CSV");
    await claude.run("send", "gemini-fern", "--subject", `Take task ${id.slice(0, 8)}`, "--body", "You are free. Claim it, and go on with the queue after it.");
    assert.match(await wakes(gemini), /Take task/);
    await gemini.run("task", "claim", id.slice(0, 8));
    assert.match(await line("gemini-fern"), new RegExp(`task ${id.slice(0, 8)}: Export the report as CSV`));
  });

  test("3: a finished task wakes the supervisor", async () => {
    await gemini.run("task", "done", id.slice(0, 8), "--body", "Nothing had to be changed.");
    assert.match(await wakes(claude), new RegExp(`Task ${id.slice(0, 8)} done`));
  });

  test("4: who is free asks for more, which wakes the supervisor; a --fyi doesn't", async () => {
    await codex.run("reply", "1", "--body", "Done, on no branch.");
    await claude.run("inbox");
    await codex.run("send", "claude-otter", "--fyi", "--subject", "Free", "--body", "I have nothing to do.");
    assert.equal(await wakes(claude), RENEW_TEXT);
    const sent = await codex.run("send", "claude-otter", "--subject", "Free: what is next?", "--body", "Slugify is done. I know src/text.");
    const n = /Sent #(\d+)/.exec(sent)[1];
    assert.match(await wakes(claude), /Free: what is next\?/);
    const next = await add("Slugify keeps umlauts");
    await claude.run("reply", n, "--body", `Take task ${next.slice(0, 8)}.`);
    assert.match(await wakes(codex), new RegExp(`Take task ${next.slice(0, 8)}`));
    await codex.run("task", "claim", next.slice(0, 8));
    assert.match(await line("codex-birch"), /Slugify keeps umlauts/);
  });

  test("5: the skill says what the supervisor does, and what the others do when they are free", () => {
    const skill = readFileSync(fileURLToPath(new URL("../../skills/collab/SKILL.md", import.meta.url)), "utf8").replaceAll("\r\n", "\n");
    const part = /\n## The supervisor[^\n]*\n([\s\S]*?)\n## /.exec(skill)[1];
    for (const re of [
      /talks to all the other sessions/, /the work keeps moving forward and that everybody has something to do/,
      /when you become it, whenever a message wakes you, and before you end a turn/,
      /\*\*Idle hands get work\.\*\*/, /\*\*What stands still gets a push\.\*\*/, /Never make up work to keep somebody busy/,
      /You hand out work, not permission/, /\*\*You aren't\.\*\*[^\n]*ask the supervisor for the next piece/, /--subject "Free: what is next\?"/,
    ]) assert.match(part, re);
    assert.doesNotMatch(/collab send [^\n]*Free: what is next[^\n]*/.exec(part)[0], /--fyi/, "it has to wake the supervisor");
  });
});
