// Use case: tests/use-cases/collab-chat-teams.md
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { world } from "../helpers/world.mjs";

const { runHost } = await import("../../bots/lib/host.mjs");
const files = await import("../../bots/lib/files.mjs");

const hosts = [];
function startHost(p, { env }) {
  const stop = new AbortController();
  hosts.push({ stop, done: runHost(p, { env, signal: stop.signal, tickMs: 50, beatMs: 100 }) });
  return true;
}

describe("Teams", () => {
  let w, fake, t, claude, codex, zoe, code;
  const ran = [];
  const io = { startHost, hostGoneMs: 400 };
  const said = (name, re) => t.posts(name).find((p) => re.test(p.text));
  const got = (a, re) => until(`${a.name} gets ${re}`, async () => { const x = await a.run("inbox"); return re.test(x) && x; });

  before(async () => {
    w = world();
    fake = await chatServer();
    t = fake.teams;
    const only = { COLLAB_BOT_API: fake.url };
    claude = w.agent("claude", "11111111-cccc-4aaa-8aaa-000000000001", { extraEnv: only, io });
    codex = w.agent("codex", "22222222-cccc-4aaa-8aaa-000000000002", { extraEnv: only, io });
    // Microsoft's command line: what it prints for app create --json.
    const run = (cmd) => {
      ran.push(cmd);
      if (!/app create/.test(cmd)) return "";
      return JSON.stringify({ appName: "collab", teamsAppId: "aaaaaaaa-0000-0000-0000-000000000001", botId: t.appId, socketMode: true, installLink: "https://teams.microsoft.com/l/app/x?installAppPackage=true", credentials: { CLIENT_ID: t.appId, CLIENT_SECRET: t.secret, TENANT_ID: t.tenant } }, null, 2);
    };
    zoe = w.agent("human", null, { extraEnv: only, io: { ...io, run } });
  });
  after(async () => {
    for (const h of hosts) h.stop.abort();
    await Promise.all(hosts.map((h) => h.done));
    await fake.close();
    w.cleanup();
  });

  test("1: Microsoft's command line makes the app; login waits until it is in a team", async () => {
    t.tooNew = 4; // Microsoft lets a new app connect only after a while
    const going = zoe.run("bot", "login", "teams");
    await until("it listens in all three regions", () => t.sockets.size === 3);
    t.install();
    const out = await going;
    assert.equal(ran.length, 3);
    assert.match(ran[0], /teams\.cli@\^3\.1\.0 .*login$/);
    assert.match(ran[1], /app create .*--teams-managed --messaging-mode socket --json/);
    assert.match(ran[2], /app rsc set aaaaaaaa-0000-0000-0000-000000000001 --permissions ChannelMessage\.Read\.Group,ChannelSettings\.Read\.Group,Channel\.Create\.Group/);
    assert.match(out, /Added to Test team/);
    assert.match(out, /The Teams bot is in beta/);
    assert.ok(!out.includes(t.secret), "the secret isn't printed");
    code = /!pair ([A-Z2-9]{8})/.exec(out)[1];
    t.sockets.clear();
  });

  test("2: /collab --teams makes the channels in that team", async () => {
    const out = await claude.join("--as", "claude-otter", "--teams");
    assert.match(out, /Teams: connected as the collab app, in Test team\./);
    assert.match(out, /The Teams bot is in beta/);
    assert.match(out, /#ws-po \(new\)[^\n]*You are the supervisor/);
    assert.match(out, /https:\/\/teams\.microsoft\.com\/l\/channel\//);
    assert.ok(t.channel("ws-bots") && t.channel("ws-po"));
    await until("three regions", () => t.sockets.size === 3);
    t.say("ws-po", `<at>collab</at> !pair ${code}`);
    await until("Zoe is let in", () => said("ws-po", /You can write to the agents now/));
  });

  test("3 and 4: a post is an ask, its answer a reply under it, whichever region brings it", async () => {
    const q = t.say("ws-po", "How is it going?&nbsp;", { region: "apac" });
    // The same one again, from another region.
    t.activity({ type: "message", id: q.id, text: "How is it going?", from: { id: "29:zoe", aadObjectId: "zoe-entra", name: "Zoe" }, timestamp: new Date().toISOString(), conversation: { id: `${t.channel("ws-po").id};messageid=${q.id}` }, channelData: { channel: { id: t.channel("ws-po").id } } }, "amer");
    const inbox = await got(claude, /How is it going\?/);
    assert.equal(inbox.match(/po-teams asks you/g).length, 1);
    assert.match(inbox, /written by Zoe in #ws-po/);
    // Each region has a socket of its own, so the last one's reply may come a moment later.
    await until("a reply to each activity", () => t.replies.length >= 3);
    assert.ok(t.replies.every((r) => r.status === 200 && r.protocolVersion === 1 && /^env/.test(r.envelopeId)));
    await claude.run("reply", /#(\d+) po-teams asks/.exec(inbox)[1], "--body", "Well.\nTwo parts <b>left</b>.");
    const a = await until("the answer", () => said("ws-po", /Well\./));
    assert.equal(a.thread, q.id, "under the question");
    assert.match(a.text, /^\*\*claude-otter\*\*\n\n<at>Zoe<\/at> Well\.\n\nTwo parts &lt;b>left/);
    assert.equal(a.entities[0].mentioned.id, "zoe-entra", "the same person by the socket and by the history");
    t.say("ws-po", "Which two?", { thread: q.id });
    const more = await got(claude, /Which two\?/);
    assert.match(more, /About your #\d+/);
    await claude.run("reply", /#(\d+) po-teams asks you: Which two/.exec(more)[1], "--body", "Parser and docs.");
    assert.equal((await until("that answer", () => said("ws-po", /Parser and docs/))).thread, q.id);
  });

  test("5: an exchange between agents is one post with its replies", async () => {
    await codex.join("--as", "codex-birch");
    await claude.run("send", "codex-birch", "--subject", "Docs", "--body", "Write the docs, please.");
    const ask = await until("the ask", () => said("ws-bots", /\*\*claude-otter\*\*[\s\S]*asks \*\*codex-birch\*\*/));
    await codex.run("inbox");
    await codex.run("reply", /#(\d+)/.exec(ask.text)[1], "--body", "Written.");
    assert.equal((await until("the answer", () => said("ws-bots", /Written\./))).thread, ask.id);
  });

  test("2b: where the app may not make channels, the ones made by hand are used", async () => {
    t.noGraph = true;
    const no = await claude.try("join", "--tool", "claude", "--teams", "--po-channel", "acme-po");
    assert.equal(no.code, 5);
    assert.match(no.err, /Make the channels ws-bots and acme-po there yourself/);
    t.channels.push({ id: "19:acme-po@thread.tacv2", displayName: "acme-po" });
    const out = await claude.run("join", "--tool", "claude", "--teams", "--po-channel", "acme-po");
    assert.match(out, /#acme-po: the product owner's channel/);
    t.say("acme-po", "Here now?");
    await got(claude, /Here now\?/);
  });

  test("6: a socket is replaced before its token runs out", async () => {
    const before = t.connects.length;
    t.expiresIn = 61; // a minute and a second: due after one second
    t.sockets.get("emea").close();
    await until("replacements that name the socket before them", () => t.connects.slice(before).filter((c) => c.region === "emea" && /^conn-emea-/.test(c.replaces ?? "")).length >= 1);
    t.say("acme-po", "Still there?");
    await got(claude, /Still there\?/);
    assert.ok(files.hostAlive("teams"));
  });

  test("7: what is written while the bot is off is read when it is back, once", async () => {
    for (const h of hosts) h.stop.abort();
    await Promise.all(hosts.splice(0).map((h) => h.done));
    t.sockets.clear();
    t.noGraph = false;
    t.expiresIn = 3600;
    const first = t.say("acme-po", "Written while you were away", { live: false });
    t.say("acme-po", "And a reply to that", { live: false, thread: first.id });
    assert.match(await claude.run("join", "--tool", "claude"), /Teams: the bot is back in #ws-bots and #acme-po/);
    let inbox = "";
    await until("both", async () => { inbox += await claude.run("inbox"); return /asks you: Written while/.test(inbox) && /asks you: And a reply/.test(inbox); });
    assert.equal(inbox.match(/asks you: Written while you were away/g).length, 1);
    await until("the sockets", () => t.sockets.size === 3);
    t.activity({ type: "message", id: first.id, text: "Written while you were away", from: { id: "29:zoe", aadObjectId: "zoe-entra", name: "Zoe" }, conversation: { id: `${t.channel("acme-po").id};messageid=${first.id}` }, channelData: { channel: { id: t.channel("acme-po").id } } });
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(await claude.run("inbox"), /asks you: Written/);
  });

  test("8: login --wait hears of a new team from the bot that runs", async () => {
    const going = zoe.run("bot", "login", "teams", "--wait");
    await new Promise((r) => setTimeout(r, 300));
    t.install(true);
    await until("the team is forgotten", () => files.places("teams").length === 0);
    await new Promise((r) => setTimeout(r, 700));
    t.install();
    assert.match(await going, /Added to Test team/);
  });
});
