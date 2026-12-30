// Use case: tests/use-cases/collab-chat-bots.md
//
// The real command line, bot process code, adapters, sockets and git, against stand-ins for the
// three platforms on this machine (helpers/chat-server.mjs).

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { chatServer, until } from "../helpers/chat-server.mjs";
import { HOME, world } from "../helpers/world.mjs";

const { runHost } = await import("../../bots/lib/host.mjs");
const files = await import("../../bots/lib/files.mjs");

const hosts = [];
// The bot process, but in this one: quick, and stopped by the test.
function startHost(p, { env }) {
  const stop = new AbortController();
  hosts.push({ p, stop, done: runHost(p, { env, signal: stop.signal, tickMs: 50, beatMs: 100 }) });
  return true;
}
async function killHosts() {
  for (const h of hosts) h.stop.abort();
  await Promise.all(hosts.splice(0).map((h) => h.done));
}
const io = { startHost, hostGoneMs: 400 };
const chatDir = (p) => path.join(HOME, ".collab", "chat", p);

describe("Discord", () => {
  let w, fake, d, claude, codex, zoe;
  const po = () => d.posts("ws-po");
  const bots = () => d.posts("ws-bots");
  const said = (list, re, as) => list().find((p) => re.test(p.text) && (as === undefined || p.as === as));

  before(async () => {
    w = world();
    fake = await chatServer();
    d = fake.discord;
    const { DISCORD_BOT_TOKEN, ...rest } = fake.env;
    const only = { COLLAB_BOT_API: rest.COLLAB_BOT_API };
    claude = w.agent("claude", "11111111-aaaa-4aaa-8aaa-000000000001", { extraEnv: only, io });
    codex = w.agent("codex", "22222222-aaaa-4aaa-8aaa-000000000002", { extraEnv: only, io });
    zoe = w.agent("human", null, { extraEnv: only, io: { ...io, ask: async () => d.token } });
  });
  after(async () => {
    await killHosts();
    await fake.close();
    w.cleanup();
  });

  test("2: not set up yet: the agent joins, and is told the one line its user runs", async () => {
    const r = await claude.try("join", "--tool", "claude", "--as", "claude-otter", "--discord");
    claude.name = "claude-otter";
    assert.notEqual(r.code, 0);
    assert.match(r.out, /^You are claude-otter/);
    assert.match(r.err, /Discord is not set up on this machine yet[\s\S]*bot setup discord/);
    assert.match(r.err, /Never ask for a token/);
    assert.match(await claude.run("who"), /claude-otter/);
  });

  test("1: a person sets it up, once; an agent can't", async () => {
    const no = await claude.try("bot", "login", "discord");
    assert.equal(no.code, 2);
    assert.match(no.err, /only a person/);
    const out = await zoe.run("bot", "login", "discord");
    assert.match(out, /discord\.com\/developers\/applications/);
    assert.match(out, /signed in as collab-bot/);
    assert.doesNotMatch(out, /beta/);
    assert.match(out, /May write to the agents: Zoe/);
    assert.ok(!out.includes(d.token), "the token isn't printed");
    assert.equal(d.flags & (1 << 19), 1 << 19, "the bot turned on reading messages itself");
    if (process.platform !== "win32") assert.equal(statSync(path.join(chatDir("discord"), "creds.json")).mode & 0o077, 0);
  });

  test("1b: something that isn't a token is refused, and changes nothing", async () => {
    const before = readFileSync(path.join(chatDir("discord"), "creds.json"), "utf8");
    const wrong = w.agent("human", null, { extraEnv: { COLLAB_BOT_API: fake.url }, io: { ...io, ask: async () => "my password" } });
    const r = await wrong.try("bot", "login", "discord");
    assert.equal(r.code, 2);
    assert.match(r.err, /isn't a Discord bot token/);
    assert.ok(!r.err.includes("my password"));
    assert.equal(readFileSync(path.join(chatDir("discord"), "creds.json"), "utf8"), before);
  });

  test("3: /collab --discord makes the channels, starts the bot and names the supervisor", async () => {
    await codex.join("--as", "codex-birch");
    const out = await claude.run("join", "--tool", "claude", "--discord");
    assert.match(out, /Discord: connected as collab-bot, in Test server\./);
    assert.doesNotMatch(out, /beta/);
    assert.match(out, /#ws-bots \(new\): what the agents write each other/);
    assert.match(out, /#ws-po \(new\): the product owner's channel\. You are the supervisor/);
    assert.match(out, /https:\/\/discord\.com\/channels\/900\/\d+/);
    for (const n of ["ws-bots", "ws-po"]) {
      const over = d.channel(n).permission_overwrites;
      assert.deepEqual(over.find((o) => o.id === "900"), { id: "900", type: 0, deny: "1024" }, "private: everyone is kept out");
      assert.ok(over.some((o) => o.id === "42" && o.allow), "its owner may see it");
    }
    assert.match(await codex.run("who"), /claude-otter: Claude Code[^\n]*supervisor \(answers the product owner\)/);
    assert.match(await codex.run("who"), /po-discord: chat bot, #ws-po on Discord/);
  });

  test("4: what the agents write each other is shown under their names, and rings nobody", async () => {
    await claude.run("send", "codex-birch", "--subject", "Tests for slugify", "--body", "Write tests for slugify. @everyone look");
    const ask = await until("the ask in #ws-bots", () => said(bots, /asks \*\*codex-birch\*\* \(#\d+\)/, "claude-otter"));
    assert.match(ask.text, /\*\*Tests for slugify\*\*\nWrite tests for slugify/);
    assert.deepEqual(ask.parse, [], "no mention in it is live");
    assert.deepEqual(ask.users, []);
    const n = /#(\d+)/.exec(ask.text)[1];
    await codex.run("inbox");
    await codex.run("reply", n, "--branch", "feat/x", "--body", "Done, 12 tests.");
    const answer = await until("the answer in #ws-bots", () => said(bots, /answers \*\*claude-otter\*\*/, "codex-birch"));
    assert.match(answer.text, /Done, 12 tests\.\nBranch: `feat\/x`/);
    assert.ok(!po().some((p) => /slugify/.test(p.text)), "none of it in #ws-po");
  });

  test("5: the post at the top of the PO channel says who is there and who answers", async () => {
    const top = await until("the roster", () => said(po, /is the supervisor\. Write here/, null));
    assert.match(top.text, /⭐ \*\*claude-otter\*\* \(Claude Code/);
    assert.match(top.text, /Also here, listening[^\n]*\*\*codex-birch\*\* \(Codex/);
    const fern = w.agent("other", null, { extraEnv: { AI_AGENT: "fern-cli" }, io });
    await fern.join("--as", "fern");
    await until("fern in the roster", () => /\*\*fern\*\*/.test(po()[0].text));
    await until("fern's arrival", () => said(bots, /\*\*fern\*\* joined/));
    await fern.run("--as", "fern", "leave").catch(() => fern.run("leave", "--as", "fern"));
    await until("fern gone from it", () => !/\*\*fern\*\*/.test(po()[0].text));
    assert.equal(po().filter((p) => /Write here, and it answers/.test(p.text)).length, 1, "one post, edited");
  });

  test("6: the product owner asks, the supervisor alone hears it, and its answer rings the asker", async () => {
    const q = d.say("ws-po", "How is the parser going?");
    await until("the mark that it was sent", () => q.reactions.includes("📨"));
    const inbox = await claude.run("inbox");
    assert.match(inbox, /po-discord asks you: How is the parser going\?/);
    assert.match(inbox, /written by Zoe in #ws-po/);
    assert.match(inbox, /You are the supervisor there/);
    assert.match(await codex.run("inbox"), /Nothing new/);
    await until("the mark that it was read", () => q.reactions.includes("👀"));
    const n = /#(\d+) po-discord asks/.exec(inbox)[1];
    await claude.run("reply", n, "--body", "Done but for the error cases.");
    const a = await until("the answer", () => said(po, /Done but for the error cases/));
    assert.equal(a.as, "claude-otter");
    assert.match(a.text, /^<@42> /);
    assert.deepEqual(a.users, ["42"]);
    assert.ok(!bots().some((p) => /error cases/.test(p.text)));
  });

  test("6b: another agent's mail to the bot goes to the bots' channel, never to the PO channel", async () => {
    await codex.run("send", "po-discord", "--fyi", "--body", "I found a flaky test.");
    await until("it in #ws-bots", () => said(bots, /flaky test/, "codex-birch"));
    assert.ok(!po().some((p) => /flaky/.test(p.text)));
    await claude.run("send", "po-discord", "--fyi", "--body", "The release notes are ready.");
    await until("the supervisor's in #ws-po", () => said(po, /release notes are ready/, "claude-otter"));
  });

  test("7: the supervisor asks back, and what is written next is the answer", async () => {
    await claude.run("send", "po-discord", "--subject", "CSV or JSON?", "--body", "Which format should the export have?");
    const q = await until("the question", () => said(po, /CSV or JSON\?/, "claude-otter"));
    assert.match(q.text, /waits for your answer/);
    d.say("ws-po", "CSV, please.");
    const inbox = await until("the answer", async () => { const t = await claude.run("inbox"); return /po-discord answers #\d+/.test(t) && t; });
    assert.match(inbox, /CSV, please\./);
    await claude.run("done", /#(\d+) po-discord answers/.exec(inbox)[1]);
  });

  test("7: Zoe asks something of their own instead of answering, and gets an answer", async () => {
    await claude.run("send", "po-discord", "--subject", "Dark or light?", "--body", "Which one first?");
    await until("the question", () => said(po, /Dark or light\?/, "claude-otter"));
    d.say("ws-po", "And when is the export ready?");
    const inbox = await until("it", async () => { const t = await claude.run("inbox"); return /when is the export ready/.test(t) && t; });
    const [, n] = /#(\d+) po-discord answers/.exec(inbox);
    assert.match(inbox, new RegExp(`done ${n} {3}\\(if it asks for something, answer: [^\\n]* reply ${n} --body-file FILE\\)`));
    assert.match(await claude.run("reply", n, "--body", "The export is ready on Friday."), new RegExp(`Closed: #${n}`));
    const a = await until("the answer", () => said(po, /ready on Friday/, "claude-otter"));
    assert.deepEqual(a.users, ["42"], "it rings Zoe");
    assert.doesNotMatch(await claude.run("inbox"), new RegExp(`#${n}\\b`));
  });

  test("7: claude-otter asks back about a question, hears, and answers: once, and nothing stays open", async () => {
    const mine = async (re) => until(`${re}`, async () => { const t = await claude.run("inbox"); return re.test(t) && t; });
    d.say("ws-po", "Please add an export.");
    const n = /#(\d+) po-discord asks/.exec(await mine(/Please add an export/))[1];
    await claude.run("reply", n, "--ask", "--body", "Which columns?");
    await until("the question back", () => said(po, /Which columns\?/, "claude-otter"));
    d.say("ws-po", "All of them.");
    const heard = /#(\d+) po-discord answers/.exec(await mine(/All of them/))[1];
    const out = await claude.run("reply", heard, "--body", "The export has all columns now.");
    for (const x of [n, heard]) assert.match(out, new RegExp(`Closed: [^\n]*#${x}\\b`));
    const a = await until("the answer", () => said(po, /has all columns now/, "claude-otter"));
    assert.deepEqual(a.users, ["42"]);
    assert.match(await claude.run("inbox"), /Nothing new/);
    assert.doesNotMatch(await claude.run("who"), new RegExp(`#${n}\\b`));
  });

  test("8: !supervisor moves the channel, with a question nobody has picked up", async () => {
    const q = d.say("ws-po", "And the docs?");
    await until("it was sent", () => q.reactions.includes("📨"));
    d.say("ws-po", "!supervisor codex-birch");
    await until("the announcement", () => said(po, /\*\*codex-birch\*\* is the supervisor now: Zoe asked for it/));
    await until("the roster", () => /⭐ \*\*codex-birch\*\*/.test(po()[0].text));
    const inbox = await until("the question at codex-birch", async () => { const t = await codex.run("inbox"); return /And the docs\?/.test(t) && t; });
    assert.match(inbox, /You are the supervisor in the product owner's channel/);
    assert.match(inbox, /Keep the other agents at work too: look at collab who/);
    const c = await claude.run("inbox");
    assert.match(c, /codex-birch is the supervisor now/);
    assert.doesNotMatch(c, /And the docs\?/);
    await codex.run("reply", /#(\d+) po-discord asks you: And the docs/.exec(inbox)[1], "--body", "The docs are done.");
    await until("codex-birch answers in #ws-po", () => said(po, /The docs are done/, "codex-birch"));
  });

  test("8b: a supervisor that leaves is replaced, and its open question goes to the next one", async () => {
    d.say("ws-po", "When is the release?");
    const n = await until("codex-birch has it", async () => /#(\d+) po-discord asks you: When is the release/.exec(await codex.run("inbox"))?.[1]);
    assert.ok(n);
    await codex.run("leave");
    await until("the handover", () => said(po, /\*\*codex-birch\*\* left before it answered/));
    await until("claude-otter has the question", async () => /When is the release\?/.test(await claude.run("inbox")));
    assert.ok(said(po, /\*\*claude-otter\*\* is the supervisor now: codex-birch left/));
    const m = /#(\d+) ask from po-discord/.exec(await claude.run("inbox"))[1];
    await claude.run("reply", m, "--body", "On Friday.");
    await until("the answer", () => said(po, /On Friday/, "claude-otter"));
    await codex.join("--as", "codex-birch");
  });

  test("9: a line that starts with an agent's name asks that agent; other talk goes to nobody", async () => {
    await until("codex-birch is back", () => /\*\*codex-birch\*\*/.test(po()[0].text));
    d.say("ws-bots", "nice work everybody");
    await until("the hint", () => said(bots, /start with its name/));
    const q = d.say("ws-bots", "codex-birch: what is left?");
    await until("it was sent", () => q.reactions.includes("📨"));
    const inbox = await codex.run("inbox");
    assert.match(inbox, /what is left\?/);
    assert.doesNotMatch(inbox, /You are the supervisor there/);
    assert.doesNotMatch(await claude.run("inbox"), /nice work|what is left/);
    await codex.run("reply", /#(\d+) po-discord asks/.exec(inbox)[1], "--body", "Two edge cases.");
    await until("the answer there", () => said(bots, /Two edge cases/, "codex-birch"));
    assert.ok(!po().some((p) => /Two edge cases/.test(p.text)));
  });

  test("the chat's own commands: !who, !status, !help", async () => {
    d.say("ws-po", "!who");
    await until("who", () => said(po, /⭐ \*\*claude-otter\*\*: Claude Code/));
    d.say("ws-po", "!status");
    await until("status", () => said(po, /asks finished/));
    d.say("ws-po", "!help");
    await until("help", () => said(po, /!supervisor NAME/));
    d.say("ws-po", "!supervisor nobody");
    await until("no such agent", () => said(po, /No agent is called nobody\. Here: claude-otter, codex-birch/));
  });

  test("status says what is connected", async () => {
    const out = await zoe.run("bot");
    assert.match(out, /Discord: set up \(collab bot login\); running, pid \d+/);
    assert.match(out, /#ws-bots and #ws-po in Test server, supervisor claude-otter/);
    assert.match(out, /May write to the agents: Zoe/);
    assert.match(out, /Slack: not set up/);
  });

  test("11: collab bot stop disconnects the repo, and says so", async () => {
    const out = await zoe.run("bot", "stop", "discord");
    assert.match(out, /disconnected from Discord\. The channels #ws-bots and #ws-po are still there/);
    assert.ok(said(po, /The bot is off here: it was disconnected/));
    assert.doesNotMatch(await codex.run("who"), /po-discord/);
    await until("the process ended", () => files.hostAlive("discord") === null);
    assert.ok(!existsSync(path.join(chatDir("discord"), "bot.json")));
    assert.match(await zoe.run("bot", "stop", "discord"), /not connected to Discord/);
  });
});
