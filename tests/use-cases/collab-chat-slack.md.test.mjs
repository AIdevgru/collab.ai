// Use case: tests/use-cases/collab-chat-slack.md
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { world } from "../helpers/world.mjs";

const { runHost } = await import("../../bots/lib/host.mjs");
const files = await import("../../bots/lib/files.mjs");
const { MANIFEST, Slack } = await import("../../bots/lib/slack.mjs");
const { Room } = await import("../../bots/lib/room.mjs");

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

describe("Slack", () => {
  let w, fake, s, d, claude, codex, zoe, code;
  const io = { startHost, hostGoneMs: 400 };
  const said = (name, re, as) => s.posts(name).find((p) => re.test(p.text) && (as === undefined || p.as === as));
  const got = (a, re) => until(`${a.name} gets ${re}`, async () => { const t = await a.run("inbox"); return re.test(t) && t; });

  before(async () => {
    w = world();
    fake = await chatServer();
    s = fake.slack;
    d = fake.discord;
    const only = { COLLAB_BOT_API: fake.url };
    claude = w.agent("claude", "11111111-bbbb-4aaa-8aaa-000000000001", { extraEnv: { ...only, DISCORD_BOT_TOKEN: d.token }, io });
    codex = w.agent("codex", "22222222-bbbb-4aaa-8aaa-000000000002", { extraEnv: only, io });
    const answers = [s.bot, s.app];
    zoe = w.agent("human", null, { extraEnv: only, io: { ...io, ask: async () => answers.shift() } });
  });
  after(async () => {
    await killHosts();
    await fake.close();
    w.cleanup();
  });

  test("1: tokens of two apps are refused, and nothing is saved", async () => {
    const mine = s.app;
    s.app = "xapp-1-A0TWO-1234567890-abcdef";
    const other = w.agent("human", null, { extraEnv: { COLLAB_BOT_API: fake.url }, io: { ...io, ask: async (q) => (/App-Level/.test(q) ? s.app : s.bot) } });
    await assert.rejects(other.run("bot", "login", "slack"), (e) => /two different apps: the bot's from A0ONE, this one from A0TWO\.[^\n]*apps\/A0ONE\/general[^\n]*Nothing was saved/.test(e.message) && !e.message.includes(s.app));
    assert.match(await other.run("bot", "status", "slack"), /not set up/);
    s.app = mine;
  });

  test("1: every step is checked before the next, and a wrong paste is asked for again", async () => {
    const asked = [];
    const pastes = [s.app, "", "xoxb-another-app-took-this-back", s.bot, s.bot, "xapp-1-A0ONE-without-the-scope", s.app];
    const slow = w.agent("human", null, { extraEnv: { COLLAB_BOT_API: fake.url }, io: { ...io, ask: async (q) => { asked.push(/Bot User/.test(q) ? "bot" : "app"); return pastes.shift(); } } });
    const out = await slow.run("bot", "login", "slack");
    assert.deepEqual(asked, ["bot", "bot", "bot", "bot", "app", "app", "app"]);
    const order = [
      /Step 1 of 3: the app\./, /Made one already\? Don't make another\./, /Step 2 of 3: the bot's token\./, /That is an App-Level Token \(xapp-\.\.\.\), which comes in step 3\./, /Nothing was pasted\./,
      /Slack doesn't take that token \(invalid_auth\)\. Copy the Bot User OAuth Token again\./, /Good: that is the bot collab in Test team\./, /Step 3 of 3/, /Open https:\/\/api\.slack\.com\/apps\/A0ONE\/general/,
      /That is the bot's token \(xoxb-\.\.\.\) again\./, /lacks the scope connections:write/, /signed in as collab in Test team/,
    ].map((re) => out.search(re));
    assert.ok(order.every((at, i) => at >= 0 && (!i || at > order[i - 1])), `${order}: ${out}`);
    assert.doesNotMatch(out, /xoxb-another|without-the-scope/, "what was pasted isn't shown");
    await slow.run("bot", "logout", "slack");
  });

  test("1: a prepared link, two tokens, and a code for the owner", async () => {
    const no = await zoe.try("bot", "pair", "slack");
    assert.match(no.err, /Slack is not set up on this machine yet\. First: node ".*" bot login slack/);
    const out = await zoe.run("bot", "login", "slack");
    // First the repo, then the code, and the code is for Slack.
    assert.match(out, /1\. Connect a repo: write \/collab --slack to your agent, or run this in a clone of the repo: node ".*" join --slack\n[\s\S]*2\. Let yourself in[^\n]*in Slack, open the new channel that ends in -po and send this there as a message[\s\S]*!pair [A-Z2-9]{8}\n[\s\S]*not a command: typed into a terminal, it does nothing/);
    const link = new URL(/https:\/\/api\.slack\.com\/apps\?\S+/.exec(out)[0]);
    assert.deepEqual(JSON.parse(link.searchParams.get("manifest_json")), MANIFEST);
    assert.equal(MANIFEST.settings.socket_mode_enabled, true);
    assert.ok(MANIFEST.display_information.description.length <= 140);
    assert.match(out, /signed in as collab in Test team/);
    code = /!pair ([A-Z2-9]{8})/.exec(out)[1];
    assert.ok(!out.includes(s.bot) && !out.includes(s.app));
  });

  test("2: /collab --slack makes the channels, or takes the one that is there", async () => {
    s.channels.push({ id: "C9", name: "ws-bots", is_member: false });
    await codex.join("--as", "codex-birch");
    const out = await claude.join("--as", "claude-otter", "--slack");
    assert.match(out, /Slack: connected as collab in Test team\.\n/);
    assert.doesNotMatch(out, /beta/);
    // The login's code is still good: nobody is sent for a new one.
    assert.match(out, /Your user got a line that starts with !pair in their terminal, and sends it as a message in #ws-po, in Slack itself\. If they don't have it any more/);
    assert.match(out, /#ws-bots: what the agents write/);
    assert.match(out, /#ws-po \(new\): the product owner's channel\. You are the supervisor/);
    assert.match(out, /Everyone in the workspace can read these channels\. Slack shows them in the sidebar only to their members: the bot adds whoever may write/);
    assert.match(out, /Nobody may write to the agents there yet/);
    assert.equal(s.channel("ws-bots").is_member, true, "it joined the channel that was there");
    s.say("ws-po", `!pair ${code}`);
    await until("Zoe is let in", () => said("ws-po", /You can write to the agents now/));
  });

  const inIt = (name, id) => (s.people[s.channel(name)?.id] ?? []).includes(id);
  const invited = (name) => files.loadState("slack", files.rooms("slack")[0].key)?.invited?.[s.channel(name).id] ?? {};
  const connect = (...more) => claude.run("join", "--tool", "claude", "--slack", ...more);

  test("2: whoever is let in is added to both channels, once", async () => {
    await until("Zoe is in both", () => inIt("ws-po", "U42") && inIt("ws-bots", "U42"));
    await until("that is kept", () => "U42" in invited("ws-po") && "U42" in invited("ws-bots"));

    // Zoe leaves one, Kim may write but is a guest, and an agent connects again.
    s.people[s.channel("ws-bots").id] = [];
    files.allow("slack", [{ id: "U77", name: "Kim" }]);
    const out = await connect();
    assert.match(out, /May write to the agents there: Zoe, Kim\./);
    assert.match(out, /Slack doesn't let the bot add these people to the channels[^\n]*: Kim \(#ws-(po|bots): user_is_restricted, #ws-(po|bots): user_is_restricted\)\./);
    assert.equal(inIt("ws-bots", "U42"), false, "Zoe left, and stays out");

    // Kim is no guest any more: the next connection asks Slack again, and has nothing to report.
    s.users.U77.is_restricted = false;
    assert.doesNotMatch(await connect(), /doesn't let the bot add/);
    assert.ok(inIt("ws-po", "U77") && inIt("ws-bots", "U77"));

    // Taken off the list and let in again.
    files.disallow("slack", "U77");
    files.disallow("slack", "U42");
    await until("nobody is on the list", () => !Object.keys(invited("ws-bots")).length);
    files.allow("slack", [{ id: "U42", name: "Zoe" }], { again: true });
    await until("Zoe is back in", () => inIt("ws-bots", "U42"));
  });

  test("2: a repo that moves to other channels takes Zoe along, and what it knew about the old ones stays behind", async () => {
    const old = files.loadState("slack", files.rooms("slack")[0].key);
    assert.ok(old.roster);
    await connect("--po-channel", "ws-owner");
    // The bot was running: its last save about the old channels may come after they were given up.
    await until("Zoe is in the new one", () => inIt("ws-owner", "U42"));
    await until("the agents are listed there", () => said("ws-owner", /claude-otter/));
    const [cfg] = files.rooms("slack");
    const late = new Room({ config: cfg, state: old, chat: {}, save: () => {} });
    assert.deepEqual([late.state.invited, late.state.roster], [{}, undefined], "a late save of the old room counts for nothing");
    await connect("--po-channel", "ws-po");
    await until("and back", () => files.rooms("slack")[0].channels.po.name === "ws-po" && "U42" in invited("ws-po"));
  });

  test("2: nobody is added to a private channel, and Slack's trouble isn't a refusal", async () => {
    const chat = new Slack({ bot: s.bot, app: s.app }, { env: { COLLAB_BOT_API: fake.url } });
    const { id } = s.channel("ws-po");
    s.channels.push({ id: "C8", name: "secret", is_member: true, is_private: true });
    s.invites = 0;
    assert.equal(await chat.invite("C8", "U42"), null);
    assert.equal(s.invites, 0);
    s.inviteSays = "user_is_restricted";
    assert.equal(await chat.invite(id, "U42"), "user_is_restricted");
    s.invites = 0;
    for (const [says, fatal] of [["internal_error", false], ["token_revoked", true], [503, false]]) {
      s.inviteSays = says;
      await assert.rejects(chat.invite(id, "U42"), (e) => e.name === "ChatError" && e.fatal === fatal);
    }
    assert.equal(s.invites, 3, "one try each");
    s.inviteSays = null;
  });

  test("2: when Slack has trouble the bot tries again a minute later", async () => {
    let now = Date.parse("2026-12-30T12:00:00Z");
    const calls = [];
    let bad = Object.assign(new Error("internal_error"), { status: 200 });
    const chat = { invite: async (channel, user) => { calls.push(`${channel} ${user}`); if (bad) throw bad; return null; } };
    const [config] = files.rooms("slack");
    const [po, bots] = [config.channels.po.id, config.channels.bots.id];
    // A room from before there was such a list.
    const { invited: _, places, ...before } = files.loadState("slack", config.key);
    assert.equal(places, `${po} ${bots}`);
    const room = new Room({ config, state: before, chat, save: () => {}, now: () => now });
    assert.deepEqual(room.state.roster, before.roster, "it keeps what the older version knew");
    await room.bringIn();
    await room.bringIn();
    assert.equal(calls.length, 2, "each channel by itself, and not again at once");
    bad = Object.assign(new Error("too many requests"), { status: 429, retryMs: 90_000 });
    now += 61_000;
    await room.bringIn();
    assert.equal(calls.length, 3, "the rest would meet the same");
    now += 61_000;
    await room.bringIn();
    assert.equal(calls.length, 3, "Slack said how long");
    bad = null;
    now += 30_000;
    await room.bringIn();
    await room.bringIn();
    assert.deepEqual(calls.slice(3), [`${po} U42`, `${bots} U42`]);
    assert.deepEqual(room.state.invited, { [po]: { U42: null }, [bots]: { U42: null } });
  });

  test("3 and 5: names, threads, and Markdown that reads right", async () => {
    await claude.run("send", "codex-birch", "--subject", "Parser", "--body", "**Now** see [the spec](https://example.com/s?a=1&b=2)\n- one\n<!channel> `a<b`");
    const ask = await until("the ask", () => said("ws-bots", /asks \*codex-birch\*/, "claude-otter"));
    assert.match(ask.text, /\*Now\* see <https:\/\/example\.com\/s\?a=1&amp;b=2\|the spec>\n• one\n&lt;!channel&gt; `a&lt;b`/);
    const n = /#(\d+)/.exec(ask.text)[1];
    await codex.run("inbox");
    await codex.run("reply", n, "--body", "On it.");
    const answer = await until("the answer", () => said("ws-bots", /answers \*claude-otter\*/, "codex-birch"));
    assert.equal(answer.thread, ask.id, "in the thread of the ask");
    assert.ok(s.acked.length > 0 && s.acked.every(Boolean), "every event was answered");
  });

  test("4: the supervisor answers under its name, in the thread the question was in", async () => {
    const boss = files.loadState("slack", files.rooms("slack")[0].key).supervisor;
    const who = boss === "claude-otter" ? claude : codex;
    const q = s.say("ws-po", "How far is <https://example.com|example.com>? <@UBOT> R&amp;D asks");
    await until("the mark", () => s.reactions.some((r) => r.ts === q.id && r.name === "incoming_envelope"));
    const inbox = await got(who, /How far is example\.com\?|How far is https:\/\/example\.com\?/);
    assert.match(inbox, /R&D asks/);
    assert.match(inbox, /written by Zoe in #ws-po/);
    await until("the other mark", () => s.reactions.some((r) => r.ts === q.id && r.name === "eyes"));
    await who.run("reply", /#(\d+) po-slack asks/.exec(inbox)[1], "--body", "Half way.");
    const a = await until("the answer", () => said("ws-po", /Half way/, boss));
    assert.match(a.text, /^<@U42> /);
    assert.equal(a.thread, null);
    s.say("ws-po", "And the rest?", { thread: a.id });
    const more = await got(who, /And the rest\?/);
    assert.match(more, /About your #\d+/);
    await who.run("reply", /#(\d+) po-slack asks you: And the rest/.exec(more)[1], "--body", "Tomorrow.");
    assert.equal((await until("the answer in the thread", () => said("ws-po", /Tomorrow/, boss))).thread, a.id);
  });

  test("5: @Name in an agent's message is a mention, also of somebody who never wrote there", async () => {
    const boss = files.loadState("slack", files.rooms("slack")[0].key).supervisor;
    const who = boss === "claude-otter" ? claude : codex;
    s.users.U88 = { id: "U88", name: "pat", profile: { display_name: "Pat Doe" } };
    s.people[s.channel("ws-po").id].push("U88");
    s.say("ws-po", "Who decides on the colours?");
    const inbox = await got(who, /Who decides on the colours\?/);
    assert.match(inbox, /When you address somebody, write @ and their name \(@Zoe\): only that notifies them/);
    await who.run("reply", /#(\d+) po-slack asks you: Who decides/.exec(inbox)[1], "--body", "@Zoe: you and @Pat Doe. @channel @nobody");
    assert.match((await until("the answer", () => said("ws-po", /you and/, boss))).text, /^<@U42>: you and <@U88>\. @channel @nobody$/);
    await who.run("send", "po-slack", "--fyi", "--subject", "Colours", "--body", "@pat, they are in.");
    await until("a note mentions too", () => said("ws-po", /<@U88>, they are in\./, boss));
    s.users.U89 = { id: "U89", name: "max", profile: { display_name: "Max" } };
    s.people[s.channel("ws-po").id].push("U89");
    await who.run("send", "po-slack", "--fyi", "--subject", "Build", "--body", "@Zoe The build is green. @Pat Jones isn't here.");
    await until("a one-word name before a capital", () => said("ws-po", /<@U42> The build is green\. @Pat Jones isn't/, boss));
    // What the agents write each other rings nobody.
    await claude.run("send", "codex-birch", "--fyi", "--subject", "Colours", "--body", "@Zoe wants them blue.");
    assert.match((await until("the note between agents", () => said("ws-bots", /wants them blue/))).text, /@Zoe wants/);
  });

  test("6: with Discord beside it there is one supervisor, and each question is answered where it was asked", async () => {
    const out = await claude.run("join", "--tool", "claude", "--discord", "--supervisor");
    assert.match(out, /DISCORD_BOT_TOKEN in the environment/);
    assert.match(out, /You are the supervisor/);
    await until("Slack knows", () => /\*claude-otter\* [^\n]*is the supervisor\./.test(s.posts("ws-po")[0].text) || said("ws-po", /\*claude-otter\* is the supervisor now/));
    s.say("ws-po", "!supervisor codex-birch");
    await until("Discord knows too", () => d.posts("ws-po").some((p) => /\*\*codex-birch\*\* is the supervisor now/.test(p.text)));
    s.say("ws-po", "Which platform is this?");
    const inbox = await got(codex, /Which platform/);
    await codex.run("reply", /#(\d+) po-slack asks you: Which/.exec(inbox)[1], "--body", "Slack, I think.");
    await until("the answer in Slack", () => said("ws-po", /Slack, I think/, "codex-birch"));
    assert.ok(!d.posts("ws-po").some((p) => /Slack, I think/.test(p.text)));
    assert.match(await zoe.run("bot"), /Discord: not set up|Discord: set up/);
  });

  test("7: what the socket loses is found in the history", async () => {
    const before = said("ws-po", /Slack, I think/);
    const q = s.say("ws-po", "Lost on the way", { live: false });
    s.say("ws-po", "Lost in a thread", { live: false, thread: before.id });
    for (const ws of s.sockets) ws.send({ type: "disconnect", reason: "refresh_requested" });
    let inbox = "";
    await until("both", async () => { inbox += await codex.run("inbox"); return /Lost on the way/.test(inbox) && /Lost in a thread/.test(inbox); });
    assert.equal(inbox.match(/asks you: Lost on the way/g).length, 1);
    assert.equal(inbox.match(/asks you: Lost in a thread/g).length, 1);
    s.event(s.messages.find((m) => m.ts === q.id)); // and now it comes after all
    await new Promise((r) => setTimeout(r, 400));
    assert.doesNotMatch(await codex.run("inbox"), /asks you: Lost/);
    await codex.run("reply", /#(\d+) po-slack asks you: Lost/.exec(inbox)[1], "--body", "Found.");
    await until("the answer", () => said("ws-po", /Found\./));
  });

  test("8: a token that was taken back stops the bot, and status says what to do", async () => {
    s.app = "xapp-another";
    for (const ws of s.sockets) ws.close();
    await until("it gave up", () => files.hostAlive("slack") === null);
    assert.match(await zoe.run("bot", "status", "slack"), /last trouble: Slack: apps\.connections\.open: a token isn't valid[^\n]*collab bot login slack/);
    const r = await claude.try("join", "--tool", "claude", "--slack");
    assert.equal(r.code, 2);
    assert.match(r.err, /a token isn't valid[\s\S]*Your user does that once, in a terminal of their own[\s\S]*bot setup slack/);
  });
});
