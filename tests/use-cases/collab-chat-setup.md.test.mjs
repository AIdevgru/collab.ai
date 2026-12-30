// Use case: tests/use-cases/collab-chat-setup.md
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { BIN, HOME, world } from "../helpers/world.mjs";

const { runHost } = await import("../../bots/lib/host.mjs");
const files = await import("../../bots/lib/files.mjs");
const { inbox, store } = await import("../../bots/lib/core.mjs");

const hosts = [];
function startHost(p, { env }) {
  const stop = new AbortController();
  hosts.push({ stop, done: runHost(p, { env, signal: stop.signal, tickMs: 50, beatMs: 100 }) });
  return true;
}
async function killHosts() {
  for (const h of hosts) h.stop.abort();
  return Promise.all(hosts.splice(0).map((h) => h.done));
}

// Something a person does later: nobody waits for it but the setup.
function later() {
  let done;
  const wait = new Promise((r) => { done = r; });
  return { wait, done };
}

describe("The guided setup", () => {
  let w, fake, s, d, claude, codex, zoe, extraEnv, key;
  const windows = []; // what openWindow opened: { p, key, out(), done }
  let paste = async () => { throw new Error("nothing to paste"); };
  const which = []; // what Zoe answers when there are two bots to choose from
  const quick = { everyMs: 20, patienceMs: 20_000 };
  // A window on Zoe's screen: the real command, in this process.
  const openWindow = (p, { key: k, env }) => {
    assert.ok(env.CLAUDE_CODE_SESSION_ID);
    const win = { p, key: k, text: "", enter: later() };
    const person = w.agent("human", null, { extraEnv: { ...extraEnv, ...(env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } : {}) }, io: { startHost, ...quick, ask: (q) => paste(q), askLine: (q) => (/^1 or 2/.test(q) ? which.shift() : win.enter.wait), out: (x) => { win.text += `${x}\n`; } } });
    win.done = person.try("bot", "setup", p, "--window", "--for", k);
    windows.push(win);
    return true;
  };
  const io = { startHost, hostGoneMs: 400, personMs: 250, openWindow };
  const join = (...more) => claude.run("join", "--tool", "claude", "--slack", "--setup", "manual", ...more); // who clicks: collab-chat-ways.md
  // What is set for the repo's collab, as every machine sees it.
  const setting = () => inbox.state(store.read(store.open(w.clone("ws"))).files).chats;
  // Pat's agent, on a machine of its own: another process, with another home.
  const pats = (...argv) => pats.with({}, ...argv);
  pats.with = (more, ...argv) => new Promise((done) => {
    const env = { ...process.env, ...extraEnv, ...more, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "33333333-eeee-4aaa-8aaa-000000000003", COLLAB_HOME: path.join(HOME, "machine-pat") };
    execFile(process.execPath, [BIN, ...argv], { cwd: w.clone("pat"), env, windowsHide: true }, (e, out, err) => done({ code: e ? e.code : 0, out, err }));
  });
  const sent = (name, re) => s.posts(name).find((p) => re.test(p.text));

  before(async () => {
    w = world();
    fake = await chatServer();
    s = fake.slack;
    d = fake.discord;
    s.channels.push({ id: "C20", name: "random", is_member: false, num_members: 12 }, { id: "C21", name: "ws-talk", is_member: false, num_members: 3 }, { id: "C22", name: "board", is_member: true, is_private: true });
    extraEnv = { COLLAB_BOT_API: fake.url };
    claude = w.agent("claude", "11111111-eeee-4aaa-8aaa-000000000001", { extraEnv, io });
    codex = w.agent("codex", "22222222-eeee-4aaa-8aaa-000000000002", { extraEnv, io });
    zoe = w.agent("human", null, { extraEnv, io: { startHost, hostGoneMs: 400 } });
  });
  after(async () => {
    await killHosts();
    await fake.close();
    w.cleanup();
  });

  test("1: closed halfway: the agent asks first, and opens it again only then", async () => {
    paste = async () => { throw Object.assign(new Error("stopped"), { name: "ChatError" }); };
    const r = await claude.try("join", "--tool", "claude", "--as", "claude-otter", "--slack", "--setup", "manual");
    claude.name = "claude-otter";
    windows[0].enter.done("");
    assert.equal(r.code, 2);
    assert.match(r.err, /your user closed the window with the setup before it was done\. Ask them/);
    assert.equal((await windows[0].done).code, 5);
    assert.match(windows[0].text, /This did not work: stopped\nYour agent opens this window again/);
    assert.equal(files.guide("slack"), null);
  });

  test("1: two agents that wait both hear that it was closed", async () => {
    const shut = later();
    paste = async () => { await shut.wait; throw Object.assign(new Error("stopped"), { name: "ChatError" }); };
    const patient = { extraEnv, io: { ...io, personMs: 20_000 } };
    const one = w.agent("claude", claude.sid, patient).try("join", "--tool", "claude", "--slack", "--setup", "manual");
    await until("the window", () => files.guide("slack")?.stage === "tokens");
    const two = w.agent("codex", codex.sid, patient).try("join", "--tool", "codex", "--as", "codex-birch", "--slack", "--setup", "manual");
    await until("the second is there", async () => /codex-birch/.test(await claude.run("who")));
    shut.done();
    for (const r of await Promise.all([one, two])) assert.match(r.err, /your user closed the window[^\n]*Ask them/);
    assert.equal(windows.length, 2);
    windows.pop().enter.done("");
  });

  test("1: closed while no agent was waiting: it asks first all the same", async () => {
    paste = async () => { await new Promise((r) => setTimeout(r, 900)); throw Object.assign(new Error("stopped"), { name: "ChatError" }); };
    assert.match(await join(), /Slack is being set up/);
    windows[1].enter.done("");
    await windows[1].done;
    const r = await claude.try("join", "--tool", "claude", "--slack", "--setup", "manual");
    assert.match(r.err, /your user closed the window[^\n]*Ask them/);
    assert.equal(windows.length, 2, "no other window");
    windows.length = 1;
  });

  test("1: when the setup itself fails, the agent hears why, and not that Zoe closed it", async () => {
    paste = async () => { throw Object.assign(new Error("this did not work: npx something"), { name: "ChatError", brief: "Microsoft's Teams CLI failed, and says: no" }); };
    const r = await claude.try("join", "--tool", "claude", "--slack", "--setup", "manual");
    assert.equal(r.code, 2);
    assert.match(r.err, /did not work: Microsoft's Teams CLI failed, and says: no\nThe window shows that too\. Help them[^\n]*it may print a secret[^\n]*run this again/);
    assert.doesNotMatch(r.err, /npx/, "a command that prints a secret isn't for the agent");
    assert.doesNotMatch(r.err, /closed the window/);
    assert.match(windows[1].text, /This did not work: this did not work: npx something/);
    windows.pop().enter.done("");
  });

  test("1: a window opens on Zoe's screen, one, and the agent waits for it", async () => {
    const here = later();
    paste = async (q) => { await here.wait; return /Bot User/.test(q) ? s.bot : s.app; };
    const out = await join();
    assert.match(out, /Slack is being set up: a window opened on your user's screen[\s\S]*Then run this again right away[\s\S]*join --tool claude --slack --setup manual\nNever ask for a token/);
    assert.match(await join("--server", "Test team"), /being set up[\s\S]*--slack --server "Test team" --setup manual/, "what was asked for isn't forgotten");
    assert.match(await join("--channel"), /being set up[\s\S]*--slack --channel --setup manual\nNever/);
    assert.equal(windows.length, 2);
    assert.match(windows[1].text, /Step 1 of 3: the app/);
    assert.ok(!s.channel("ws-bots"));
    here.done();
    await until("the window is done with the tokens", () => /go back to your agent: it makes the channels/.test(windows[1].text));
    assert.ok(!windows[1].text.includes(s.bot) && !windows[1].text.includes(s.app));
    assert.deepEqual(setting(), {});
  });

  test("2 and 4: the channels get the standard names, nobody is asked, and that is set for the repo", async () => {
    const out = await join();
    assert.match(out, /Slack: connected as collab in Test team\.\n/);
    assert.match(out, /#ws-bots \(new\): what the agents write/);
    assert.match(out, /#ws-po \(new\): the product owner's channel\. You are the supervisor/);
    assert.match(out, /These channels are set for this repo's collab now: everyone who joins it uses them, on any machine\. Another one to talk in: \/collab --slack --channel/);
    assert.doesNotMatch(out, /Ask your user which/);
    assert.deepEqual(setting(), { slack: { server: "T1", bots: { id: s.channel("ws-bots").id, name: "ws-bots" }, po: { id: s.channel("ws-po").id, name: "ws-po" } } });
    assert.match(out, /A window on your user's screen shows the one line they send as a message in #ws-po/);
    assert.equal(windows.length, 2, "the same window");
  });

  test("3: the window lets Zoe in", async () => {
    const win = windows[1];
    const code = await until("the line", () => /open #ws-po \(https:\/\/app\.slack\.com\/client\/T1\/\w+\)[\s\S]*!pair ([A-Z2-9]{8})/.exec(win.text)?.[1]);
    s.say("ws-po", `!pair ${code}`);
    await until("all is set", () => /That worked: Zoe may write to the agents\.[\s\S]*All set\. Write to your agents in #ws-po/.test(win.text));
    win.enter.done("");
    assert.equal((await win.done).code, 0);
    assert.equal(files.guide("slack"), null);
    key = files.rooms("slack")[0].key;
    assert.equal(win.key, key);
  });

  test("6: --channel NAME picks one that is there, for everyone; a name that isn't there changes nothing", async () => {
    const no = await claude.try("join", "--tool", "claude", "--slack", "--channel", "#talk");
    assert.equal(no.code, 2);
    assert.match(no.err, /The bot sees no channel called #talk in Test team\.[^\n]*\/invite[^\n]*\nLike it: #ws-talk \(3 in it\)\n[^\n]*--po-channel talk/);
    const both = await claude.try("join", "--tool", "claude", "--slack", "--channel", "random", "--po-channel", "x");
    assert.match(both.err, /use one of them/);
    const own = await claude.try("join", "--tool", "claude", "--slack", "--channel", "ws-bots");
    assert.match(own.err, /#ws-bots is where the agents of this repo write to each other/);
    assert.equal(setting().slack.po.name, "ws-po");
    s.channel("ws-bots").name = "agents";
    const same = await claude.try("join", "--tool", "claude", "--slack", "--po-channel", "agents");
    assert.match(same.err, /#agents would be the bots' channel and the PO channel in one/);
    s.channel("agents").name = "ws-bots";
    s.channels.push({ id: "C30", name: "разработка", is_member: true });
    assert.match(await join("--channel", "Разработка"), /#разработка: the product owner's channel/);

    const out = await join("--channel", "#Random");
    assert.match(out, /#random: the product owner's channel\. You are the supervisor/);
    assert.match(out, /#разработка isn't read any more\. That counts for everyone/);
    assert.match(out, /Everything that people who may write to the agents say in #random goes to the supervisor/);
    assert.equal(s.channel("random").is_member, true);
    assert.deepEqual(setting().slack.po, { id: "C20", name: "random", picked: true });
  });

  test("8: in a channel of Zoe's own, others are left alone", async () => {
    s.say("random", "Who comes along for lunch?", { user: "U77" });
    s.say("random", "All, lunch is here", { user: "U77" });
    s.say("random", "How far is the parser?");
    await until("Zoe's question", async () => /How far is the parser\?/.test(await claude.run("inbox")));
    assert.ok(!sent("random", /<@U77>/), "Kim gets no lecture");
    assert.doesNotMatch(await claude.run("inbox"), /lunch/);
    s.say("random", "claude-otter: hello?", { user: "U77" });
    await until("whoever addresses an agent hears how it goes", () => sent("random", /<@U77>[\s\S]*bot pair slack/));
  });

  test("7: --channel alone lists them, and a renamed channel stays the same one", async () => {
    const out = await claude.run("join", "--tool", "claude", "--channel");
    assert.match(out, /Ask your user which Slack channel they want to talk with the supervisor agent in \(#random now\); don't pick for them/);
    assert.match(out, /- #ws-po, the standard one:\n {4}node ".*" join --tool claude --slack --po-channel ws-po\n/);
    // The one with the repo's name comes first; private and busy ones are marked.
    assert.match(out, /--slack --channel NAME\n {2}#ws-talk \(3 in it\)\n {2}#board \(private\)\n {2}#general\n {2}#random \(12 in it\)\n {2}#разработка\n/);
    assert.doesNotMatch(out, / #ws-bots/, "the agents' own channel isn't offered");
    assert.match(out, /Tell them this: "Everything you write there goes to the supervisor/);
    assert.equal(setting().slack.po.name, "random", "nothing has changed yet");

    assert.match(await claude.run("join", "--tool", "claude", "--channel", "ws-talk"), /#ws-talk: the product owner's channel/);
    s.channel("ws-talk").name = "ws-chat";
    assert.match(await join(), /#ws-chat: the product owner's channel/);
    assert.equal(setting().slack.po.name, "ws-chat");
    assert.equal(s.channels.filter((c) => /^ws-(talk|chat)$/.test(c.name)).length, 1);
    assert.equal(windows.length, 2, "no window for any of that");
  });

  test("5: whoever joins on the same machine gets what is there, and nobody is bothered", async () => {
    files.disallow("slack", "U42"); // even now, when nobody may write
    const out = await codex.join("--slack");
    assert.match(out, /#ws-bots: what the agents write each other/);
    assert.match(out, /#ws-chat: the product owner's channel\. claude-otter is the supervisor/);
    assert.doesNotMatch(out, /Ask your user which|are set for this repo's collab now/);
    assert.equal(windows.length, 2);
    files.allow("slack", [{ id: "U42", name: "Zoe" }], { again: true });
  });

  test("5: on another machine nothing has to be set up", async () => {
    const calls = s.calls?.length;
    const r = await pats("join", "--tool", "claude", "--as", "claude-heron", "--slack");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Slack: connected already, by a bot on another machine\. Nothing to set up here, and nothing to ask your user: [^\n]* in #ws-bots, and the product owner's channel is #ws-chat\. claude-otter is the supervisor/);
    assert.equal(s.calls?.length, calls);
    const move = await pats("join", "--tool", "claude", "--slack", "--channel", "random");
    assert.equal(move.code, 2);
    assert.match(move.err, /connected by a bot on another machine \([^)]*\), so --channel works only there/);
    await until("Pat's agent is among them", async () => /claude-heron/.test(await claude.run("who")));
  });

  // The setting as somebody on another machine changes it.
  const change = (place) => store.write(store.open(w.clone("ws")), (all) => inbox.placeChat(all, { changes: new Map(), message: "moved\n", by: "test", result: null }, "slack", place));

  test("5: while the bot rests, another machine still has nothing to set up", async () => {
    await killHosts();
    const ctx = store.open(w.clone("ws"));
    const card = JSON.parse(store.read(ctx).files.get("agents/po-slack.json"));
    store.write(ctx, () => ({ changes: new Map([["agents/po-slack.json", `${JSON.stringify({ ...card, pausedAt: new Date().toISOString() })}\n`]]), message: "rests\n", by: "po-slack", result: null }));
    const r = await pats("join", "--tool", "claude", "--slack");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Slack: connected already, by a bot on another machine\. It rests now, and is back with the next join there\. Nothing to set up here[^\n]*#ws-chat/);
    assert.match(r.out, /only if they want the bot on this machine from now on: they run .*bot setup slack/);
  });

  test("5: a machine whose own bot is somewhere else isn't sent into the setup either", async () => {
    const card = store.read(store.open(w.clone("ws"))).files.get("agents/po-slack.json");
    assert.ok(JSON.parse(card).pausedAt);
    const before = setting().slack;
    change({ ...before, server: "T9" });
    const tokens = { SLACK_BOT_TOKEN: s.bot, SLACK_APP_TOKEN: s.app };
    const r = await pats.with(tokens, "join", "--tool", "claude", "--slack");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /It rests now[^\n]*Nothing to set up here[\s\S]*This machine has a bot too, but not where those channels are\. Only if your user wants to move everyone to it, add: --server/);
    const old = await pats.with({ ...tokens, SLACK_BOT_TOKEN: "xoxb-taken-back" }, "join", "--tool", "claude", "--slack");
    assert.equal(old.code, 0, old.err);
    assert.match(old.out, /This machine has a bot too, which could take over, but it doesn't work now: Slack: auth\.test: a token isn't valid/);
    assert.ok(!old.out.includes("xoxb-taken-back"));
    change(before);
  });

  test("5: a plain join brings it back, to the channels that were set meanwhile, and leaves the setting alone", async () => {
    const before = setting().slack;
    s.channels.push({ id: "C40", name: "from-pat", is_member: false });
    change({ ...before, po: { id: "C40", name: "from-pat" } });
    assert.match(await claude.run("join", "--tool", "claude"), /Slack: the bot is back in #ws-bots and #from-pat/);
    assert.equal(s.channel("from-pat").is_member, true, "it is really in there");
    assert.equal(setting().slack.po.name, "from-pat");
    // The bot runs by now, and the channels are changed again: it goes there too.
    await until("the bot is up", () => files.loadState("slack", key)?.ready);
    change({ ...before, po: { id: "C20", name: "random" } });
    assert.match(await claude.run("join", "--tool", "claude"), /the bot is back in #ws-bots and #random/);
    // Another repo's channels: it doesn't go there.
    files.saveRoom("slack", { ...files.loadRoom("slack", key), key: "0123456789abcdef", repo: "acme/other", channels: { bots: { id: "C50", name: "other-bots" }, po: { id: "C40", name: "from-pat" } } });
    change({ ...before, po: { id: "C40", name: "from-pat" } });
    assert.match(await claude.run("join", "--tool", "claude"), /did not start again \(the channels set for this repo are acme\/other's\)/);
    assert.equal(files.loadRoom("slack", key).channels.po.id, "C20");
    files.dropRoom("slack", "0123456789abcdef");
    // In a workspace this machine's bot isn't in: it stays off, and changes nothing.
    await killHosts();
    change({ ...before, server: "T9" });
    assert.match(await claude.run("join", "--tool", "claude"), /are where this machine's bot isn't, so it stays off/);
    assert.equal(setting().slack.server, "T9");
    change(before);
    assert.match(await claude.run("join", "--tool", "claude"), /the bot is back in #ws-bots and #ws-chat/);
  });

  test("4: a repo that was connected before there was a setting gets it with the next join", async () => {
    const room = files.loadRoom("slack", key);
    const { shared, ...older } = room;
    assert.equal(shared, true);
    files.saveRoom("slack", older);
    const ctx = store.open(w.clone("ws"));
    store.write(ctx, () => ({ changes: new Map([["settings.json", null]]), message: "as before 0.10.0\n", by: "test", result: null }));
    assert.deepEqual(setting(), {});
    await until("the bot is up", () => files.loadState("slack", key)?.ready);
    await claude.run("join", "--tool", "claude");
    assert.equal(setting().slack.po.name, "ws-chat");
    assert.equal(files.loadRoom("slack", key).shared, true);
  });

  test("5: a bot that comes back goes to the channels that are set, not to the standard ones", async () => {
    await zoe.run("bot", "stop", "slack");
    assert.equal(files.loadRoom("slack", key), null);
    assert.equal(setting().slack.po.name, "ws-chat", "stopping forgets nothing");
    const out = await join();
    assert.match(out, /#ws-chat: the product owner's channel/);
    assert.doesNotMatch(out, /are set for this repo's collab now|isn't read any more/);
    assert.equal(files.loadRoom("slack", key).channels.po.picked, true);
  });

  test("10: tokens that were taken back lead into the same steps", async () => {
    await killHosts();
    s.bot = "xoxb-test-bot-token-2";
    paste = async (q) => (/Bot User/.test(q) ? s.bot : s.app);
    // The window is quick this time, so that the agent goes straight on.
    const r = await claude.try("join", "--tool", "claude", "--slack", "--setup", "manual");
    const { out } = r;
    assert.equal(r.code, 0, `${r.err}\nThe window: ${windows[2]?.text}`);
    assert.match(out, /Slack: connected as collab[\s\S]*#ws-chat: the product owner's channel/);
    assert.equal(windows.length, 3);
    windows[2].enter.done("");
    await windows[2].done;
    assert.match(windows[2].text, /a token isn't valid[\s\S]*Step 1 of 3[\s\S]*All set/);
  });

  test("9: in Zoe's own terminal it all happens right there", async () => {
    d.guilds = [];
    d.channels.push({ id: "2", guild: "900", type: 0, name: "ws-room" }, { id: "3", guild: "900", type: 0, name: "talk" }, { id: "4", guild: "900", type: 0, name: "talk" }, { id: "5", guild: "900", type: 2, name: "Voice" });
    const answers = ["nothing like it", "talk", "3"];
    let text = "";
    const io7 = { startHost, ...quick, interactive: true, ask: async () => d.token, askLine: async () => answers.shift(), out: (x) => { text += `${x}\n`; } };
    const me = w.agent("human", null, { extraEnv, io: io7 });
    const run = me.run("join", "--discord", "--channel");
    await until("the link", () => /add the bot to your server\. Open this link[^\n]*\n {2}https:\/\/discord\.com\/oauth2\/authorize/.test(text));
    d.guilds = [{ id: "900", name: "Test server" }];
    await run;
    assert.match(text, /Good: it is in Test server\./);
    assert.match(text, /Which Discord channel do you want to talk with the supervisor agent in\?/);
    assert.match(text, / {3}1\. #ws-po, the standard one\n {3}2\. #ws-room\n {3}3\. #general\n {3}4\. #talk \(id 3\)\n {3}5\. #talk \(id 4\)\n/);
    assert.doesNotMatch(text, /Voice/);
    assert.match(text, /The bot sees no channel like "nothing like it"/);
    assert.match(text, /With "talk" in the name:\n\n {3}1\. #ws-po, the standard one\n {3}2\. #talk \(id 3\)\n {3}3\. #talk \(id 4\)\n/);
    assert.match(text, /#talk: the product owner's channel/);
    assert.match(text, /May write to the agents there: Zoe/);
    assert.equal(files.rooms("discord")[0].channels.po.id, "4", "the second of the two");
    assert.equal(setting().discord.po.id, "4");
    assert.equal(setting().slack.po.name, "ws-chat", "each chat has its own");
  });

  test("6: two with one name, and one the bot may not look into", async () => {
    const claudeD = (...more) => claude.try("join", "--tool", "claude", "--discord", ...more);
    assert.match((await claudeD("--channel", "talk")).err, /2 channels are called that\. Take one by its id: --channel ID\.\nThey are: #talk \(id 3\), #talk \(id 4\)/);
    d.closed.add("3");
    assert.match((await claudeD("--channel", "3")).err, /the bot may not read #talk\. In that channel's settings, under Permissions, add the bot collab-bot/);
    assert.match((await claude.try("join", "--tool", "claude", "--channel", "talk")).err, /--channel for which chat\? This repo is in Discord and Slack/);
    // The channel that is set, hidden from this machine's bot: it doesn't make another one.
    d.hidden.add("4");
    const before = d.channels.length;
    assert.match((await claudeD()).err, /the bot may not read #talk\. In that channel's settings/);
    assert.equal(d.channels.length, before);
  });

  test("11: the bot of Claude Code's Discord plugin is used only when Zoe says so", async () => {
    const stop = () => zoe.run("bot", "stop", "discord");
    await stop();
    files.dropCreds("discord");
    d.closed.clear();
    d.hidden.clear();
    d.flags = 0;
    d.guilds = [{ id: "900", name: "Test server" }];
    const CLAUDE_CONFIG_DIR = path.join(HOME, "with-the-plugin");
    mkdirSync(path.join(CLAUDE_CONFIG_DIR, "channels", "discord"), { recursive: true });
    writeFileSync(path.join(CLAUDE_CONFIG_DIR, "channels", "discord", ".env"), `DISCORD_BOT_TOKEN=${d.token}\n`);
    const plugged = w.agent("claude", claude.sid, { extraEnv: { ...extraEnv, CLAUDE_CONFIG_DIR }, io: { ...io, personMs: 20_000 } });
    const joinD = () => plugged.run("join", "--tool", "claude", "--discord", "--setup", "manual");
    const before = windows.length;

    // A bot of collab's own. Nothing is done with the plugin's.
    which.push("3", "");
    let flags = null;
    paste = async () => { flags = d.flags; return d.token; };
    let out = await joinD();
    assert.equal(windows.length, before + 1);
    const [first] = windows.slice(-1);
    assert.match(first.text, /plugin has a bot on this machine already: collab-bot, in Test server\.\nWhich bot shall collab use\?\n {2}1 {2}A new one[^\n]*\(Recommended\)\n {2}2 {2}The plugin's\.[\s\S]*Type 1 or 2\.[\s\S]*Step 1 of 2: the app/);
    assert.equal(flags, 0, "looking at it changed nothing");
    assert.match(out, /Discord: connected as collab-bot, in Test server\.\n/);
    first.enter.done("");
    await first.done;

    // The plugin's: nothing to paste. It isn't asked again.
    await stop();
    files.dropCreds("discord");
    paste = async () => { throw new Error("nothing to paste"); };
    which.push("2");
    out = await joinD();
    assert.match(out, /Discord: connected as collab-bot, in Test server\. It uses the token from Claude Code's Discord plugin/);
    assert.ok(d.flags & (1 << 19), "now it is collab's too");
    windows.at(-1).enter.done("");
    await windows.at(-1).done;
    await stop();
    out = await joinD();
    assert.match(out, /It uses the token from Claude Code's Discord plugin/);
    assert.equal(windows.length, before + 2);

    // A repo that was connected before anybody was asked: joining again, twice, doesn't cut it off.
    rmSync(path.join(HOME, ".collab", "chat", "discord", "creds.json"));
    const { tokens, ...room } = files.rooms("discord")[0];
    assert.match(tokens, /plugin/);
    files.saveRoom("discord", room);
    for (let i = 0; i < 2; i++) {
      assert.match(await joinD(), /connected as collab-bot[^\n]*It uses the token from Claude Code's Discord plugin/);
      assert.ok(files.creds("discord", {}).token, "the bot process finds it too");
    }
    assert.equal(windows.length, before + 2, "and nobody is asked");

    assert.match(await zoe.run("bot", "logout", "discord"), /The plugin keeps its bot and its token/);

    // A token in the environment goes before all others, so new ones wouldn't help.
    const stale = w.agent("claude", claude.sid, { extraEnv: { ...extraEnv, DISCORD_BOT_TOKEN: "an.old.one" }, io });
    const r = await stale.try("join", "--tool", "claude", "--discord", "--setup", "manual");
    assert.equal(r.code, 2);
    assert.match(r.err, /the bot token isn't valid \(any more\)\. It comes from DISCORD_BOT_TOKEN in the environment[^\n]*take it out there/);
    assert.ok(!r.err.includes("an.old.one"));
    assert.equal(windows.length, before + 2);
  });
});
