// A chat bot's room, against the real inbox in a real repo and a chat that is only a list: what
// happens when something fails halfway, or when people and agents come, go and write at odd moments.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { HOME, world } from "../helpers/world.mjs"; // first: it moves the home folder

const files = await import("../../bots/lib/files.mjs");
const { ChatError } = await import("../../bots/lib/net.mjs");
const { Repo, serve } = await import("../../bots/lib/repo.mjs");
const { RepoError } = await import("../../bots/lib/repo-client.mjs");
const { Room } = await import("../../bots/lib/room.mjs");
assert.ok(HOME);

const ZOE = { id: "42", name: "Zoe" };
const HOUR = 3_600_000;

class Chat {
  posts = [];
  marks = [];
  n = 1000;
  broken = null; // (text, opts) -> an error to throw, or nothing

  async post(channel, { text, ...o }) {
    const e = this.broken?.(text, o);
    if (e) throw e;
    const id = String(++this.n);
    this.posts.push({ id, channel, text, ...o });
    o.onPart?.(id);
    return { id, thread: null };
  }

  async edit(channel, id, text) {
    this.posts.find((p) => p.id === id).text = text;
    return true;
  }

  async react(channel, id, what) {
    const e = this.broken?.(`mark ${what}`, {});
    if (e) throw e;
    this.marks.push(`${id} ${what}`);
  }
}

describe("a room", () => {
  let w, chat, claude, codex, clock, saved, repo, before;

  // The bot's git side, in this thread. before(op, args): runs first, and may return an error to
  // give back after the call was done all the same.
  const connect = (name = "po-discord", bot = "discord") => {
    const r = new Repo({ clone: w.clone("ws"), name, epoch: `epoch-${name}` });
    return {
      call: async (op, args = {}) => {
        const after = await before?.(op, args, name);
        const { result, error } = serve(() => r, { op, args: op === "look" ? { ...args, maxAgeMs: 0 } : args });
        if (error) throw new RepoError(error);
        if (after) throw after;
        return result;
      },
      join: () => r.join({ by: `#app-po on ${bot}`, bot }),
    };
  };
  const open = (state = null, o = {}) => new Room({
    config: { platform: "discord", name: "po-discord", rev: "r1", key: "k", repo: "acme/app", server: { id: "S" }, channels: { po: { id: "P", name: "app-po" }, bots: { id: "B", name: "app-bots" } } },
    state, chat, repo, save: (s) => { saved = JSON.parse(JSON.stringify(s)); }, now: () => clock, ...o,
  });
  const write = (room, text, { which = "P", user = ZOE, replyTo = null } = {}) => {
    const id = String(++chat.n);
    room.take({ id, channel: which, user, text, replyTo, thread: null, files: [], at: new Date(clock).toISOString() });
    return id;
  };
  const steps = async (room, n = 2) => { for (let i = 0; i < n; i++) await room.step(); };
  const seen = (which, re) => chat.posts.filter((p) => p.channel === which && re.test(p.text));
  const count = (text, re) => (text.match(re) ?? []).length;
  const numberOf = (text, re) => new RegExp(`#(\\d+) ${re}`).exec(text)[1];

  beforeEach(async () => {
    w = world();
    chat = new Chat();
    before = null;
    clock = Date.now();
    files.allow("discord", [ZOE], { again: true });
    claude = w.agent("claude", "11111111-eeee-4aaa-8aaa-000000000001");
    codex = w.agent("codex", "22222222-eeee-4aaa-8aaa-000000000002");
    await claude.join("--as", "claude-otter");
    repo = connect();
    repo.join();
  });
  afterEach(() => w.cleanup());

  test("what was written before a question was posted isn't its answer; what comes after is", async () => {
    const room = open();
    await steps(room);
    await claude.run("send", "po-discord", "--subject", "Delete?", "--body", "Shall I delete the old table?");
    write(room, "Yes, go ahead with the colours");
    await steps(room);
    assert.equal(seen("P", /old table/).length, 1);
    let inbox = await claude.run("inbox");
    assert.match(inbox, /po-discord asks you: Yes, go ahead/);
    assert.doesNotMatch(inbox, /answers/);
    write(room, "No, keep it");
    await steps(room);
    inbox = await claude.run("inbox");
    assert.match(inbox, /po-discord answers #\d+[\s\S]*No, keep it/);
    // What an agent asks back about that answer belongs in the same channel.
    await claude.run("reply", numberOf(inbox, "po-discord answers"), "--ask", "--body", "For how long?");
    await steps(room);
    assert.equal(seen("P", /For how long\?/).length, 1);
    assert.equal(seen("B", /For how long\?/).length, 0);
  });

  test("an ask or an answer that landed though nobody heard so isn't sent again, not even after a restart", async () => {
    let room = open();
    await steps(room);
    const lost = () => new RepoError({ message: "the remote end hung up", network: true, known: true });
    before = (op) => (op === "ask" ? lost() : null);
    write(room, "How is the parser?");
    await room.step();
    before = null;
    room = open(saved);
    await steps(room);
    assert.equal(count(await claude.run("inbox"), /asks you: How is the parser/g), 1);
    assert.equal(Object.keys(room.state.asks).length, 1);
    // The same words again, on purpose, are a second ask.
    write(room, "How is the parser?");
    await steps(room);
    assert.equal(Object.keys(room.state.asks).length, 2);
    // An answer.
    await claude.run("send", "po-discord", "--subject", "CSV?", "--body", "CSV or JSON?");
    await steps(room);
    before = (op) => (op === "answer" ? lost() : null);
    write(room, "JSON");
    await room.step();
    before = null;
    room = open(saved);
    await steps(room);
    const inbox = await claude.run("inbox");
    assert.equal(count(inbox, /po-discord answers/g), 1);
    assert.doesNotMatch(inbox, /asks you: JSON/);
    assert.equal(room.state.queue.length, 0);
  });

  test("a chat that fails after the ask was sent doesn't send it again", async () => {
    const room = open();
    await steps(room);
    chat.broken = (text) => (/has it, but|mark/.test(text) ? new ChatError("Discord: post: HTTP 503", { status: 503, network: true }) : null);
    write(room, "Do it once");
    await steps(room, 4);
    assert.equal(count(await claude.run("inbox"), /asks you: Do it once/g), 1);
  });

  test("a git remote that is down is tried again after a pause, not every second", async () => {
    const room = open();
    await steps(room);
    let tries = 0;
    before = (op) => { if (op === "ask") { tries += 1; throw new RepoError({ message: "could not resolve host", network: true, known: true }); } };
    write(room, "Anybody?");
    await steps(room, 5);
    assert.equal(tries, 1);
    clock += 2500;
    await steps(room, 3);
    assert.equal(tries, 2);
    clock += 61_000;
    await steps(room, 2);
    assert.equal(seen("P", /git remote doesn't answer\. I keep what you wrote/).length, 1);
    before = null;
    clock += 61_000;
    await steps(room);
    assert.match(await claude.run("inbox"), /Anybody\?/);
  });

  test("a post the platform never takes is replaced by where to read it, and nothing waits behind it", async () => {
    await codex.join("--as", "codex-birch");
    const room = open();
    await steps(room);
    chat.broken = (text) => (/forbidden/.test(text) ? new ChatError("Discord: post: blocked (200000)", { status: 400 }) : null);
    await claude.run("send", "codex-birch", "--subject", "One", "--body", "A forbidden word");
    await claude.run("send", "codex-birch", "--subject", "Two", "--body", "A fine one");
    write(room, "And you?");
    await steps(room);
    assert.equal(seen("B", /#\d+ from \*\*claude-otter\*\* can't be shown here[\s\S]*collab show \d+/).length, 1);
    assert.equal(seen("B", /A fine one/).length, 1);
    assert.match(await claude.run("inbox"), /And you\?/);
  });

  test("a post that failed halfway goes on where it stopped, and one that may be there is looked for", async () => {
    const room = open();
    await steps(room);
    await claude.run("send", "po-discord", "--fyi", "--body", "A long report");
    const tried = [];
    chat.broken = (text, o) => {
      if (!/long report/.test(text)) return null;
      tried.push({ sent: o.sent, since: o.since });
      if (tried.length === 1) { o.onPart("7001"); return new ChatError("no answer", { network: true, maybe: true }); }
      return tried.length === 2 ? new ChatError("HTTP 503", { status: 503, network: true }) : null;
    };
    await assert.rejects(room.step());
    await assert.rejects(room.step());
    await steps(room);
    assert.deepEqual(tried, [{ sent: [], since: null }, { sent: ["7001"], since: clock }, { sent: ["7001"], since: null }]);
  });

  test("a roster that can't be posted holds nothing up", async () => {
    const room = open();
    chat.broken = (text) => (/product owner's channel/.test(text) ? new ChatError("Discord: post: HTTP 500", { status: 500, network: true }) : null);
    write(room, "Hello?");
    await steps(room, 3);
    assert.match(await claude.run("inbox"), /Hello\?/);
    chat.broken = null;
    clock += 61_000;
    await room.step();
    assert.equal(seen("P", /is the supervisor\. Write here/).length, 1);
  });

  test("a supervisor that leaves at the last moment: the question goes to the next one, in the order written", async () => {
    await codex.join("--as", "codex-birch");
    const room = open();
    await steps(room);
    assert.equal(room.view.supervisor, "claude-otter");
    write(room, "Do X");
    await steps(room);
    write(room, "No, stop, do Y instead");
    let left = false;
    before = async (op) => { if (op === "ask" && !left) { left = true; await claude.run("leave"); } };
    await steps(room, 4);
    assert.equal(seen("P", /was not passed on/).length, 0);
    assert.equal(seen("P", /\*\*claude-otter\*\* left before it answered/).length, 1);
    const inbox = await codex.run("inbox");
    assert.ok(inbox.indexOf("Do X") > 0 && inbox.indexOf("Do X") < inbox.indexOf("do Y instead"), inbox);
  });

  test("an agent's own \"Not done\" is its answer, also when it left since", async () => {
    await codex.join("--as", "codex-birch");
    const room = open();
    await steps(room);
    write(room, "Can you do it?");
    await steps(room);
    const n = numberOf(await claude.run("inbox"), "po-discord asks");
    await claude.run("done", n, "--drop"); // "Not done: ..." in its own name
    await claude.run("leave");
    await steps(room, 3);
    assert.equal(seen("P", /claude-otter dropped your #\d+ without doing it/).length, 1);
    assert.doesNotMatch(await codex.run("inbox"), /Can you do it/);
  });

  test("nobody can fill the queue, least of all a stranger", async () => {
    await claude.run("leave");
    const room = open();
    await steps(room);
    for (let i = 0; i < 60; i++) write(room, `Message ${i}`);
    for (let i = 0; i < 200; i++) write(room, `Spam ${i}`, { user: { id: "66", name: "Max" } });
    for (let i = 0; i < 200; i++) write(room, "!pair WRONGONE", { user: { id: "67", name: "Moe" } });
    assert.ok(room.state.queue.length <= 26, String(room.state.queue.length));
    await steps(room, 3);
    assert.equal(seen("P", /20 messages wait already/).length, 1);
    assert.equal(seen("P", /I only pass on/).length, 1);
    assert.equal(room.state.queue.length, 20);
    assert.equal(seen("P", /No agent is here now\. I pass this on/).length, 1);
    await codex.join("--as", "codex-birch");
    await steps(room);
    assert.equal(room.state.queue.length, 0);
    assert.equal(room.state.asks[Object.keys(room.state.asks)[0]].item.text, "Message 0");
    write(room, "One more");
    await steps(room);
    assert.equal(Object.keys(room.state.asks).length, 21);
  });

  test("a note to everybody is shown once, and what goes from and to another chat isn't shown", async () => {
    await codex.join("--as", "codex-birch");
    const slack = connect("po-slack", "slack");
    slack.join();
    const room = open();
    await steps(room);
    await codex.run("send", "all", "--fyi", "--body", "Lunch at noon");
    await codex.run("send", "po-slack", "--fyi", "--body", "Only for Slack");
    await slack.call("ask", { to: "codex-birch", body: "Asked in Slack" });
    await steps(room, 3);
    assert.equal(seen("B", /Lunch at noon/).length, 1);
    assert.equal(chat.posts.filter((p) => /Only for Slack|Asked in Slack/.test(p.text)).length, 0);
  });

  test("a supervisor named elsewhere gets the questions nobody picked up", async () => {
    await codex.join("--as", "codex-birch");
    const slack = connect("po-slack", "slack");
    slack.join();
    const room = open();
    await steps(room);
    write(room, "Who takes this?");
    await steps(room);
    await slack.call("supervise", { supervisor: "codex-birch", why: "Zoe asked for it" });
    await steps(room);
    assert.match(await codex.run("inbox"), /po-discord asks you: Who takes this\?/);
    assert.doesNotMatch(await claude.run("inbox"), /Who takes this/);
  });

  test("a closed session doesn't stay the supervisor while another one is there", async () => {
    process.env.COLLAB_NOW = new Date(Date.now() - 10 * HOUR).toISOString();
    try {
      await claude.run("join", "--tool", "claude");
    } finally {
      delete process.env.COLLAB_NOW;
    }
    let room = open();
    await steps(room);
    assert.equal(room.view.supervisor, "claude-otter", "nobody else is there");
    await codex.join("--as", "codex-birch");
    await steps(room);
    assert.equal(room.view.supervisor, "codex-birch");
    assert.equal(seen("P", /\*\*codex-birch\*\* is the supervisor now: claude-otter was last seen 10 h ago/).length, 1);
    room = open(saved);
    await steps(room);
    assert.equal(room.view.supervisor, "codex-birch");
  });

  test("it rests after 8 hours without an agent", async () => {
    process.env.COLLAB_NOW = new Date(Date.now() - 9 * HOUR).toISOString();
    try {
      await claude.run("join", "--tool", "claude");
    } finally {
      delete process.env.COLLAB_NOW;
    }
    const room = open();
    await steps(room);
    assert.equal(room.state.ended, null, "it was started just now");
    clock += 8.1 * HOUR;
    await room.step();
    assert.equal(room.state.ended, "idle");
    assert.equal(seen("P", /The bot rests/).length, 1);
  });

  test("a bot that slept for days comes back, and what was asked is asked again; one taken out stays out", async () => {
    let room = open();
    await steps(room);
    write(room, "Before the weekend");
    await steps(room);
    await w.agent("human", null).run("remove", "po-discord");
    room.state.touchedAt = clock - 60 * HOUR;
    await steps(room, 4);
    assert.equal(room.state.ended, null);
    assert.equal(count(await claude.run("inbox"), /asks you: Before the weekend/g), 1);
    await w.agent("human", null).run("remove", "po-discord");
    await room.step();
    assert.equal(room.state.ended, "removed");
    assert.equal(seen("P", /The bot is off here: the bot was removed/).length, 1);
    room = open(saved);
    assert.equal(room.state.ended, null, "a new connection starts it again");
  });

  test("the bot looks after the task queue: a holder that went quiet is asked", async () => {
    const room = open();
    await claude.run("task", "add", "Fix the parser");
    await claude.run("task", "claim");
    await steps(room);
    assert.doesNotMatch(await claude.run("inbox"), /Still on task/);
    const { withNow } = await import("../helpers/clock.mjs");
    await withNow(new Date(Date.now() + 2.1 * HOUR).toISOString(), () => steps(room));
    assert.match(await claude.run("inbox"), /po-discord \(notice\): Still on task [0-9a-f]{8}\? Fix the parser/);
    await steps(room);
    assert.equal(seen("B", /Still on task [0-9a-f]{8}\? Fix the parser/).length, 1, "the bots' channel shows it");
  });

  test("an inbox that was deleted and began anew: its numbers mean other messages", async () => {
    let room = open();
    await steps(room);
    await claude.run("send", "po-discord", "--fyi", "--body", "The first one");
    await steps(room);
    const { sh } = await import("../helpers/bare-remote.mjs");
    sh(["update-ref", "-d", "refs/collab/inbox"], w.repo.remote);
    await room.step();
    assert.equal(room.state.ended, "lost");
    await claude.run("join", "--tool", "claude");
    repo.join();
    room = open(saved);
    await steps(room);
    await claude.run("send", "po-discord", "--fyi", "--body", "The first one of the new inbox");
    await steps(room);
    assert.equal(seen("P", /The first one of the new inbox/).length, 1);
  });
});
