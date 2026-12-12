// Use case: tests/use-cases/collab-usage-limit.md
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { sh } from "../helpers/bare-remote.mjs";
import { HOME, told, world } from "../helpers/world.mjs";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import { RENEW_TEXT, listen } from "../../skills/collab/lib/hooks.mjs";
import { setPaused } from "../../skills/collab/lib/mail.mjs";
import { segment } from "../../skills/collab/lib/statusline.mjs";
import * as store from "../../skills/collab/lib/store.mjs";

// usage-handoff's reading, as a fixture: collab only ever reads this file.
const HANDOFF = path.join(HOME, "usage-handoff-fixture");
process.env.USAGE_HANDOFF_HOME = HANDOFF;
const HOUR = 3_600_000;
function usage(pct, resetsIn = 3 * HOUR) {
  mkdirSync(HANDOFF, { recursive: true });
  writeFileSync(path.join(HANDOFF, "usage-cache.json"), JSON.stringify({ at: Date.now(), windows: [{ name: "five_hour", pct, resetsAt: Date.now() + resetsIn }] }));
}
const script = (name, body) => {
  const f = path.join(HOME, name);
  writeFileSync(f, body);
  return `"${process.execPath}" "${f}"`;
};

const w = world();
after(() => w.cleanup());
const zach = w.agent("human", null, { dir: w.clone("z") });
const claude = w.agent("claude", "sess-u1", { dir: w.clone("c") });
const codex = w.agent("codex", "thread-u1", { dir: w.clone("x") });
const codexV = w.agent("codex", "thread-u2", { dir: w.clone("v") });
await zach.run("join", "--as", "zach");
zach.name = "zach";
await claude.join("--as", "claude-y");
await codex.join("--as", "codex-x");
await codexV.join("--as", "codex-v");

const ctx = store.open(zach.dir);
const now = () => inbox.state(store.read(ctx).files);
const sent = (out) => Number(/Sent #(\d+)/.exec(out)[1]);
const wakes = (a) => a.record().budget?.wakes ?? 20;
const sends = (a) => a.record().budget?.sends ?? 40;
const settings = () => JSON.parse(readFileSync(path.join(HOME, ".claude", "settings.json"), "utf8"));
const ourToolHooks = () => (settings().hooks?.PostToolUse ?? []).flatMap((g) => g.hooks).filter((h) => h.args?.join(" ").endsWith("hook claude tool"));
const listenOf = (a, opts) => a.there(() => listen(a.tool, { session_id: a.sid, cwd: a.dir }, { host: process.pid, ...opts }));
const usageLine = /You have used \d+% of your usage \(your limit here is 80%\)/;

test("1: Zach sets the limit, for one agent on his machine; an agent can't", async () => {
  assert.deepEqual(ourToolHooks(), [], "joining puts no check after each tool call in");
  for (const [a, argv] of [[claude, ["usage-limit", "80", "--as", "claude-y"]], [codex, ["usage-limit", "off", "--as", "codex-x"]], [codex, ["usage-source", "codex", "--cmd", "x"]]]) {
    const r = await a.try(...argv);
    assert.equal(r.code, 2);
    assert.match(r.err, /only a person sets/);
  }
  assert.equal(claude.record().usage, undefined);

  const out = await zach.run("usage-limit", "80", "--to", "codex-x", "--as", "claude-y");
  assert.match(out, /^claude-y passes its asks on at 80% of its usage, to codex-x when it can take them, else to another agent\. To turn it off: node ".*" usage-limit off --as claude-y$/m);
  assert.match(out, /Its usage comes from usage-handoff's reading \(.*usage-handoff-fixture[\\/]usage-cache\.json\)\. Now: not known\. Until it is, nothing is passed on\./);
  assert.match(out, /Claude Code now runs a check after each tool call \(in .*settings\.json\), so a long turn stops at the limit\./);
  assert.deepEqual(claude.record().usage, { limit: 80, to: "codex-x" });
  const [h] = ourToolHooks();
  assert.equal(h.timeout, 15);
  assert.equal(settings().hooks.PostToolUse.length, 1);
  assert.equal(settings().hooks.PostToolUse[0].matcher, undefined, "no matcher: every tool");
  assert.match(await zach.run("usage-limit", "--as", "claude-y"), /^claude-y passes its asks on at 80% of its usage, to codex-x when it can take them\. Its usage comes from usage-handoff's reading .*\nNow: not known\./m);
  assert.match(await zach.run("hooks", "status", "claude"), /Claude Code: in place/);

  // Off: the last Claude Code participant with a limit takes the check out again.
  assert.match(await zach.run("usage-limit", "off", "--as", "claude-y"), /claude-y has no usage limit now\.\nNo Claude Code participant on this machine has one, so the check after each tool call is out of .*settings\.json again\./);
  assert.deepEqual(ourToolHooks(), []);
  assert.equal(settings().hooks.PostToolUse, undefined);
  assert.match(await zach.run("hooks", "install", "claude"), /Claude Code: in place/);
  assert.deepEqual(ourToolHooks(), [], "hooks install doesn't add it");
  assert.match(await zach.run("usage-limit", "--as", "claude-y"), /claude-y has no usage limit\./);
  assert.equal((await zach.try("usage-limit", "100", "--as", "claude-y")).code, 2);
  assert.equal((await zach.try("usage-limit", "80", "--as", "zach")).code, 2, "a person has no usage limit");
  await zach.run("usage-limit", "80", "--to", "codex-x", "--as", "claude-y");
  assert.equal(ourToolHooks().length, 1);

  // Another tool: a command that prints the number.
  const cmd = script("codex-usage.mjs", "console.log(JSON.stringify({ pct: 40, resetsAt: '2026-12-10T15:00:00Z' }))");
  assert.match(await zach.run("usage-source", "codex", "--cmd", cmd), /Codex's usage now comes from .*codex-usage\.mjs.*\. It printed 40%, resets 2026-12-10 15:00 UTC\./);
  assert.match(await zach.run("usage-source"), /Claude Code: usage-handoff's reading .*\nCodex: the command .*codex-usage\.mjs/);
  assert.match(await zach.run("usage-source", "codex", "off"), /^Codex: none\. collab can't read its usage now, so a usage limit does nothing for it\.$/m);
});

let a1;
let a2;
test("8: unknown usage never acts", async () => {
  a1 = sent(await zach.run("send", "claude-y", "--subject", "Parser", "--body", "Write the parser for the config format."));
  a2 = sent(await zach.run("send", "claude-y", "--subject", "Docs", "--body", "Document the config format."));
  await claude.run("inbox");
  assert.deepEqual(inbox.boxOf(now(), "claude-y").map((m) => [m.n, m.box]), [[a1, "open"], [a2, "open"]]);

  // No reading at all, a command that prints something else, and one that fails.
  const said = [told(await claude.hook("prompt", { prompt: "go on" })), told(await claude.hook("tool", { tool_name: "Bash" }))];
  for (const cmd of [script("rubbish.mjs", "console.log('lots')"), script("fails.mjs", "process.exit(3)")]) {
    process.env.COLLAB_USAGE_CMD = cmd;
    try {
      said.push(told(await claude.hook("tool", { tool_name: "Bash" })));
    } finally {
      delete process.env.COLLAB_USAGE_CMD;
    }
  }
  for (const s of said) assert.doesNotMatch(s, /of your usage|usage limit/);
  assert.equal(claude.record().usage.over, undefined);
  assert.equal(now().agents.get("claude-y").pausedAt, undefined);
});

test("2: under the limit, nothing changes", async () => {
  usage(50);
  assert.deepEqual(await claude.hook("tool", { tool_name: "Bash" }), { stdout: "", code: 0 });
  assert.doesNotMatch(told(await claude.hook("prompt", { prompt: "go on" })), /of your usage|usage limit/);
  assert.deepEqual(claude.record().usage, { limit: 80, to: "codex-x" });
});

let a3;
test("3: at the limit the agent is asked first, once, and its card says so", async () => {
  usage(82);
  const before = wakes(claude);
  const r = await claude.hook("tool", { tool_name: "Edit" });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.hookEventName, "PostToolUse");
  const line = told(r);
  assert.match(line, /^\[collab\] You have used 82% of your usage \(your limit here is 80%\)\. Stop working on your asks now: commit and push your branch, then pass each on with what is done and what is left: node ".*" pass \d+ --body "\.\.\."\. Asks: #\d+, #\d+\.$/);
  assert.match(line, new RegExp(`Asks: #${a1}, #${a2}\\.$`));
  assert.equal(told(await claude.hook("tool", { tool_name: "Edit" })), "", "once for each limit window");
  assert.doesNotMatch(told(await claude.hook("prompt", { prompt: "go on" })), usageLine);
  assert.equal(wakes(claude), before, "it costs no wake-up");

  const card = now().agents.get("claude-y");
  assert.equal(card.pausedWhy, "usage");
  assert.ok(Date.parse(card.pausedUntil) > Date.now() + 2 * HOUR);
  assert.match(await zach.run("who"), /^claude-y: Claude Code, .*seen \d+ min ago, reached its usage limit \(resets in 3 h\); 0 waiting, 2 open/m);
  const out = await zach.run("send", "claude-y", "--subject", "Lint", "--body", "Fix the lint warnings.");
  a3 = sent(out);
  assert.match(out, /Sent #\d+ to claude-y\. It reached its usage limit \(resets in 3 h\), so it will not take this until then\./);
  assert.match(await zach.run("status", "--verbose"), /claude-y \(Claude Code, .*reached its usage limit \(resets in 3 h\)\)/);
  assert.match(await zach.run("status"), new RegExp(`#${a3} zach → claude-y .*waiting \\d+ min · reached its usage limit \\(resets in 3 h\\)`));
  assert.match(segment("sess-u1"), /^\(collab claude-y, (?:\d+ open, )?usage limit[,)· ]/);
});

test("4: passing an ask keeps its number and its note, and costs no send", async () => {
  sh(["checkout", "-q", "-b", "feat/parser"], claude.dir);
  const head = sh(["rev-parse", "--short=10", "HEAD"], claude.dir);
  const before = sends(claude);
  const out = await claude.run("pass", String(a1), "--body", "Parser done on feat/parser; the tests for the error cases are left.");
  assert.match(out, new RegExp(`^Passed #${a1} to codex-x\\.$`, "m"));
  assert.equal(sends(claude), before, "a pass is not a send");

  const m = inbox.boxOf(now(), "codex-x").find((x) => x.n === a1);
  assert.equal(m.box, "new");
  assert.equal(m.from, "zach");
  assert.deepEqual(m.via, ["claude-y"]);
  assert.equal(m.pickedAt, undefined);
  assert.equal(m.body, `Write the parser for the config format.\n\n--- passed on by claude-y (usage limit), its work is on feat/parser at ${head} ---\nParser done on feat/parser; the tests for the error cases are left.`);
  assert.ok(!inbox.boxOf(now(), "claude-y").some((x) => x.n === a1));

  assert.match(await zach.run("inbox"), new RegExp(`#${a1} passed from claude-y to codex-x: claude-y reached its usage limit\\. The answer comes to you as before\\.`));
  assert.match(await zach.run("status"), new RegExp(`#${a1} zach → codex-x .*waiting \\d+ min · passed from claude-y`));
  const got = await codex.run("inbox");
  assert.match(got, new RegExp(`#${a1} zach asks you: Parser`));
  assert.match(got, /\| --- passed on by claude-y \(usage limit\), its work is on feat\/parser at \w+ ---\n.*\| Parser done on feat\/parser/);
  await codex.run("reply", String(a1), "--body", "Error-case tests added on feat/parser.");
  assert.match(await zach.run("status", "--all"), new RegExp(`#${a1} zach → codex-x .*answered in`));
});

test("5: who takes it, and nobody: back to its sender as not done", async () => {
  const x = codex.record();
  setPaused(store.open(codex.dir), x, true);
  const out = await claude.run("pass", String(a2), "--body", "Outline in docs/config.md; nothing else yet.");
  assert.match(out, new RegExp(`^Passed #${a2} to codex-v\\. Not to codex-x \\(its human is away\\)\\.$`, "m"));

  // codex-v can't pass it on: claude-y passed it before, codex-x is away, zach is a person.
  await codexV.run("inbox");
  const back = await codexV.run("pass", String(a2), "--body", "Not started.");
  assert.match(back, new RegExp(`^Nobody else can take #${a2} now, so it went back to zach as not done, with your note\\.$`, "m"));
  const mail = await zach.run("inbox");
  assert.match(mail, new RegExp(`Not done: Docs`));
  assert.match(mail, new RegExp(`codex-v could not pass your #${a2} on: nobody else can take it now\\. Nobody is working on it now\\. Its note:`));
  assert.match(await zach.run("status", "--all"), new RegExp(`#${a2} zach → codex-v .*not done: codex-v could not pass it on`));
  setPaused(store.open(codex.dir), codex.record(), false);
});

test("7a: no wake-ups while it is limited", async () => {
  // claude-y's mail stays new: neither the message nor a heartbeat wakes it.
  const before = wakes(claude);
  assert.equal(await listenOf(claude, { beatMs: 0, usageMs: 300, deadline: Date.now() + 2500 }), RENEW_TEXT);
  assert.equal(inbox.boxOf(now(), "claude-y").find((m) => m.n === a3).box, "new");
  assert.equal(wakes(claude), before);
  // collab wait waits for nothing, and says why.
  const t = Date.now();
  assert.match(await claude.run("wait", "--for", "5m"), /^You are over your usage limit, so no message reaches you until it resets\./m);
  assert.ok(Date.now() - t < 30_000);
  assert.equal(inbox.boxOf(now(), "claude-y").find((m) => m.n === a3).box, "new");
});

test("6: the agent never passes: its listener tells it once, and passes the asks 10 minutes later", async () => {
  await claude.run("inbox"); // it takes #a3 after all, and runs out of usage on it
  assert.equal(inbox.boxOf(now(), "claude-y").find((m) => m.n === a3).box, "open");
  usage(85, 5 * HOUR); // a new limit window, where it hasn't been told yet
  const before = wakes(claude);
  const text = await listenOf(claude, { usageMs: 300, deadline: Date.now() + 8000 });
  assert.match(text, /^\[collab\] You have used 85% of your usage \(your limit here is 80%\)\./);
  assert.match(text, new RegExp(`Asks: #${a3}\\.$`));
  assert.equal(wakes(claude), before, "telling it costs no wake-up");

  // Its turn ends without a pass. Ten minutes later the listener passes the ask itself.
  const t = Date.now();
  process.env.COLLAB_NOW = new Date(t + 60_000).toISOString();
  try {
    const listening = listenOf(claude, { usageMs: 300, deadline: Date.now() + 7000 });
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(inbox.boxOf(now(), "claude-y").find((m) => m.n === a3)?.box, "open", "not before ten minutes");
    process.env.COLLAB_NOW = new Date(t + 12 * 60_000).toISOString();
    assert.equal(await listening, RENEW_TEXT, "passing wakes nobody");
  } finally {
    delete process.env.COLLAB_NOW;
  }
  const m = inbox.boxOf(now(), "codex-x").find((x) => x.n === a3);
  assert.equal(m.box, "new");
  assert.deepEqual(m.via, ["claude-y"]);
  assert.match(m.body, /\n\n--- passed on by claude-y \(usage limit\) ---\nclaude-y reached its usage limit before it could write notes\. It picked this up at \d{4}-\d\d-\d\d \d\d:\d\d UTC; look for a branch of its first\.$/);
  assert.match(await zach.run("inbox"), new RegExp(`#${a3} passed from claude-y to codex-x: claude-y reached its usage limit\\.`));
  assert.equal(wakes(claude), before);
});

test("7b: coming back when the limit resets", async () => {
  const a4 = sent(await zach.run("send", "claude-y", "--subject", "Changelog", "--body", "Add the parser to the changelog."));
  assert.equal(await listenOf(claude, { usageMs: 300, deadline: Date.now() + 2500 }), RENEW_TEXT, "still limited: the ask waits");
  usage(10); // the window reset
  const text = await listenOf(claude, { usageMs: 300, deadline: Date.now() + 10_000 });
  assert.match(text, new RegExp(`#${a4} zach asks you: Changelog`));
  const card = now().agents.get("claude-y");
  assert.equal(card.pausedAt, undefined);
  assert.equal(card.pausedWhy, undefined);
  assert.deepEqual(claude.record().usage, { limit: 80, to: "codex-x" });
  assert.doesNotMatch(segment("sess-u1"), /usage limit|paused/);
  rmSync(path.join(HANDOFF, "usage-cache.json"), { force: true });
});

test("9: a new setting starts afresh", async () => {
  usage(85);
  await claude.run("inbox"); // over 80%: its card says so
  assert.equal(now().agents.get("claude-y").pausedWhy, "usage");
  assert.match(await zach.run("usage-limit", "90", "--to", "codex-x", "--as", "claude-y"), /Now: 85%, resets /);
  assert.equal(now().agents.get("claude-y").pausedAt, undefined, "under the new limit, it takes work again");
  assert.deepEqual(claude.record().usage, { limit: 90, to: "codex-x" });
  await claude.run("inbox");
  assert.equal(now().agents.get("claude-y").pausedAt, undefined);
  rmSync(path.join(HANDOFF, "usage-cache.json"), { force: true });
});
