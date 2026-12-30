// Use case: tests/use-cases/collab-subagents.md

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { world } from "../helpers/world.mjs";
import { main } from "../../skills/collab/lib/cli.mjs";

const w = world();
after(() => w.cleanup());
const claude = w.agent("claude", "sess-s1");
const codex = w.agent("codex", "thread-s2");
const zoe = w.agent("human", null);
const file = path.join(process.env.COLLAB_HOME, "settings.json");

test("1: two at the same time, unless somebody says otherwise", async () => {
  assert.match(await claude.join("--as", "claude-otter"), /^Subagents: at most 2 at the same time, for all your work here together\. To change it: node ".*" subagents N$/m);
  assert.doesNotMatch(await zoe.run("join", "--as", "zoe"), /Subagents/, "a person has none");
});

test("2: Zoe's number counts for every agent on the machine", async () => {
  assert.match(await claude.join("--subagents", "4"), /^Subagents: at most 4 /m);
  assert.match(await codex.join(), /^Subagents: at most 4 /m);
  assert.match(await zoe.run("subagents", "3"), /at most 3 /);
  assert.match(await claude.run("subagents"), /at most 3 /);
  assert.match(await zoe.run("subagents", "off"), /^Subagents: none, your user turned them off\./);
  assert.match(await claude.join(), /^Subagents: none/m);
  // It needs no repo, and keeps what else is in the file.
  writeFileSync(file, JSON.stringify({ subagents: 1, other: true }));
  let out = "";
  assert.equal(await main(["subagents", "5"], { cwd: path.dirname(process.env.COLLAB_HOME), env: zoe.env, out: (s) => { out += s; }, err: (s) => { out += s; } }), 0);
  assert.match(out, /at most 5 /);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { subagents: 5, other: true });
});

test("3: what isn't a number is refused, and joins nobody", async () => {
  const late = w.agent("claude", "sess-s3");
  for (const bad of ["many", "-1", "21", "2.5"]) {
    const r = await late.try("join", "--tool", "claude", "--as", "claude-late", `--subagents=${bad}`);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /a number from 0 to 20, or off/);
  }
  assert.equal((await late.try("join", "--tool", "claude", "--subagents")).code, 2);
  assert.doesNotMatch(await zoe.run("who"), /claude-late/);
  // A file somebody broke counts as the default.
  for (const text of ["{", JSON.stringify({ subagents: "7" }), JSON.stringify({ subagents: 99 })]) {
    writeFileSync(file, text);
    assert.match(await claude.run("subagents"), /at most 2 /);
  }
});

test("4: the skill says how to choose the model, and who reviews the work", () => {
  const skill = readFileSync(fileURLToPath(new URL("../../skills/collab/SKILL.md", import.meta.url)), "utf8");
  const part = /\n## Subagents\n([\s\S]*?)\n## /.exec(skill)[1];
  for (const re of [/2 unless your user changed it/, /by how hard its part is/, /`haiku`/, /`sonnet`/, /leave `model` unset/, /\*\*You review the work\.\*\*/, /the diff, not the subagent's summary, and run the tests/]) assert.match(part, re);
});
