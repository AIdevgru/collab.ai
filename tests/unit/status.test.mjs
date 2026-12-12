import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import { dur, render, replay, sinceOf, summarize, toJson, WINDOW_MS } from "../../skills/collab/lib/status.mjs";

const T0 = "2026-11-30T10:00:00.000Z";
const at = (min) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const MSG = /^inbox\/([a-z][a-z0-9-]{1,30})\/(new|open)\/(\d+)\.md$/;

// A collab in memory that keeps each operation as the commit store.changes would read back.
function world(...names) {
  const w = { files: new Map(), now: T0, commits: [] };
  w.do = (op, o) => {
    const r = inbox[op](w.files, { now: w.now, ...o });
    const c = { at: w.now, by: r.by, subject: r.message.split("\n")[0], left: [], changes: [] };
    for (const [p, t] of r.changes) {
      const card = /^agents\/(.+)\.json$/.exec(p);
      if (card && t === null && w.files.has(p)) c.left.push(card[1]);
      const m = MSG.exec(p);
      if (!m) continue;
      const ch = { owner: m[1], box: m[2], n: Number(m[3]) };
      if (t === null && w.files.has(p)) c.changes.push({ ...ch, status: "D", text: w.files.get(p) });
      else if (t !== null && !w.files.has(p)) c.changes.push({ ...ch, status: "A", text: t });
    }
    w.commits.push(c);
    const next = new Map(w.files);
    for (const [p, t] of r.changes) t === null ? next.delete(p) : next.set(p, t);
    w.files = next;
    return r.result;
  };
  w.st = () => inbox.state(w.files);
  w.ask = (from, to, subject = "do it", more = {}) => w.do("send", { from, epoch: `e-${from}`, to: [to], kind: "ask", subject, body: subject, ...more }).sent[0].n;
  w.pick = (name) => w.do("claim", { name, epoch: `e-${name}` });
  w.join = (name) => w.do("join", { name, tool: "claude", by: "zoe", epoch: `e-${name}` });
  w.asks = (commits = w.commits) => replay(commits, w.st());
  for (const name of names) w.join(name);
  return w;
}
const pick = (a, ...keys) => Object.fromEntries(keys.map((k) => [k, a[k]]));

describe("from history to asks", () => {
  test("answered, dropped, taken back, and asked back", () => {
    const w = world("ann", "bob");
    w.now = at(1);
    const answered = w.ask("ann", "bob", "Tests");
    const dropped = w.ask("ann", "bob", "Deploy");
    const started = w.ask("ann", "bob", "Started");
    const back = w.ask("bob", "ann", "Config");
    w.now = at(5);
    w.pick("bob");
    w.pick("ann");
    const unread = w.ask("ann", "bob", "Unread");
    w.now = at(20);
    w.do("reply", { from: "bob", epoch: "e-bob", n: answered, body: "done", branch: "feat/a", head: "abcdef1234" });
    w.do("done", { from: "bob", epoch: "e-bob", ns: [dropped], drop: true });
    w.do("done", { from: "ann", epoch: "e-ann", ns: [unread, started] });
    w.do("reply", { from: "ann", epoch: "e-ann", n: back, body: "YAML or TOML?", ask: true });
    const asks = w.asks();
    const question = Math.max(...asks.keys());
    assert.deepEqual(pick(asks.get(answered), "state", "closedBy", "branch", "sentAt", "closedAt"), { state: "answered", closedBy: "bob", branch: "feat/a", sentAt: at(1), closedAt: at(20) });
    assert.equal(asks.get(answered).answer, unread + 1, "the answer is the first message after the asks");
    assert.deepEqual(pick(asks.get(dropped), "state", "closedBy", "why"), { state: "not done", closedBy: "bob", why: "dropped" });
    assert.deepEqual(pick(asks.get(unread), "state", "closedBy"), { state: "withdrawn", closedBy: "ann" });
    assert.deepEqual(pick(asks.get(started), "state", "closedBy"), { state: "withdrawn", closedBy: "ann" });
    assert.deepEqual(pick(asks.get(back), "state", "pickedAt", "askedBack"), { state: "working", pickedAt: at(5), askedBack: [question] });
    assert.deepEqual(pick(asks.get(question), "state", "from", "to", "re"), { state: "waiting", from: "ann", to: "bob", re: back });
  });

  test("leaving, being removed, and two days away", () => {
    const w = world("ann", "bob", "carl", "dan");
    const left = w.ask("ann", "bob", "Left");
    const theirs = w.ask("bob", "ann", "Theirs");
    const removed = w.ask("ann", "carl", "Removed");
    w.pick("bob");
    w.pick("ann");
    w.now = at(10);
    w.do("leave", { name: "bob", by: "bob", epoch: "e-bob" });
    w.do("leave", { name: "carl", by: "dan" });
    // dan asks ann, and then nobody is seen for two days: the next join takes both out at once, so
    // there is nobody to tell "Not done" to.
    const gone = w.ask("dan", "ann", "Gone");
    w.now = at(10 + 49 * 60);
    w.join("eve");
    const asks = w.asks();
    assert.deepEqual(pick(asks.get(left), "state", "closedBy", "why"), { state: "not done", closedBy: "bob", why: "left" });
    assert.deepEqual(pick(asks.get(theirs), "state", "closedBy"), { state: "withdrawn", closedBy: "bob" });
    assert.deepEqual(pick(asks.get(removed), "state", "closedBy", "why"), { state: "not done", closedBy: "carl", why: "removed" });
    assert.deepEqual(pick(asks.get(gone), "state", "closedBy", "why", "closedAt"), { state: "not done", closedBy: "ann", why: "gone", closedAt: at(10 + 49 * 60) });
  });

  test("the inbox as it is now wins over a history that was cut short", () => {
    const w = world("ann", "bob");
    const early = w.ask("ann", "bob", "Early");
    w.pick("bob");
    w.now = at(30);
    const late = w.ask("ann", "bob", "Late");
    w.now = at(40);
    w.do("reply", { from: "bob", epoch: "e-bob", n: late, body: "ok" });
    // Only the last commit: the early ask was sent and picked up before it.
    const asks = w.asks(w.commits.slice(-1));
    assert.deepEqual(pick(asks.get(early), "state", "pickedAt", "sentAt"), { state: "working", pickedAt: at(0), sentAt: at(0) });
    assert.deepEqual(pick(asks.get(late), "state", "sentAt", "closedAt"), { state: "answered", sentAt: at(30), closedAt: at(40) });
    // History that says an ask is open while the inbox doesn't hold it: it left without a trace.
    const ghost = replay(w.commits.slice(0, 4), inbox.state(new Map()));
    assert.equal(ghost.get(early).state, "closed");
  });

  test("notes and answers aren't asks", () => {
    const w = world("ann", "bob");
    w.do("send", { from: "ann", epoch: "e-ann", to: ["bob"], kind: "note", subject: "fyi", body: "x" });
    assert.equal(w.asks().size, 0);
  });
});

describe("the view", () => {
  const ask = (n, more) => ({ n, from: "ann", to: "bob", subject: `Ask ${n}`, thread: n, sentAt: at(0), state: "waiting", ...more });
  const NOW = Date.parse(at(24 * 60 + 60));
  const SINCE = NOW - WINDOW_MS; // at(60)
  const asks = new Map([
    [1, ask(1, { sentAt: at(0), state: "answered", closedAt: at(30), closedBy: "bob" })], // before the window
    [2, ask(2, { sentAt: at(0), state: "answered", closedAt: at(120), closedBy: "bob" })], // finished in it
    [3, ask(3, { sentAt: at(0), state: "working", pickedAt: at(1) })], // open since before it
    [4, ask(4, { from: "bob", to: "cat", sentAt: at(24 * 60 + 55), state: "waiting" })],
    [5, ask(5, { sentAt: at(200), state: "not done", closedAt: at(260), closedBy: "bob", why: "dropped" })],
    [6, ask(6, { sentAt: at(300), state: "answered", closedAt: at(330), closedBy: "bob", branch: "feat/b" })],
  ]);
  const cards = new Map([["ann", { name: "ann", tool: "claude", by: "zoe", seenAt: at(24 * 60), pausedAt: at(24 * 60 + 30) }], ["bob", { name: "bob", tool: "codex", seenAt: at(24 * 60 + 59) }], ["dee", { name: "dee", tool: "gemini", seenAt: at(24 * 60) }]]);

  test("the window: open asks, and asks sent or finished in it", () => {
    const s = summarize(asks, { now: NOW, since: SINCE, cards });
    assert.deepEqual(s.running.map((a) => [a.n, a.overdue]), [[3, true], [4, false]]);
    assert.deepEqual(s.finished.map((a) => a.n), [6, 5, 2], "newest first");
    assert.equal(s.total, 5);
    assert.equal(s.percent, 60);
    const all = summarize(asks, { now: NOW, since: null, cards });
    assert.equal(all.total, 6);
    assert.equal(all.percent, 66, "rounded down: 100% only when all are finished");
  });

  test("who did what", () => {
    const s = summarize(asks, { now: NOW, since: SINCE, cards });
    assert.deepEqual(s.agents.map((g) => g.name), ["ann", "bob", "cat", "dee"]);
    const [ann, bob, cat, dee] = s.agents;
    assert.deepEqual([bob.did.map((a) => a.n), bob.notDone.map((a) => a.n), bob.working.map((a) => a.n), bob.asked.map((a) => a.n)], [[2, 6], [5], [3], [4]]);
    assert.equal(bob.averageMs, ((120 - 0) + (330 - 300)) / 2 * 60_000);
    assert.deepEqual(pick(ann, "here", "tool", "by", "away"), { here: true, tool: "claude", by: "zoe", away: at(24 * 60 + 30) });
    assert.deepEqual(pick(cat, "here", "tool", "averageMs"), { here: false, tool: null, averageMs: null });
    assert.equal(dee.asked.length + dee.did.length, 0);
    const one = summarize(asks, { now: NOW, since: SINCE, agent: "cat", cards });
    assert.deepEqual([one.total, one.percent, one.agents.map((g) => g.name)], [1, 0, ["cat"]]);
    assert.equal(summarize(new Map(), { now: NOW, since: SINCE }).percent, null);
  });

  test("as text", () => {
    const s = summarize(asks, { now: NOW, since: SINCE, cards });
    const text = render(s, { repo: "octo/Widgets", label: "the last 24 h", all: true, verbose: true });
    assert.match(text, /^octo\/Widgets's collab, the last 24 h: 3 of 5 asks finished \(60%\)\n\nIn progress \(2\)\n/, "the repo's name as it is");
    assert.match(text, /^ {2}#3 ann → bob\s+Ask 3\s+working 24 h 59 min · overdue$/m);
    assert.match(text, /^ {2}#4 bob → cat\s+Ask 4\s+waiting 5 min$/m);
    assert.match(text, /^ {2}#6 ann → bob\s+Ask 6\s+answered in 30 min: feat\/b$/m);
    assert.match(text, /^ {2}#5 ann → bob\s+Ask 5\s+not done: bob dropped it$/m);
    assert.match(text, /^ {2}ann \(Claude Code, zoe, seen 1 h ago, its human is away\): asked 4$/m);
    assert.match(text, /^ {2}bob \(Codex, seen 1 min ago\): did 2 \(1 h 15 min on average\), 1 not done, working on 1, asked 1$/m);
    assert.match(text, /^ {2}cat \(no longer here\): 1 waiting$/m);
    assert.match(text, /^ {2}dee \(Gemini CLI, seen 1 h ago\): nothing in this window$/m);
    assert.doesNotMatch(text, /--all lists them|--verbose shows/, "both are shown already");
    const away = render(summarize(new Map([[4, asks.get(4)]]), { now: NOW, since: SINCE, cards: new Map([["cat", { name: "cat", tool: "codex", seenAt: at(0), pausedAt: at(1) }]]) }), { label: "the last 24 h" });
    assert.match(away, /waiting 5 min · its human is away$/m);
    assert.match(away, /^This repo's collab, the last 24 h: 0 of 1 asks finished \(0%\)$/m);
    const cut = render({ ...summarize(new Map([[9, ask(9, { state: "closed", closedAt: at(1) })]]), { now: NOW, since: null }), truncated: true }, { label: "all time", all: true });
    assert.match(cut, /\n\nIn progress: none\n\nFinished \(1\)\n {2}#9 ann → bob {2}Ask 9 {2}closed\n\n--verbose shows who did what\.\n\nOnly the newest 10,000 changes were read\.$/);
  });

  test("nothing in the window", () => {
    const none = summarize(new Map(), { now: NOW, since: SINCE });
    assert.equal(render(none, { label: "the last 24 h" }), "No asks in this repo's collab in the last 24 h (--since 7d or --since all looks further back).");
    assert.equal(render(summarize(new Map(), { now: NOW, since: null, agent: "bob" }), { repo: "octo/w", label: "all time" }), "No asks in octo/w's collab, asks to or from bob in all time.");
    assert.deepEqual(toJson(none, { repo: null, tip: null }), {
      repo: null, tip: null, since: new Date(SINCE).toISOString(), until: new Date(NOW).toISOString(), agent: null,
      asks: { total: 0, finished: 0, inProgress: 0, percent: null }, inProgress: [], finished: [], agents: [], truncated: false, offline: null,
    });
  });
});

describe("words", () => {
  test("--since", () => {
    const now = Date.parse(T0);
    assert.deepEqual(sinceOf(undefined, now), { at: now - WINDOW_MS, label: "the last 24 h" });
    assert.deepEqual(sinceOf("all", now), { at: null, label: "all time" });
    assert.deepEqual(sinceOf("ALL", now), { at: null, label: "all time" });
    assert.deepEqual(sinceOf("45m", now), { at: now - 45 * 60_000, label: "the last 45 min" });
    assert.deepEqual(sinceOf("1h", now), { at: now - 3_600_000, label: "the last 1 h" });
    assert.deepEqual(sinceOf("1d", now), { at: now - 86_400_000, label: "the last 1 day" });
    assert.deepEqual(sinceOf("3D", now), { at: now - 3 * 86_400_000, label: "the last 3 days" });
    assert.deepEqual(sinceOf("2w", now), { at: now - 14 * 86_400_000, label: "the last 2 weeks" });
    assert.deepEqual(sinceOf("2026-11-29", now), { at: Date.parse("2026-11-29T00:00:00Z"), label: "since 2026-11-29 00:00 UTC" });
    assert.deepEqual(sinceOf("2026-11-30T08:30+01:00", now), { at: Date.parse("2026-11-30T07:30:00Z"), label: "since 2026-11-30 07:30 UTC" });
    for (const bad of [true, "", "0h", "10000h", "2h30m", "yesterday", "2026-02-30", "2026-02-29", "2026-11-30T10:01:00Z", "2026-13-01", "-1d"]) assert.equal(sinceOf(bad, now), null, String(bad));
  });

  test("durations", () => {
    for (const [min, text] of [[0, "0 min"], [0.4, "0 min"], [59, "59 min"], [60, "1 h"], [61, "1 h 1 min"], [47 * 60 + 59, "47 h 59 min"], [48 * 60, "2 days"], [10 * 1440, "10 days"], [-5, "0 min"]]) {
      assert.equal(dur(min * 60_000), text, String(min));
    }
  });
});

describe("an ask passed on", () => {
  test("keeps its number: waiting at its new holder, passed from the old one, then answered", () => {
    const w = world("ann", "bob", "cat");
    w.now = at(1);
    const n = w.ask("ann", "bob", "Parser");
    w.now = at(2);
    w.pick("bob");
    w.now = at(30);
    w.do("pass", { from: "bob", epoch: "e-bob", ns: [n], to: "cat", body: "Half done.", why: "usage", until: at(200) });
    let a = w.asks().get(n);
    assert.deepEqual(pick(a, "state", "to", "pickedAt", "passed"), { state: "waiting", to: "cat", pickedAt: undefined, passed: [{ from: "bob", to: "cat", at: at(30) }] });
    const s = summarize(w.asks(), { now: Date.parse(at(31)), since: Date.parse(T0), cards: w.st().agents });
    const text = render(s, { label: "the last 24 h", verbose: true });
    assert.match(text, new RegExp(`#${n} ann → cat +Parser +waiting 1 min · passed from bob$`, "m"));
    assert.match(text, /^ {2}bob \(Claude Code, zoe, seen 1 min ago, reached its usage limit \(resets in 3 h\)\): nothing in this window$/m);
    const json = toJson(s, { repo: null, tip: null });
    assert.deepEqual(json.inProgress[0].passed, [{ from: "bob", to: "cat", at: at(30) }]);
    assert.deepEqual(pick(json.agents.find((g) => g.name === "bob"), "awayWhy", "awayUntil"), { awayWhy: "usage", awayUntil: at(200) });
    w.now = at(32);
    w.pick("cat");
    w.now = at(40);
    w.do("reply", { from: "cat", epoch: "e-cat", n, body: "Done." });
    a = w.asks().get(n);
    assert.deepEqual(pick(a, "state", "to", "closedBy", "sentAt"), { state: "answered", to: "cat", closedBy: "cat", sentAt: at(1) });
  });

  test("with nobody to take it: not done, because it could not be passed on", () => {
    const w = world("ann", "bob");
    w.now = at(1);
    const n = w.ask("ann", "bob", "Docs");
    w.pick("bob");
    w.do("touch", { name: "ann", epoch: "e-ann", paused: true });
    w.do("pass", { from: "bob", epoch: "e-bob", ns: [n], body: "Not started." });
    const a = w.asks().get(n);
    assert.deepEqual(pick(a, "state", "closedBy", "why"), { state: "not done", closedBy: "bob", why: "unpassed" });
    const s = summarize(w.asks(), { now: Date.parse(at(2)), since: Date.parse(T0), cards: w.st().agents });
    assert.match(render(s, { label: "the last 24 h", all: true }), new RegExp(`#${n} ann → bob +Docs +not done: bob could not pass it on$`, "m"));
  });
});
