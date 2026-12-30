// Use case: tests/use-cases/collab-task-dashboard.md

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { renameSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sh } from "../helpers/bare-remote.mjs";
import { world } from "../helpers/world.mjs";
import { widthOf } from "../../skills/collab/lib/taskview.mjs";

const SCRIPTS = new URL("../../skills/collab/scripts/", import.meta.url);

describe("the board and the list", () => {
  let w, zoe, claude, codex;
  const ids = [];
  const add = async (title) => ids[ids.push(/^Added task ([0-9a-f-]{36})/.exec(await zoe.run("task", "add", title))[1]) - 1];
  const lines = (s) => s.trimEnd().split("\n");
  // The board's columns in one line of it.
  const cells = (l) => l.split("│").map((c) => c.trim());

  before(async () => {
    w = world();
    zoe = w.agent("human", null, { dir: w.clone("z") });
    claude = w.agent("claude", "sess-d1", { dir: w.clone("c") });
    codex = w.agent("codex", "thread-d2", { dir: w.clone("x") });
    await zoe.run("join", "--as", "zoe");
    await claude.join("--as", "claude-otter");
    await codex.join("--as", "codex-birch");
  });
  after(() => w.cleanup());

  test("an empty queue says how to fill it", async () => {
    const out = await zoe.run("--dashboard");
    assert.match(out, /0% complete: 0 of 0 done/);
    assert.match(out, /No task yet\. To add one: collab task add/);
    assert.match(out, /Collaborators \(3\)/);
    assert.match(await zoe.run("--list"), /0 waiting, 0 in work\n\nTo add a task/);
  });

  test("1, 2: columns, lanes, percent complete and collaborators", async () => {
    for (const t of ["Parse dates", "Export the report as CSV", "Write the docs", "Drop me", "日本語のタイトル"]) await add(t);
    await claude.run("task", "claim");
    await claude.run("task", "done", "--body", "It was done already.");
    await claude.run("task", "claim");
    const branch = `task/${ids[1]}-csv`;
    sh(["switch", "-q", "-c", branch], claude.dir);
    sh(["commit", "-q", "--allow-empty", "-m", "work"], claude.dir);
    sh(["push", "-q", "origin", branch], claude.dir);
    await claude.run("task", "keep", "--percent", "40");
    await codex.run("task", "claim");
    await zoe.run("task", "drop", ids[3]);
    const out = lines(await claude.run("--dashboard", "--width", "120"));
    assert.match(out[1], /^█{8}░{22} {2}25% complete: 1 of 4 done, 2 in work, 1 waiting$/);
    const head = out.findIndex((l) => /WAITING \(1\)/.test(l));
    assert.deepEqual(cells(out[head]), ["", "WAITING (1)", "WORKING (2)", "ASKED (0)", "DONE (1)"]);
    const lane = (name) => { const a = out.findIndex((l) => l.startsWith(`${name} `)); return out.slice(a, a + 5).map(cells); };
    assert.deepEqual(lane("(queue)")[0], ["(queue)", ids[4].slice(0, 8), "", "", ""]);
    assert.equal(lane("(queue)")[1][1], "日本語のタイトル");
    const otter = lane("claude-otter");
    assert.deepEqual(otter[0], ["claude-otter", "", `${ids[1].slice(0, 8)} 40%`, "", ids[0].slice(0, 8)]);
    assert.equal(otter[1][0], "50%, 1 of 2");
    assert.ok(otter.some((c) => c[2] === "updated 0 min ago"), "its branch is found by the UUID, whatever else its name says");
    assert.deepEqual(lane("codex-birch")[0], ["codex-birch", "", ids[2].slice(0, 8), "", ""]);
    assert.ok(lane("codex-birch").some((c) => c[2] === "no branch yet"));
    const who = out.slice(out.findIndex((l) => l === "Collaborators (3)"));
    assert.match(who[1], new RegExp(`^  claude-otter  Claude Code, c · seen 0 min ago · on ${ids[1].slice(0, 8)} · 1 done$`));
    assert.match(who[2], new RegExp(`^  codex-birch   Codex, x · seen 0 min ago · on ${ids[2].slice(0, 8)}$`));
    assert.match(who[3], /^ {2}zoe {11}a person, z · seen 0 min ago · no task$/);
    assert.ok(!out.join("\n").includes("Drop me"));
  });

  test("3, 4: the list, and what counts", async () => {
    const list = await zoe.run("--list");
    assert.match(list, /^This repo's tasks: 1 waiting, 2 in work$/m);
    assert.match(list, new RegExp(`${ids[1].slice(0, 8)}  Export the report as CSV  40%  \\(claude-otter, since 0 min ago; branch updated 0 min ago\\)`));
    assert.doesNotMatch(list, /Finished/);
    const all = await zoe.run("--list", "--all");
    assert.match(all, /Finished \(2\)\n.*Drop me {2}\(dropped by zoe 0 min ago\)\n.*Parse dates {2}\(done by claude-otter 0 min ago\)/);
    assert.equal(await zoe.run("task"), list, "collab task is the same");
    const no = await zoe.try("--dashboard", "--since", "soon");
    assert.equal(no.code, 2);
    assert.match(no.err, /--since takes a time/);
    assert.match(await zoe.run("--dashboard", "--since", "all"), /finished ones of all time/);
  });

  test("5: it fits the width it is given", async () => {
    for (let i = 0; i < 6; i++) await add(`A rather long title for a task with averyveryverylongwordinsideofit 🚀 ${i}`);
    for (const width of ["80", "101", "200"]) {
      const out = await zoe.run("--dashboard", "--width", width);
      const board = lines(out).filter((l) => /[│┼]/.test(l));
      assert.ok(board.every((l) => widthOf(l) <= Number(width)), width);
      // The bars of the columns are one below the other.
      const bars = board.map((l) => [...l].reduce((a, c) => { if (/[│┼]/.test(c)) a.at.push(a.n); a.n += widthOf(c); return a; }, { n: 0, at: [] }).at.join());
      assert.equal(new Set(bars).size, 1, width);
      assert.match(out, /and 3 more/);
    }
    assert.ok(lines(await zoe.run("--dashboard", "--width", "5")).length > 10, "too narrow a width isn't used");
  });

  test("6: both run as scripts of their own, and give JSON", async () => {
    const run = (name, ...args) => {
      const r = spawnSync(process.execPath, [fileURLToPath(new URL(name, SCRIPTS)), ...args], { cwd: claude.dir, env: process.env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    assert.match(run("list.mjs"), /7 waiting, 2 in work/);
    assert.match(run("dashboard.mjs", "--width", "90"), /10% complete: 1 of 10 done/);
    const board = JSON.parse(run("dashboard.mjs", "--json"));
    assert.deepEqual([board.done, board.total, board.percent], [1, 10, 10]);
    assert.deepEqual(board.lanes.map((l) => l.name), [null, "claude-otter", "codex-birch"]);
    assert.equal(board.lanes[1].columns.working[0].percent, 40);
    assert.deepEqual(board.collaborators.map((c) => c.name), ["claude-otter", "codex-birch", "zoe"]);
    const list = JSON.parse(run("list.mjs", "--json", "--all"));
    assert.equal(list.tasks.length, 9);
    assert.equal(list.ended.length, 2);
    const csv = list.tasks.find((t) => t.id === ids[1]);
    assert.deepEqual([csv.state, csv.holder, csv.pushed, csv.branch], ["working", "claude-otter", true, `task/${ids[1]}-csv`]);
  });

  test("7: anyone may look, also without the remote; only a person watches", async () => {
    const stranger = w.agent("codex", "thread-d9", { dir: w.clone("s") });
    assert.match(await stranger.run("--dashboard"), /Collaborators \(3\)/);
    const no = await claude.try("--dashboard", "--watch");
    assert.equal(no.code, 2);
    assert.match(no.err, /--watch is for a terminal of your own/);
    const watcher = w.agent("human", null, { dir: w.clone("z"), io: { watchTimes: 2 } });
    assert.equal((await watcher.run("--dashboard", "--watch", "2s")).match(/% complete/g).length, 2);
    // The remote is gone: what this machine saw last.
    renameSync(w.repo.remote, `${w.repo.remote}.away`);
    try {
      for (const what of ["--dashboard", "--list"]) {
        const out = await zoe.run(what);
        assert.match(out, /Export the report/);
        assert.match(out, /Note: the remote didn't answer \(.+\), so this is what this machine last saw\./);
      }
    } finally {
      renameSync(`${w.repo.remote}.away`, w.repo.remote);
    }
  });
});
