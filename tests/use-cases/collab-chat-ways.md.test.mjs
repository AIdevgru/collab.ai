// Use case: tests/use-cases/collab-chat-ways.md
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { world } from "../helpers/world.mjs";

const { runHost } = await import("../../bots/lib/host.mjs");
const files = await import("../../bots/lib/files.mjs");
const { askWay, stepsFor, waysOf } = await import("../../bots/lib/ways.mjs");

const hosts = [];
function startHost(p, { env }) {
  const stop = new AbortController();
  hosts.push({ stop, done: runHost(p, { env, signal: stop.signal, tickMs: 50, beatMs: 100 }) });
  return true;
}
function later() {
  let done;
  const wait = new Promise((r) => { done = r; });
  return { wait, done };
}

describe("Who does the clicking", () => {
  let w, fake, s, d, claude, codex, opencode;
  const windows = [];
  const pastes = []; // what Zoe pastes, one after the other: promises
  const heard = []; // all that agents read
  before(async () => {
    w = world();
    fake = await chatServer();
    s = fake.slack;
    d = fake.discord;
    const extraEnv = { COLLAB_BOT_API: fake.url };
    const openWindow = (p, { key }) => {
      const win = { p, text: "", enter: later() };
      const person = w.agent("human", null, { extraEnv, io: { startHost, everyMs: 20, patienceMs: 20_000, run: () => { throw Object.assign(new Error("stopped"), { name: "ChatError" }); }, ask: () => pastes.shift().wait, askLine: () => win.enter.wait, out: (x) => { win.text += `${x}\n`; } } });
      win.done = person.try("bot", "setup", p, "--window", "--for", key);
      windows.push(win);
      return true;
    };
    const io = { startHost, hostGoneMs: 400, personMs: 300, openWindow };
    const agent = (tool, sid) => {
      const a = w.agent(tool, sid, { extraEnv, io });
      const join = async (...more) => {
        const r = await a.try("join", "--tool", tool, ...more);
        heard.push(r.out, r.err);
        return r;
      };
      return Object.assign(a, { go: join });
    };
    claude = agent("claude", "11111111-ffff-4aaa-8aaa-000000000001");
    codex = agent("codex", "22222222-ffff-4aaa-8aaa-000000000002");
    opencode = agent("opencode", "ses_ffff4aaa8aaa000000000003");
  });
  after(async () => {
    for (const h of hosts) h.stop.abort();
    await Promise.all(hosts.map((h) => h.done));
    await fake.close();
    w.cleanup();
  });

  test("1: the agent asks its user, with what its tool has, before anything opens", async () => {
    const { code, out } = await claude.go("--as", "claude-otter", "--slack");
    assert.equal(code, 0);
    assert.match(out, /Slack is not set up on this machine yet\. Ask your user how they want to do that \(with AskUserQuestion, if you have it\); don't pick for them/);
    assert.match(out, /- Claude in Chrome: you do the clicking on the pages of Slack, in the browser they are signed in with\. It needs [^\n]*mcp__claude-in-chrome__[^\n]* how they get it: [^\n]*\/chrome[^\n]*\n {4}node [^\n]* join --tool claude --slack --setup browser\n/);
    assert.match(out, /- Manually: [^\n]*\n {4}node [^\n]* --slack --setup manual\n/);
    assert.match(out, /Don't offer computer use: Claude's may look at a browser, but not click in it/);
    assert.doesNotMatch(out, /--setup computer/);
    assert.equal(windows.length, 0);
    assert.match((await claude.go("--slack", "--channel", "team talk", "--supervisor")).out, /--slack --supervisor --channel "team talk" --setup browser/, "what was asked for isn't forgotten");
  });

  test("2: every tool has its own choices, and no others", async () => {
    assert.deepEqual(waysOf("claude"), ["browser", "manual"]);
    assert.deepEqual(waysOf("codex"), ["browser", "computer", "manual"]);
    assert.deepEqual(waysOf("gemini"), ["browser", "manual"]);
    for (const t of ["opencode", "other", "human"]) assert.deepEqual(waysOf(t), ["manual"]);
    const { out } = await codex.go("--as", "codex-birch", "--slack");
    assert.match(out, /- Codex in their browser:[^\n]*command line doesn't[^\n]*\n[^\n]*--setup browser\n- Computer Use:[^\n]*command line doesn't[^\n]*\n[^\n]*--setup computer\n- Manually:/);
    assert.match(askWay("discord", "gemini", { how: "x", line: (y) => y }), /\/browser in Antigravity, or Gemini CLI's browser_agent/);
    const no = await claude.go("--slack", "--setup", "computer");
    assert.equal(no.code, 2);
    assert.match(no.err, /--setup computer: here it is browser or manual/);
    assert.match((await claude.go("--setup", "manual")).err, /--setup goes with --discord, --slack or --teams/);
    assert.equal(windows.length, 0);
  });

  test("3: Claude in Chrome: the steps for the pages, up to each token, and Zoe pastes it", async () => {
    const [bot, app] = [later(), later()];
    pastes.push(bot, app);
    const first = await claude.go("--slack", "--setup", "browser");
    assert.equal(first.code, 0, first.err);
    assert.equal(windows.length, 1);
    assert.match(first.out, /Your part now, with Claude in Chrome, on the pages of Slack and nowhere else:\n1\. Open https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/);
    assert.match(first.out, /\n5\. STOP on the page that asks for permission\. The page after it shows a token/);
    assert.match(first.out, /no screenshot, no reading the page/);
    assert.match(first.out, /run this again right away[^\n]*\n {2}node [^\n]*--slack --setup browser\nNever ask for a token/);
    const second = await claude.go("--slack", "--setup", "browser");
    assert.match(second.out, /Slack is being set up: a window opened/);
    assert.doesNotMatch(second.out, /Your part now/, "the steps are said once");

    bot.done(s.bot);
    await until("the next stage", () => files.guide("slack")?.stage === "socket");
    const third = await claude.go("--slack", "--setup", "browser");
    assert.match(third.out, /1\. The page with the token may still be open[^\n]*ask your user whether they closed it[^\n]*\n2\. Open https:\/\/api\.slack\.com\/apps\/A0ONE\/general\n3\. Under App-Level Tokens[^\n]*connections:write\.\n4\. STOP there, and don't press Generate/);

    app.done(s.app);
    await until("the tokens are in", () => files.guide("slack")?.ready);
    const last = await claude.go("--slack", "--setup", "browser");
    assert.match(last.out, /Slack: connected as collab in Test team/);
    assert.equal(windows.length, 1);
    for (const x of heard) assert.ok(!x.includes(s.bot) && !x.includes(s.app), "no agent has read a token");
  });

  test("5: on Discord the agent opens the link, and Zoe says which server", async () => {
    d.guilds = [];
    const token = later();
    pastes.push(token);
    let r = await claude.go("--discord", "--setup", "browser");
    assert.match(r.out, /open that one, at [^\n]* instead of making another[\s\S]*Your user reads Discord's terms there and ticks the box[\s\S]*5\. STOP there, and don't press Reset Token/);
    token.done(d.token);
    await until("the token is in", () => files.guide("discord")?.stage === "place");
    r = await claude.go("--discord", "--setup", "browser");
    assert.match(r.out, /1\. The page with the token may still be open[^\n]*\n2\. Open https:\/\/discord\.com\/oauth2\/authorize\?client_id=777&scope=bot&permissions=\d+\n3\. Ask your user which server/);
    d.guilds = [{ id: "900", name: "Test server" }];
    await until("the window saw it", () => files.guide("discord")?.ready);
    assert.match((await claude.go("--discord", "--setup", "browser")).out, /Discord: connected as collab-bot, in Test server/);
  });

  test("7: set up once, asked once", async () => {
    const before = windows.length;
    const { out } = await codex.go("--slack");
    assert.match(out, /Slack: connected as collab/);
    assert.doesNotMatch(out, /Ask your user how/);
    assert.equal(windows.length, before);
  });

  test("2 and 6: a tool that can't click asks nobody: the window opens at once", async () => {
    const { out } = await opencode.go("--as", "opencode-fir", "--teams");
    assert.doesNotMatch(out, /Ask your user how/);
    assert.equal(windows.at(-1).p, "teams");
  });

  test("4: no step looks at a token, and there are none where a person signs in", () => {
    const given = { link: "https://example.com" };
    for (const [p, stage] of [["discord", "tokens"], ["slack", "tokens"], ["slack", "socket"]]) {
      const steps = stepsFor(p, "claude", "browser", stage, given).split("\n").filter((l) => /^\d/.test(l));
      assert.match(steps.at(-1), /STOP/, `${p} ${stage}`);
    }
    // A page that showed one is closed before the agent looks at anything again.
    for (const [p, stage] of [["discord", "place"], ["slack", "socket"]]) assert.match(stepsFor(p, "codex", "computer", stage, given), /\n1\. The page with the token may still be open/);
    // An app that is installed already shows its token on the page that a new one is installed from.
    assert.match(stepsFor("slack", "claude", "browser", "tokens", given), /open nothing of it: its Install App page shows a token\. STOP/);
    assert.doesNotMatch(stepsFor("teams", "codex", "browser", "place", { link: null }), /null/);
    assert.equal(stepsFor("teams", "claude", "browser", "tokens", given), null, "Microsoft's sign-in is Zoe's");
    assert.match(stepsFor("teams", "codex", "computer", "place", given), /with Computer Use[\s\S]*Add to a team/);
    assert.equal(stepsFor("slack", "claude", "manual", "tokens", given), null);
    assert.equal(stepsFor("slack", "claude", "browser", "repo", given), null);
  });
});
