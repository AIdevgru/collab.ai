import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { HOME, world } from "../helpers/world.mjs"; // first: it moves the home folder

const rules = await import("../../bots/lib/rules.mjs");
const files = await import("../../bots/lib/files.mjs");
const net = await import("../../bots/lib/net.mjs");
const { Slack, mrkdwn } = await import("../../bots/lib/slack.mjs");
const { Teams, plain, teamsText } = await import("../../bots/lib/teams.mjs");
const { Discord, persona } = await import("../../bots/lib/discord.mjs");
const { startHost, runHost } = await import("../../bots/lib/host.mjs");
const { VERSION, inbox, machine } = await import("../../bots/lib/core.mjs");
const { canOpen, openWindow } = await import("../../bots/lib/setup.mjs");
const { customApps, reason, runCli, wrongAccount } = await import("../../bots/lib/login.mjs");
const { named, near, shown, sorted } = await import("../../bots/lib/channels.mjs");

const T0 = "2026-12-29T10:00:00.000Z";
const msg = (o) => ({ n: 12, kind: "ask", from: "ann", to: ["bob"], thread: 12, hop: 1, at: T0, subject: "Tests", body: "Write tests.", ...o });

describe("rules: what a line in the chat asks for", () => {
  test("channel names come from the repo, and are ones every platform takes", () => {
    assert.deepEqual(rules.channelNames("acme/Web.App", null), { bots: "web-app-bots", po: "web-app-po" });
    assert.deepEqual(rules.channelNames(null, "C:\\Users\\zoe\\My Repo"), { bots: "my-repo-bots", po: "my-repo-po" });
    assert.deepEqual(rules.channelNames("acme/日本", null, {}), { bots: "collab-bots", po: "collab-po" });
    assert.deepEqual(rules.channelNames("acme/app", null, { po: "#Product Owner!" }), { bots: "app-bots", po: "product-owner" });
  });

  test("which message came first, also of two in the same millisecond", () => {
    const [a, b] = ["1587924186687471716", "1587924186687471717"]; // Discord's
    assert.equal(Number(a), Number(b), "as numbers they are the same");
    assert.ok(rules.order(a, b) < 0 && rules.order(b, a) > 0 && rules.order(a, a) === 0);
    assert.ok(rules.order("1767124800.000200", "1767124800.000100") > 0, "Slack's");
    assert.ok(rules.order("1767124800123", "1767124800124") < 0, "Teams'");
  });

  test("a command is one the bot knows, alone on its line", () => {
    assert.deepEqual(rules.parseCommand(" !supervisor  codex-birch "), { cmd: "supervisor", arg: "codex-birch" });
    assert.deepEqual(rules.parseCommand("!HELP"), { cmd: "help", arg: "" });
    for (const t of ["!important: fix this", "!help:", "help", "so !who", "", null]) assert.equal(rules.parseCommand(t), null, String(t));
    const t0 = process.cpuUsage(); // not the clock: the machine may be busy with something else
    rules.parseCommand(`!who${" ".repeat(100_000)}x`);
    plain("<at".repeat(100_000));
    assert.ok(process.cpuUsage(t0).user / 1000 < 2000, "no text keeps the bot busy");
  });

  test("an agent is addressed by its name at the start, with a colon, a comma or an @", () => {
    const names = ["codex-birch", "ann"];
    assert.deepEqual(rules.addressed("codex-birch: go on", names), { to: "codex-birch", text: "go on" });
    assert.deepEqual(rules.addressed("@Ann what now?", names), { to: "ann", text: "what now?" });
    assert.deepEqual(rules.addressed("all: lunch", names), { to: "all", text: "lunch" });
    for (const t of ["ann is right", "bob: hi", "ann:", "nice, ann: go"]) assert.equal(rules.addressed(t, names), null, t);
  });
});

describe("rules: texts", () => {
  test("a long text is split where it reads well, and every part fits", () => {
    const text = `${"word ".repeat(700)}\n\n\`\`\`js\n${"let a = 1;\n".repeat(300)}\`\`\`\nend`;
    const parts = rules.split(text, 2000);
    assert.ok(parts.length > 1 && parts.length <= 6);
    for (const p of parts) {
      assert.ok(p.length <= 2000, String(p.length));
      assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, "code blocks are closed in each part");
    }
    assert.match(rules.split("x".repeat(50_000), 2000).at(-1), /… \(cut\)$/);
    assert.equal(rules.split("x".repeat(50_000), 2000).length, 6);
    assert.deepEqual(rules.split("", 2000), []);
    const gaps = rules.split(`a${" ".repeat(9000)}b`, 2000);
    assert.ok(gaps.length && gaps.every((p) => p.trim()), "no part is empty");
  });

  test("traffic: who asks whom, the subject once, a cut with the way to the rest", () => {
    assert.equal(rules.trafficText(msg()), "❓ asks **bob** (#12)\n**Tests**\nWrite tests.");
    assert.equal(rules.trafficText(msg({ subject: "Write tests." })), "❓ asks **bob** (#12)\nWrite tests.");
    assert.match(rules.trafficText(msg({ body: "y ".repeat(2000) })), /all of it: `collab show 12`/);
    assert.match(rules.trafficText(msg({ kind: "answer", re: 9, branch: "feat/`x`", head: "abc1234567" })), /^✅ answers \*\*bob\*\* \(#12 to #9\)[\s\S]*Branch: `feat\/'x'` at abc1234567$/);
    assert.match(rules.trafficText(msg({ kind: "note", to: ["a1", "b1", "c1", "d1"] })), /tells \*\*4 agents\*\*/);
    const passed = msg({ via: ["ann"], body: "Write tests.\n\n--- passed on by ann, its work is on feat/t ---\nHalf done." });
    assert.equal(rules.trafficText(passed), "↪️ passed #12 on to **bob**: Tests\nHalf done.");
  });

  test("Slack: Markdown reads right, code stays, nothing rings", () => {
    assert.equal(mrkdwn("# Title **x**\n**bold** ~~no~~ *it*"), "*Title x*\n*bold* ~no~ *it*");
    assert.equal(mrkdwn("```js\nif (a < b && c) { **x** }\n```"), "```\nif (a &lt; b &amp;&amp; c) { **x** }\n```");
    assert.equal(mrkdwn("<!channel> <@U1> `**k**`"), "&lt;!channel&gt; &lt;@U1&gt; `**k**`");
  });

  test("@Name addresses a person: whole names, first names that only one has, never in code or an address", () => {
    const people = [{ id: "1", name: "Zoe Miller" }, { id: "2", name: "John Baker" }, { id: "3", name: "John Smith" }, { id: "4", name: "kim" }, { id: "5", name: "Zoë (PO)" }, { id: "6", name: "Kim" }];
    const say = (t) => rules.tag(t, people, (u) => `<${u.id}>`);
    assert.equal(say("Hello @John Baker, @zoe and @KIM."), "Hello <2>, <1> and <4>.");
    assert.equal(say("@John, or @Zoë (PO)?"), "@John, or <5>?");
    assert.equal(say("kim@kim.de @kimberly @kim-lee npm/@kim `@kim` @channel"), "kim@kim.de @kimberly @kim-lee npm/@kim `@kim` @channel");
    assert.equal(say("```\n@kim\n```\n@kim"), "```\n@kim\n```\n<4>");
    assert.deepEqual([...rules.addressees("@kim, @zoe, @kim", people)], ["4", "1"]);
    assert.equal(rules.strangeName("@kim, ask @codex-birch", [...people, { name: "codex-birch", agent: true }]), false);
    assert.equal(rules.strangeName("@pat, `@decorator`", people), true);
    assert.equal(rules.strangeName("Just `@decorator`", people), false);
    assert.equal(say("(@[x] @$& @\\d"), "(@[x] @$& @\\d");
  });

  test("@Name rather addresses nobody than the wrong person", () => {
    const say = (t, people) => rules.tag(t, people, (u) => `<${u.id}>`);
    const jones = { id: "J", name: "Pat Jones", may: true };
    const zoe = { id: "Z", name: "Zoe Miller", may: true };
    assert.equal(say("@Pat Smith, @pat.smith, @Pat, can you?", [jones]), "@Pat Smith, @pat.smith, <J>, can you?");
    assert.equal(rules.strangeName("@Pat Smith, can you?", [jones]), true, "somebody to look up");
    assert.equal(say("@Pat Smith and @Pat", [jones, { id: "S", name: "Pat Smith" }]), "<S> and <J>");
    assert.equal(say("@Zoe, look", [{ id: "X", name: "Zoe" }, zoe]), "<Z>, look", "a stranger can't take the name");
    assert.equal(say("@John?", [{ id: "1", name: "John A", may: true }, { id: "2", name: "John B", may: true }, { id: "3", name: "John" }]), "@John?");
    // One word, and a surname after it that isn't known: the capital gives it away, else it is looked up.
    const max = { id: "M", name: "Max" };
    const lee = { id: "K", name: "kim lee" };
    const [zed, kim] = [{ id: "Q", name: "Zed" }, { id: "Q", name: "김민수" }];
    for (const more of [{ may: true }, { sure: true }]) {
      assert.equal(say("@Zed The build is green", [{ ...zed, ...more }]), "<Q> The build is green", "it is all they are called");
      assert.equal(say("@김민수 확인 부탁드립니다", [{ ...kim, ...more }]), "<Q> 확인 부탁드립니다");
      assert.equal(say("@Zed Park", [{ ...zed, ...more }, { id: "P", name: "Zed Park" }]), "<P>");
      assert.equal(say("@Pat Smith", [{ ...jones, ...more }]), "@Pat Smith", "a first name alone isn't");
    }
    for (const [t, who] of [["@Max Smith?", max], ["@山田 太郎", { id: "Y", name: "山田 花子" }], ["@محمد علي", { id: "A", name: "محمد حسن" }]]) assert.equal(say(t, [who]), t);
    assert.equal(say("@Pat de Vries", [jones]), "<J> de Vries");
    for (const [t, who] of [["@Pat de Vries", jones], ["@kim park", lee], ["@Max can you?", max]]) assert.equal(rules.strangeName(t, [who]), true, t);
    assert.equal(rules.strangeName("@kim lee can you?", [lee]), false);
    assert.equal(say("@kim park", [lee, { id: "P", name: "kim park" }]), "<P>");
    assert.equal(say("@Zoe PR 12, @Zoe I need, @Zoe CI", [zoe]), "<Z> PR 12, <Z> I need, <Z> CI");
    // Somebody who takes an agent's name.
    const agent = { name: "claude-otter", agent: true };
    assert.equal(say("@claude-otter does that, @claude-otter x too", [{ id: "1", name: "claude-otter" }, { id: "2", name: "claude-otter x" }, agent]), "@claude-otter does that, <2> too");
    // Letters that fold into others.
    assert.equal(say("We use @slack/bolt and @slack", [{ id: "1", name: "\u017flack" }]), "We use @slack/bolt and @slack");
    assert.equal(say("@\u03bcTorrent @\u00b5Torrent", [{ id: "1", name: "\u00b5Torrent" }]), "@\u03bcTorrent <1>");
    assert.equal(say("@\u0130lker and @ilker", [{ id: "1", name: "\u0130lker" }]), "<1> and <1>");
    const many = Array.from({ length: 260 }, (_, i) => ({ id: String(i), name: `zz ${"z".repeat(70)}${i}` }));
    const t0 = process.cpuUsage(); // not the clock: the machine may be busy with something else
    say("@zz ".repeat(16_000), many);
    const ms = process.cpuUsage(t0).user / 1000;
    assert.ok(ms < 4000, `${ms} ms`);
  });

  test("Teams: line breaks stay, tags are text", () => {
    assert.equal(teamsText("a\nb\n- c\n- d"), "a\n\nb\n- c\n- d");
    assert.equal(teamsText("<b>x</b> `<b>`"), "&lt;b>x&lt;/b> `<b>`");
  });

  test("Teams: of what a person writes only Teams' own tags go, and others' names stay", () => {
    assert.equal(plain("<p>Use Map<String, Foo> &amp; <strong>go</strong></p><p>on</p>"), "Use Map<String, Foo> & go\non");
    assert.equal(plain('<at id="0">Max</at> knows <emoji alt="🙂"></emoji>'), "@Max knows 🙂");
  });

  test("Discord: a name it doesn't take for a webhook is changed", () => {
    assert.deepEqual(["here", "everyone", "discord-fan", "ann"].map(persona), ["here-agent", "everyone-agent", "dis-cord-fan", "ann"]);
  });

  test("the roster names one supervisor, and warns in a public repo", () => {
    const workers = [{ name: "ann", tool: "claude", by: "zoe" }, { name: "bob", tool: "codex", by: "zoe", pausedAt: T0 }];
    const r = rules.rosterText({ repo: "acme/app", workers, supervisor: "ann", botsChannel: "#app-bots", isPublic: true, now: T0 });
    assert.match(r, /⭐ \*\*ann\*\* \(Claude Code, zoe\) is the supervisor/);
    assert.match(r, /Also here[^\n]*\*\*bob\*\* \(Codex, zoe, its human is away\)/);
    assert.match(r, /This repo is public/);
    const old = "2026-12-28T10:00:00.000Z";
    assert.equal(rules.elect([{ name: "bob", pausedAt: T0, seenAt: T0 }, { name: "ann", seenAt: T0 }], T0), "ann");
    assert.equal(rules.elect([{ name: "bob", seenAt: old }, { name: "ann", seenAt: T0 }], T0), "ann", "one that is there");
    assert.equal(rules.elect([{ name: "bob", seenAt: old }, { name: "ann", seenAt: T0, pausedAt: T0 }], T0), "ann");
    assert.equal(rules.elect([{ name: "bob", pausedAt: T0, seenAt: old }], T0), "bob");
    assert.equal(rules.elect([], T0), null);
  });
});

describe("files: tokens and who may write", () => {
  test("a pairing code works once, for a day, and dies after five wrong tries", () => {
    const zoe = { id: "1", name: "Zoe" };
    assert.equal(files.pair("discord", zoe, "ANYTHING"), "none");
    let code = files.newPair("discord", 1000);
    assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(files.pair("discord", zoe, code, 1000 + 25 * 3_600_000), "none", "too late");
    code = files.newPair("discord");
    for (let i = 0; i < 5; i++) assert.equal(files.pair("discord", zoe, "WRONGONE"), "wrong");
    assert.equal(files.pair("discord", zoe, code), "none", "tried too often");
    assert.equal(files.mayWrite("discord", "1"), false);
    code = files.newPair("discord");
    assert.equal(files.pair("discord", zoe, ` ${code.toLowerCase()} `), "ok");
    assert.equal(files.mayWrite("discord", "1"), true);
    assert.equal(files.pair("discord", { id: "2", name: "Max" }, code), "none");
    assert.equal(files.mayWrite("discord", "toString"), false);
    assert.equal(files.disallow("discord", "zoe"), "Zoe");
    assert.equal(files.mayWrite("discord", "1"), false);
  });

  test("who was taken off the list stays off until a person lets them in again", () => {
    const pat = { id: "5", name: "Pat" };
    files.allow("slack", [pat, { id: "6", name: "pat" }]);
    assert.deepEqual(files.disallow("slack", "Pat"), ["5", "6"], "two are called that: say which");
    assert.equal(files.disallow("slack", "5"), "Pat");
    files.allow("slack", [pat]); // an agent connects the chat once more, and Pat owns the app
    assert.equal(files.mayWrite("slack", "5"), false);
    assert.equal(files.pair("slack", pat, files.newPair("slack")), "ok");
    files.disallow("slack", "5");
    files.allow("slack", [pat], { again: true });
    assert.equal(files.mayWrite("slack", "5"), true);
  });

  test("a machine's bot for a repo is known by the same mark every time, and no other is", () => {
    const e = files.epochFor("slack", "abcdef0123456789");
    assert.match(e, /^[0-9a-f]{12}$/);
    assert.equal(files.epochFor("slack", "abcdef0123456789"), e);
    assert.notEqual(files.epochFor("slack", "abcdef0123456780"), e);
    assert.notEqual(files.epochFor("teams", "abcdef0123456789"), e);
  });

  test("tokens: the environment first, then collab's file, then Claude Code's Discord plugin", async () => {
    assert.equal(files.creds("slack", {}), null);
    assert.equal(files.creds("slack", { SLACK_BOT_TOKEN: "xoxb-1" }), null, "one of two is none");
    const dir = path.join(HOME, "claude-config", "channels", "discord");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, ".env"), 'OTHER=1\nexport DISCORD_BOT_TOKEN="from.the.plugin"\n');
    const env = { CLAUDE_CONFIG_DIR: path.join(HOME, "claude-config") };
    assert.equal(files.creds("discord", env), null, "a person chooses that one first");
    assert.equal(files.pluginToken(env), "from.the.plugin");
    files.usePlugin(env);
    assert.equal(files.usesPlugin(), true);
    assert.equal(files.creds("discord", {}).token, "from.the.plugin", "an agent without that CLAUDE_CONFIG_DIR finds it too");
    assert.match(files.creds("discord", env).from, /Claude Code's Discord plugin/);
    renameSync(path.join(dir, ".env"), path.join(dir, "gone"));
    assert.equal(files.creds("discord", env), null, "the plugin is gone");
    renameSync(path.join(dir, "gone"), path.join(dir, ".env"));
    files.dropCreds("discord");
    files.saveRoom("discord", { key: "abcdef0123456789", rev: "1" });
    assert.equal(files.creds("discord", env).token, "from.the.plugin", "a repo that was connected before anybody was asked stays so");
    files.saveRoom("discord", { key: "abcdef0123456789", rev: "1", tokens: "DISCORD_BOT_TOKEN in the environment" });
    assert.equal(files.creds("discord", env), null, "a repo with other tokens says nothing about the plugin");
    files.dropRoom("discord", "abcdef0123456789");
    assert.equal(files.creds("discord", env), null);
    files.saveCreds("discord", { token: "saved" });
    assert.equal(files.creds("discord", env).token, "saved");
    assert.equal(files.creds("discord", { ...env, DISCORD_BOT_TOKEN: "given" }).token, "given");
    assert.equal(files.dropCreds("discord"), true);
    assert.equal(files.creds("discord", {}), null);
  });

  test("the channels that are set for a repo: what isn't one is skipped, and the rest of the file stays", () => {
    const place = { server: "T1", bots: { id: "C1", name: "app-bots" }, po: { id: "19:x@thread.tacv2", name: "app-po", picked: true } };
    const chats = (chat) => inbox.state(new Map([["settings.json", JSON.stringify({ chat })]])).chats;
    assert.deepEqual(chats({ slack: place, irc: place }), { slack: place });
    for (const bad of [null, [], "x", { ...place, server: "../x" }, { ...place, server: 1 }, { ...place, po: { id: "a/../b", name: "x" } }, { ...place, po: { id: "C2" } }, { ...place, po: place.bots }]) assert.deepEqual(chats({ slack: bad }), {}, JSON.stringify(bad));
    assert.deepEqual(chats({ slack: { ...place, bots: { id: "C1", name: "a\u001b[31m\nb", token: "x" } } }).slack.bots.name.includes("\u001b"), false);
    assert.deepEqual(inbox.state(new Map([["settings.json", "{"]])).chats, {});
    const before = new Map([["settings.json", JSON.stringify({ tasks: { quietHours: 3 }, later: 1, chat: { discord: { newer: true } } })]]);
    const change = inbox.placeChat(before, { changes: new Map() }, "slack", place);
    assert.deepEqual(JSON.parse(change.changes.get("settings.json")), { tasks: { quietHours: 3 }, later: 1, chat: { discord: { newer: true }, slack: place } });
    assert.equal(inbox.placeChat(change.changes, { changes: new Map() }, "slack", place).changes.size, 0, "the same again is no change");
  });

  test("channels are found by name, id or a part of the name, and the repo's come first", () => {
    const all = [{ id: "1", name: "general" }, { id: "2", name: "app-talk", people: 3 }, { id: "3", name: "talk", hidden: true }, { id: "4", name: "Talk" }];
    assert.deepEqual(named(all, "#Talk").map((c) => c.id), ["3", "4"]);
    assert.deepEqual(named(all, "3").map((c) => c.id), ["3"]);
    assert.deepEqual(near(all, "the talk").map((c) => c.id), ["2", "3", "4"]);
    assert.deepEqual(near(all, "nope"), []);
    assert.equal(sorted(all, "app")[0].id, "2");
    assert.deepEqual(shown(all).lines, ["#general", "#app-talk (3 in it)", "#talk (id 3, private)", "#Talk (id 4)"]);
    assert.equal(shown(Array.from({ length: 40 }, (_, i) => ({ id: String(i), name: `c${i}` }))).more, 15);
  });

  test("the setup's window: how each system opens it, without an agent's marks, and when it doesn't", () => {
    const env = { PATH: path.join(HOME, "bin"), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", HOME };
    const ran = [];
    const run = (...a) => { ran.push(a); return { status: 0 }; };
    assert.equal(openWindow("slack", { key: "abcdef0123456789", env, os: "win32", run }), true);
    const [cmd, args, opts] = ran.pop();
    assert.equal(cmd, "powershell.exe");
    assert.equal(opts.windowsHide, true, "only the setup's own window shows");
    assert.match(args.at(-1), /Start-Process/);
    assert.equal(opts.env.COLLAB_ARGS, "bot setup slack --window --for abcdef0123456789");
    assert.ok(!machine.isAgentEnv(opts.env));
    for (const mark of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_SANDBOX", "GEMINI_CLI", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE", "COLLAB_OPENCODE_SESSION", "AI_AGENT"]) {
      assert.ok(machine.isAgentEnv({ [mark]: "x" }), mark);
      assert.ok(!machine.isAgentEnv(machine.personEnv({ [mark]: "x" })), mark);
    }
    assert.equal(openWindow("slack", { env, os: "darwin", run }), true);
    const script = readFileSync(ran.pop()[1][0], "utf8");
    assert.match(script, /^#!\/bin\/sh\n[\s\S]*exec '.*' '.*collab\.mjs' 'bot' 'setup' 'slack' '--window'\n$/);
    // Linux: with a screen and a terminal on the path.
    const started = [];
    const start = (...a) => { started.push(a); return { on() { return this; }, unref() {} }; };
    assert.equal(openWindow("slack", { env, os: "linux", start }), false, "no screen");
    assert.equal(openWindow("slack", { env: { ...env, DISPLAY: ":0" }, os: "linux", start }), false, "no terminal");
    mkdirSync(env.PATH, { recursive: true });
    writeFileSync(path.join(env.PATH, "xterm"), "");
    assert.equal(openWindow("slack", { env: { ...env, DISPLAY: ":0" }, os: "linux", start }), true);
    assert.deepEqual([started[0][0], started[0][1][0], started[0][1].slice(-4)], ["xterm", "-e", ["bot", "setup", "slack", "--window"]]);
    for (const no of ["COLLAB_NO_WINDOW", "CI", "SSH_CONNECTION"]) assert.equal(openWindow("slack", { env: { ...env, [no]: "1" }, os: "win32", run }), false, no);
    assert.equal(ran.length, 0);
    rmSync(files.dir("slack"), { recursive: true, force: true });
  });

  test("one bot process per platform: a second one is turned away, a dead one is replaced", () => {
    const a = files.takeHost("slack", { version: "1" });
    assert.ok(a.held());
    assert.equal(files.takeHost("slack", { version: "1" }), null);
    files.dropHost("slack");
    assert.equal(a.held(), false);
    const b = files.takeHost("slack", { version: "1" });
    assert.ok(b && !a.held());
    a.free();
    assert.ok(b.held(), "the old one doesn't take the new one's place away");
    b.free();
    assert.equal(files.hostAlive("slack"), null);
  });
});

describe("the login's questions", () => {
  test("Teams: whoever may not add an app hears who can change that, before one is made", () => {
    assert.equal(customApps({ tenant: true, user: true }), "");
    assert.equal(customApps({ tenant: null, user: null }), "", "nobody knows: go on");
    assert.equal(customApps(), "");
    assert.match(customApps({ tenant: false, user: true }), /Nothing was made[^\n]*for everyone: Teams apps/);
    assert.doesNotMatch(customApps({ tenant: false, user: true }), /for you/);
    assert.match(customApps({ tenant: true, user: false }), /admin\.teams\.microsoft\.com, for you: Users/);
  });

  test("Microsoft's command line is found where node's folder isn't on the PATH", () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
    assert.match(runCli("node --version", { capture: true, env: { ...env, Path: HOME } }), /^v\d+/);
    assert.match(runCli("node --version", { capture: true, env }), /^v\d+/);
  });

  test("Microsoft's command line fails: what it says about it is passed on, and nothing else of what it printed", () => {
    const f = path.join(HOME, "fails.mjs");
    writeFileSync(f, 'console.log(JSON.stringify({ ok: false, secret: "s3cret", error: { code: "AUTH_TOKEN_FAILED", message: "Failed to get TDP token.", suggestion: "Try again." } }, null, 2)); process.exit(1);');
    assert.throws(() => runCli(`node "${f}"`, { capture: true }), (e) => /this did not work: node [^\n]*\nMicrosoft's Teams CLI says: Failed to get TDP token\. Try again\.$/.test(e.message) && !e.message.includes("s3cret") && e.brief === "Microsoft's Teams CLI failed, and says: Failed to get TDP token. Try again.");
    writeFileSync(f, 'console.log(JSON.stringify({ error: { message: "zoe@example.com may not. Key " + "k".repeat(50) } })); process.exit(1);');
    assert.throws(() => runCli(`node "${f}"`, { capture: true }), (e) => e.brief === "Microsoft's Teams CLI failed, and says: (an account) may not. Key …");
    writeFileSync(f, 'console.log("CLIENT_SECRET=s3cret"); process.exit(1);');
    assert.throws(() => runCli(`node "${f}"`, { capture: true }), (e) => !e.message.includes("s3cret"));
  });

  test("a sign-in that fails: what Microsoft says reaches the agent, without the account and without keys", async () => {
    const f = path.join(HOME, "login.mjs");
    writeFileSync(f, 'console.error("\\x1b[31minvalid_grant: AADSTS53003: Access has been blocked for zoe@example.com.\\x1b[39m"); process.exit(1);');
    await assert.rejects(runCli(`node "${f}"`, { hear: true }), (e) => e.brief === "Microsoft's Teams CLI failed, and says: invalid_grant: AADSTS53003: Access has been blocked for (an account)");
    writeFileSync(f, "");
    assert.equal(await runCli(`node "${f}"`, { hear: true }), "");
    assert.equal(reason(`npm warn x\nfirst\r\n\na\nb\n${"k".repeat(60)} c\n`), "a b … c");
  });

  test("nobody is asked who clicks where no window can open", () => {
    assert.equal(canOpen({ env: {}, os: "win32" }), true);
    assert.equal(canOpen({ env: {}, os: "darwin" }), true);
    for (const env of [{ CI: "1" }, { SSH_TTY: "/dev/pts/1" }, { COLLAB_NO_WINDOW: "1" }]) assert.equal(canOpen({ env, os: "win32" }), false);
    assert.equal(canOpen({ env: { PATH: HOME }, os: "linux" }), false, "no screen");
    assert.equal(canOpen({ env: { DISPLAY: ":0", PATH: path.join(HOME, "no-such") }, os: "linux" }), false, "no terminal");
  });

  test("Teams: an account that can't make apps is noticed", () => {
    assert.match(wrongAccount({ loggedIn: true, tenantId: "9188040d-6c67-4c5b-b112-36a304b66dad", tdp: { connected: false } }), /personal Microsoft account/);
    assert.match(wrongAccount({ loggedIn: true, tenantId: "t", tdp: { connected: false } }), /no access to making Teams apps/);
    for (const ok of [null, { loggedIn: true, tenantId: "t" }, { loggedIn: true, tenantId: "t", tdp: { connected: true } }]) assert.equal(wrongAccount(ok), "");
  });

  test("a line is read without being shown; input that ends is an answer or a stop, never silence", async () => {
    const { PassThrough } = await import("node:stream");
    const { askSecret } = await import("../../bots/lib/login.mjs");
    const ask = (...parts) => {
      const input = new PassThrough();
      let shown = "";
      const going = askSecret("Token: ", { input, output: { write: (s) => { shown += s; } } });
      for (const p of parts) input.write(p);
      return { input, going, shown: () => shown };
    };
    const a = ask(" xoxb-1", "2\b3\r\n");
    assert.equal(await a.going, "xoxb-13");
    assert.equal(a.shown(), "Token: \n");
    const b = ask("xoxb-2");
    b.input.end();
    assert.equal(await b.going, "xoxb-2");
    const c = ask();
    c.input.end();
    await assert.rejects(c.going, /stopped: nothing more to read/);
    await assert.rejects(ask("\x03").going, /stopped/);
  });
});

describe("net", () => {
  test("the test address is taken for this machine only", () => {
    assert.equal(net.api("https://discord.com/api", "/discord", {}), "https://discord.com/api");
    assert.equal(net.api("https://x", "/discord", { COLLAB_BOT_API: "http://127.0.0.1:99/zzz" }), "http://127.0.0.1:99/discord");
    for (const u of ["https://evil.example", "http://127.0.0.1.evil.example", "http://127.0.0.1@evil.example"]) assert.throws(() => net.api("https://x", "/y", { COLLAB_BOT_API: u }), /only name this machine/, u);
  });

  test("a rate limit and a failing server are waited out; no error names a token", async () => {
    let n = 0;
    const s = createServer((q, r) => {
      n += 1;
      if (n === 1) { r.writeHead(429, { "retry-after": "0" }); return r.end("{}"); }
      if (n === 2) { r.writeHead(502); return r.end("<html>"); }
      r.end('{"ok":true}');
    });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${s.address().port}/secret-token`;
    const r = await net.request("X: try", url);
    assert.deepEqual([r.status, r.data, n], [200, { ok: true }, 3]);
    await new Promise((d) => s.close(d));
    await assert.rejects(net.request("X: try", url, { tries: 1, headers: { Authorization: "Bearer secret-token" } }), (e) => e.network && /^X: try: no answer/.test(e.message) && !e.message.includes("secret-token"));
  });

  test("a limit that says no time is waited out longer each time, and one of hours is handed back", async () => {
    let n = 0;
    let after = null;
    const s = createServer((q, r) => { n += 1; r.writeHead(n < 3 || after ? 429 : 200, after ? { "retry-after": after } : {}); r.end("{}"); });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${s.address().port}/`;
    const t0 = Date.now();
    assert.equal((await net.request("X: try", url)).status, 200);
    assert.ok(Date.now() - t0 > 1000, `${Date.now() - t0} ms`);
    after = "7200";
    await assert.rejects(net.request("X: try", url), (e) => e.status === 429 && e.retryMs >= 7_200_000);
    await new Promise((d) => s.close(d));
  });

  test("requests under one limit end together, however many tries are left", async () => {
    const server = createServer(() => {}); // takes the request, and never answers
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const t0 = Date.now();
    await assert.rejects(net.within(400, () => net.request("Test", `http://127.0.0.1:${server.address().port}/`)), (e) => /Test: took too long/.test(e.message) && e.network);
    assert.ok(Date.now() - t0 < 3000);
    server.closeAllConnections();
    server.close();
  });

  test("a post is never sent twice blindly: a lost answer is an error that says so", async () => {
    let n = 0;
    const s = createServer((q, r) => { n += 1; if (n === 1) q.socket.destroy(); else { r.writeHead(502); r.end(); } });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${s.address().port}/`;
    for (let i = 1; i <= 2; i++) {
      await assert.rejects(net.request("X: post", url, { method: "POST", once: true }), (e) => e.maybe && e.network);
      assert.equal(n, i);
    }
    await new Promise((d) => s.close(d));
    // Nothing listens there: it never left, so it may be tried again, and nobody has to look for it.
    await assert.rejects(net.request("X: post", url, { method: "POST", once: true, tries: 2 }), (e) => !e.maybe && e.network);
  });

  test("a socket: none is opened after the stop, and a handler that throws ends only the connection", async () => {
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(net.openSocket("X", "ws://127.0.0.1:9/", { signal: stop.signal, onText: () => {} }), /stopped/);
    const fake = await chatServer();
    const sock = await net.openSocket("X", `${fake.url.replace("http", "ws")}/slack-ws`, { onText: () => { throw new Error("a bug"); } });
    assert.equal((await sock.closed).error.message, "a bug");
    await fake.close();
  });

  test("a connection that can never work ends the loop; another is tried again", async () => {
    let n = 0;
    const stop = new AbortController();
    await assert.rejects(net.keepConnected(async () => { if (++n < 3) throw new net.ChatError("hiccup"); throw new net.ChatError("bad token", { fatal: true }); }, { signal: stop.signal, log: () => {}, steps: [1] }), /bad token/);
    assert.equal(n, 3);
  });
});

describe("the platforms when something goes wrong", () => {
  let fake, env;
  before(async () => {
    fake = await chatServer();
    env = { COLLAB_BOT_API: fake.url };
  });
  after(() => fake.close());

  test("each platform makes its own kind of mention of a person's name, and nothing else rings", async () => {
    const people = [{ id: "42", name: "Zoe" }, { id: "77", name: "Kim Lee" }];
    const text = "@Zoe, ask @Kim about `@Zoe` <@99> <!channel> @everyone";
    const f = fake.discord;
    await new Discord({ token: f.token }, { env }).post(f.channel("general").id, { text, as: "ann", ping: people[0], people });
    const d = f.posts("general").at(-1);
    assert.equal(d.text, "<@42>, ask <@77> about `@Zoe` <@99> <!channel> @everyone", "Zoe is named already, so no mention goes before it");
    assert.deepEqual([d.parse, d.users], [[], ["42", "77"]]);
    await new Slack({ bot: fake.slack.bot, app: fake.slack.app }, { env }).post("C1", { text, ping: { id: "U1", name: "Pat" }, people });
    assert.equal(fake.slack.posts("general").at(-1).text, "<@U1> <@42>, ask <@77> about `@Zoe` &lt;@99&gt; &lt;!channel&gt; @everyone");
    files.savePlace("teams", { id: "19:team@thread.tacv2", group: "g-1", name: "Test team", serviceUrl: "https://smba.trafficmanager.net/emea/", channels: ["19:general@thread.tacv2"] });
    await new Teams({ id: fake.teams.appId, secret: fake.teams.secret, tenant: fake.teams.tenant }, { env }).post("19:general@thread.tacv2", { text: "@Zoe and @Kim, <at>Pat</at>: @Zoe?", people });
    const t = fake.teams.posts("General").at(-1);
    assert.equal(t.text, "<at>Zoe</at> and <at>Kim Lee</at>, &lt;at>Pat&lt;/at>: <at>Zoe</at>?");
    assert.deepEqual(t.entities.map((e) => [e.text, e.mentioned.id]), [["<at>Zoe</at>", "42"], ["<at>Kim Lee</at>", "77"]]);
    rmSync(files.dir("teams"), { recursive: true, force: true });
    for (const x of [f, fake.slack, fake.teams]) x.messages.length = 0;
  });

  test("Discord: a post whose answer got lost is found, not repeated; an old post isn't edited", async () => {
    const d = new Discord({ token: fake.discord.token }, { env });
    const id = fake.discord.channel("general").id;
    fake.lose = (p) => /^\/webhooks\/.*/.test(p);
    const p = await d.post(id, { text: "Only once", as: "ann" });
    assert.equal(fake.lost, 1);
    assert.deepEqual(fake.discord.posts("general").map((x) => x.id), [p.id]);
    // The process ended before it heard: the next one looks first.
    const again = await new Discord({ token: fake.discord.token }, { env }).post(id, { text: "Only once", as: "ann", since: Date.now() });
    assert.equal(again.id, p.id);
    // One that never arrived is sent.
    await d.post(id, { text: "Another", since: Date.now() });
    assert.equal(fake.discord.posts("general").length, 2);
    // A second part that is missing is sent, the first is not.
    await d.post(id, { text: `${"a".repeat(1850)}\n\n${"b".repeat(900)}`, sent: ["1"] });
    assert.match(fake.discord.posts("general").at(-1).text, /^b+$/);
    fake.discord.noEdits = true;
    assert.equal(await d.edit(id, p.id, "Changed"), false);
    fake.discord.noEdits = false;
    fake.discord.refuse = /forbidden/;
    await assert.rejects(d.post(id, { text: "forbidden" }), (e) => e.status === 400 && !e.maybe);
  });

  test("Slack: the same, with its emoji names; and answers in threads are in the history", async () => {
    const s = new Slack({ bot: fake.slack.bot, app: fake.slack.app }, { env });
    fake.lose = (p) => p === "/chat.postMessage";
    const p = await s.post("C1", { text: "✅ answers **ann** <now>", as: "bob" });
    assert.equal(fake.lost, 2);
    assert.deepEqual(fake.slack.posts("general").map((x) => x.id), [p.id]);
    fake.slack.noEdits = true;
    assert.ok(!(await s.edit("C1", p.id, "Changed")));
    const from = s.cursor(Date.now() - 1000);
    fake.slack.say("general", "In the thread", { thread: p.id, live: false });
    fake.slack.say("general", "In the channel", { live: false });
    assert.deepEqual((await s.history("C1", from)).filter((m) => !m.bot).map((m) => m.text), ["In the channel"]);
    const all = (await s.history("C1", from, { threads: [p.id] })).filter((m) => !m.bot);
    assert.deepEqual(all.map((m) => [m.text, m.thread]), [["In the thread", p.id], ["In the channel", null]]);
  });

  test("Teams: the same; only the bot's own mention goes, and tokens go to Microsoft's addresses only", async () => {
    const t = fake.teams;
    files.savePlace("teams", { id: "19:team@thread.tacv2", group: "g-1", name: "Test team", serviceUrl: "https://smba.trafficmanager.net/emea/", channels: ["19:general@thread.tacv2"] });
    const teams = new Teams({ id: t.appId, secret: t.secret, tenant: t.tenant }, { env });
    fake.lose = (p, b) => p === "/v3/conversations";
    const p = await teams.post("19:general@thread.tacv2", { text: "Done:\n- **one**\n- two", as: "ann" });
    assert.equal(fake.lost, 3);
    assert.deepEqual(t.posts("General").map((x) => x.id), [p.id]);
    const got = [];
    const stop = new AbortController();
    const going = teams.start({ signal: stop.signal, onMessage: (m) => got.push(m) });
    await until("the sockets", () => t.sockets.size === 3);
    t.say("General", "<at>collab</at> ask <at>Max</at> about List<T>", { entities: [{ type: "mention", mentioned: { id: `28:${t.appId}`, name: "collab" }, text: "<at>collab</at>" }, { type: "mention", mentioned: { id: "29:max", aadObjectId: "max-entra", name: "Max" }, text: "<at>Max</at>" }, { type: "mention", mentioned: { id: "19:general@thread.tacv2", name: "General" }, text: "<at>General</at>" }] });
    await until("it", () => got.length);
    assert.deepEqual([got[0].text, got[0].user.id], ["ask @Max about List<T>", "zoe-entra"]);
    assert.deepEqual(got[0].mentions, [{ id: "max-entra", name: "Max" }], "people alone: not the bot, and no channel");
    assert.equal((await teams.history("19:general@thread.tacv2", "0")).filter((m) => !m.bot).at(-1).user.id, "zoe-entra");
    stop.abort();
    await going;
    // An address of somebody else's under a name Microsoft shares out.
    files.savePlace("teams", { id: "19:team@thread.tacv2", serviceUrl: "https://evil.trafficmanager.net/" });
    const hosts = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (u) => { hosts.push(new URL(u).hostname); return new Response(JSON.stringify({ access_token: "x", activityId: "1" }), { status: 200 }); };
    try {
      await new Teams({ id: "a", secret: "b", tenant: "c" }, { env: {} }).post("19:general@thread.tacv2", { text: "Hi" });
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual(hosts, ["login.microsoftonline.com", "smba.trafficmanager.net"]);
    rmSync(files.dir("teams"), { recursive: true, force: true });
  });

  test("the bot process shows signs of life while a post takes its time, and ends when its last repo does", async () => {
    const w = world();
    let free;
    const slow = new Promise((r) => { free = r; });
    try {
      const chat = { start: ({ signal, onUp }) => { onUp(); return net.sleep(1e8, signal); }, post: async () => { await slow; return { id: "1", thread: null }; }, edit: async () => true, react: async () => {} };
      files.saveCreds("slack", { bot: "xoxb-1", app: "xapp-1" });
      const ann = w.agent("claude", "11111111-dddd-4aaa-8aaa-000000000009");
      await ann.join("--as", "ann");
      const { store, inbox, iso } = await import("../../bots/lib/core.mjs");
      const ctx = store.open(w.clone("ws"));
      const epoch = files.epochFor("slack", ctx.key);
      store.write(ctx, (all) => inbox.join(all, { name: "po-slack", tool: "human", by: "x", epoch, now: iso(), extra: { bot: "slack" } }));
      files.saveRoom("slack", { rev: "1", platform: "slack", key: ctx.key, name: "po-slack", epoch, clone: ctx.common, top: ctx.top, server: { id: "T" }, channels: { bots: { id: "B", name: "b" }, po: { id: "P", name: "p" } } });
      const done = runHost("slack", { env: {}, tickMs: 20, beatMs: 50, makeChat: () => chat });
      await until("a step waits for the post", () => files.loadState("slack", ctx.key)?.names !== undefined);
      await net.sleep(400);
      const at = files.loadHost("slack").at;
      await until("a later sign of life", () => files.loadHost("slack").at > at, { ms: 3000 });
      free();
      files.dropRoom("slack", ctx.key);
      assert.equal(await done, "empty");
      assert.equal(files.loadHost("slack"), null);
      assert.doesNotMatch(await ann.run("who"), /po-slack/);
    } finally {
      free();
      rmSync(files.dir("slack"), { recursive: true, force: true });
      w.cleanup();
    }
  });
});

describe("a bot process of its own", () => {
  let w, fake, pid;
  // An older collab is installed on this machine, one that knows nothing of bots.
  const installed = path.join(HOME, ".collab", "bin");
  before(async () => {
    w = world();
    fake = await chatServer();
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "collab.mjs"), "process.exit(2);\n");
  });
  after(async () => {
    rmSync(installed, { recursive: true, force: true });
    if (pid && machine.alive(pid)) process.kill(pid);
    await fake.close();
    w.cleanup();
  });

  test("commands name the installed launcher only when it runs this very program", () => {
    const own = path.resolve("skills/collab").replaceAll("\\", "/");
    assert.equal(machine.self(), `${own}/bin/collab.mjs`);
    const link = path.join(HOME, ".collab", "skill");
    symlinkSync(path.resolve("skills/collab"), link, "junction");
    try {
      assert.equal(machine.self(), path.join(installed, "collab.mjs").replaceAll("\\", "/"));
    } finally {
      rmSync(link); // the link alone
    }
    assert.ok(existsSync(path.join(own, "bin", "collab.mjs")));
  });

  test("join says so when the process ends at once", async () => {
    const extraEnv = { COLLAB_BOT_API: fake.url, DISCORD_BOT_TOKEN: fake.discord.token };
    const lone = world();
    try {
      const a = lone.agent("claude", "11111111-dddd-4aaa-8aaa-000000000003", { extraEnv, io: { startHost: () => true, readyMs: 300 } });
      await assert.rejects(a.join("--discord"), /the Discord bot's process did not start, or ended at once\. Run it in a terminal to see why: node ".*skills\/collab\/bin\/collab\.mjs" bot run discord/);
    } finally {
      lone.cleanup();
      rmSync(files.dir("discord"), { recursive: true, force: true });
    }
  });

  test("join with the chat's flag replaces a bot of another version, and leaves one of its own", async () => {
    const extraEnv = { COLLAB_BOT_API: fake.url, DISCORD_BOT_TOKEN: fake.discord.token };
    const lone = world();
    let started = 0;
    try {
      const a = lone.agent("claude", "11111111-dddd-4aaa-8aaa-000000000004", { extraEnv, io: { startHost: () => { started++; return true; }, readyMs: 300, hostGoneMs: 100 } });
      const old = files.takeHost("discord", { version: "0.0.1" });
      await assert.rejects(a.join("--discord"), /did not start/); // the stand-in for the new one does nothing
      assert.deepEqual([started, old.held()], [1, false]);
      const same = files.takeHost("discord", { version: VERSION });
      assert.match(await a.join("--discord"), /Discord: connecting/);
      assert.deepEqual([started, same.held()], [1, true]);
      same.free();
    } finally {
      lone.cleanup();
      rmSync(files.dir("discord"), { recursive: true, force: true });
    }
  });

  test("join starts it apart from the shell; it works, survives, and stop ends it", async () => {
    const extraEnv = { COLLAB_BOT_API: fake.url, DISCORD_BOT_TOKEN: fake.discord.token };
    const claude = w.agent("claude", "11111111-dddd-4aaa-8aaa-000000000001", { extraEnv, io: { startHost } });
    const t0 = Date.now();
    const out = await claude.join("--discord");
    assert.match(out, /Discord: connected as collab-bot/, `after ${Date.now() - t0} ms: ${out}`);
    pid = files.hostAlive("discord").pid;
    assert.notEqual(pid, process.pid);
    fake.discord.say("ws-po", "Hello from the phone");
    await until("the ask", async () => /Hello from the phone/.test(await claude.run("inbox")));
    // Another repo on this machine is served by the same process.
    const other = world();
    try {
      const b = other.agent("claude", "11111111-dddd-4aaa-8aaa-000000000002", { extraEnv, io: { startHost } });
      const said = await b.join("--discord", "--po-channel", "other-po", "--bots-channel", "other-bots");
      assert.match(said, /#other-po \(new\)/);
      assert.equal(files.hostAlive("discord").pid, pid);
      assert.match(await claude.run("bot", "stop", "discord"), /disconnected from Discord/);
      assert.equal(files.hostAlive("discord").pid, pid, "it goes on for the other repo");
      await b.run("bot", "stop", "discord");
    } finally {
      other.cleanup();
    }
    await until("it is gone", () => !machine.alive(pid));
    assert.ok(!existsSync(path.join(files.dir("discord"), "bot.json")));
    assert.ok(!readFileSync(files.logFile("discord"), "utf8").includes(fake.discord.token));
    rmSync(files.dir("discord"), { recursive: true, force: true });
  });
});
