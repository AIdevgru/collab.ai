import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { HOME } from "../helpers/world.mjs";
import * as m from "../../skills/collab/lib/machine.mjs";
const { envSessions, readTip, writeAtomic, writeTip } = m;

const KEY = "0123456789abcdef";
const rec = (name, more = {}) => ({ name, key: KEY, tool: "claude", session: null, env: true, epoch: "e", ...more });

describe("a repo's key", () => {
  test("is the same for every way to write its URL", () => {
    const want = "github.com/acme/app";
    for (const u of ["https://github.com/acme/app", "https://github.com/Acme/App.git", "https://user:tok@github.com/acme/app.git/", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app.git", "ssh://git@github.com:22/acme/app", "ssh://git@ssh.github.com:443/acme/app.git", "git://github.com/acme/app", "github.com:acme/app"]) assert.equal(m.normUrl(u), want, u);
  });

  test("differs between repos, and a path on this machine keeps its spelling", () => {
    assert.notEqual(m.repoKey("https://github.com/acme/app"), m.repoKey("https://github.com/acme/app2"));
    assert.equal(m.normUrl("C:\\repos\\App.git"), "C:/repos/App.git");
    assert.equal(m.normUrl("/srv/git/App/"), "/srv/git/App");
    assert.match(m.repoKey("x"), /^[0-9a-f]{16}$/);
  });
});

describe("sessions", () => {
  test("one record per session and repo; a session can be in several repos", () => {
    m.saveRecord(KEY, "ann", rec("ann", { session: "claude-1" }));
    m.saveRecord("ffff", "bob", rec("bob", { key: "ffff", session: "claude-1" }));
    m.bindSession("claude-1", KEY, "ann");
    m.bindSession("claude-1", "ffff", "bob");
    assert.deepEqual(m.participantsOf("claude-1").map((p) => p.name).sort(), ["ann", "bob"]);
    m.unbindSession("claude-1", "ffff");
    assert.deepEqual(m.participantsOf("claude-1").map((p) => p.name), ["ann"]);
    assert.deepEqual(m.participantsOf("claude-2"), []);
    assert.deepEqual(m.participantsOf(null), []);
  });

  test("a record that another session holds now doesn't count", () => {
    m.saveRecord(KEY, "ann", rec("ann", { session: "claude-9" }));
    assert.deepEqual(m.participantsOf("claude-1"), []);
  });

  test("moving a participant to a new session id", () => {
    m.saveRecord(KEY, "cat", rec("cat", { session: "claude-a" }));
    m.bindSession("claude-a", KEY, "cat");
    const out = m.moveSession(m.loadRecord(KEY, "cat"), "claude-b");
    assert.equal(out.session, "claude-b");
    assert.equal(m.loadSession("claude-a"), null);
    assert.deepEqual(m.participantsOf("claude-b").map((p) => p.name), ["cat"]);
  });

  test("many processes binding repos to one session lose none of them", async () => {
    const lib = JSON.stringify(new URL("../../skills/collab/lib/machine.mjs", import.meta.url).href);
    const script = `import { bindSession } from ${lib}; const k = process.argv[1]; bindSession("claude-multi", k, "a-" + k);`;
    const keys = ["r1", "r2", "r3", "r4", "r5"];
    const go = (k) => new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script, k], { env: process.env, stdio: "ignore" }).on("close", resolve));
    await Promise.all(keys.map(go));
    assert.deepEqual(Object.keys(m.loadSession("claude-multi").repos).sort(), keys);
  });

  test("ids and names that could leave the folder are no ids and names", () => {
    for (const bad of ["../x", "a/b", "a\\b", "", null, undefined, "x".repeat(200), "a.b"]) assert.equal(m.sessionId("claude", bad), null, String(bad));
    assert.equal(m.sessionId("nonsense", "1"), null);
    for (const bad of ["../x", "A", "a", "1ab", "a b", "x".repeat(40), null]) assert.equal(m.loadRecord(KEY, bad), null, String(bad));
  });

  test("who speaks, from the environment", () => {
    assert.deepEqual(m.envSessions({ CLAUDE_CODE_SESSION_ID: "1" }), [{ tool: "claude", id: "claude-1" }]);
    assert.deepEqual(m.envSessions({ CLAUDE_CODE_SESSION_ID: "1", CODEX_THREAD_ID: "2" }).map((s) => s.tool), ["claude", "codex"]);
    assert.deepEqual(m.envSessions({}), []);
    assert.deepEqual(m.envTools({ CLAUDECODE: "1", GEMINI_CLI: "1" }), ["claude", "gemini"]);
    assert.deepEqual(m.envTools({ OPENCODE: "1" }), ["opencode"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "claude-code_2-1-332_agent" }), ["claude"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "opencode" }), ["opencode"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "Codex-0.154" }), ["codex"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "GEMINI_CLI" }), ["gemini"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "grok" }), ["other"]);
    assert.deepEqual(m.envTools({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "1", AI_AGENT: "claude-code_2-1-332_agent" }), ["claude"]);
    assert.deepEqual(m.envTools({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "1", AI_AGENT: "grok" }), ["claude", "other"]);
    assert.deepEqual(m.envTools({ AI_AGENT: "   " }), []);
    assert.equal(m.isAgentEnv({}), false);
    assert.equal(m.isAgentEnv({ AI_AGENT: "   " }), false);
    assert.equal(m.isAgentEnv({ AI_AGENT: "x" }), true);
  });
});

describe("join tokens", () => {
  test("a token binds its participant to the session once", () => {
    m.saveRecord(KEY, "gem", rec("gem", { tool: "gemini", env: false }));
    const token = m.addPending(KEY, "gem", "gemini");
    assert.deepEqual(token.match(m.TOKEN_RE), [token]);
    assert.deepEqual(m.pendingFor("opencode"), []);
    const [p] = m.pendingFor("gemini");
    assert.equal(m.bindPending(p, "gemini-1").session, "gemini-1");
    assert.deepEqual(m.pendingFor("gemini"), []);
  });

  test("an old token is thrown away, a left participant isn't brought back", () => {
    const token = m.addPending(KEY, "gone", "gemini");
    assert.equal(m.bindPending(m.pendingFor("gemini")[0], "gemini-2"), null);
    const file = path.join(HOME, ".collab", "pending", `${m.addPending(KEY, "gem", "gemini")}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"at": \d+/, '"at": 5'));
    assert.deepEqual(m.pendingFor("gemini"), []);
    assert.equal(existsSync(file), false);
    assert.ok(token);
  });
});

describe("files and locks", () => {
  const dir = path.join(HOME, "locks-test");

  test("a file is replaced whole, and no temp file stays", () => {
    const f = path.join(dir, "a.json");
    m.writeJson(f, { a: 1 });
    m.writeJson(f, { a: 2 });
    assert.deepEqual(m.readJson(f), { a: 2 });
    assert.deepEqual(readdirSync(dir), ["a.json"]);
    writeFileSync(f, "{broken");
    assert.equal(m.readJson(f), null);
    assert.equal(m.readJson(path.join(dir, "missing")), null);
  });

  test("a lock is exclusive, released after an error, and robbed from a dead holder", () => {
    const f = path.join(dir, "x.lock");
    assert.equal(m.withLock(f, () => m.withLock(f, () => 1, { waitMs: 0 })), undefined);
    assert.throws(() => m.withLock(f, () => { throw new Error("x"); }), /x/);
    assert.equal(m.withLock(f, () => 2), 2);
    writeFileSync(f, "dead");
    assert.equal(m.withLock(f, () => 3, { waitMs: 50 }), undefined, "not stale yet");
    writeFileSync(f, "999999 held");
    assert.equal(m.withLock(f, () => 3, { waitMs: 50 }), undefined, "non-lock-format text is not robbed early");
    writeFileSync(f, `${2 ** 30} 0123456789ab`);
    assert.equal(m.withLock(f, () => 5, { waitMs: 50 }), 5, "a dead process's real lock is robbed at once");
    writeFileSync(f, `${process.pid} 0123456789ab`);
    assert.equal(m.withLock(f, () => 6, { waitMs: 50 }), undefined, "a live process's lock is never robbed early");
    utimesSync(f, 1, 1);
    assert.equal(m.withLock(f, () => 4, { waitMs: 50 }), 4);
    assert.equal(existsSync(f), false);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes("stale")), []);
  });

  test("a robbed holder doesn't free the robber's lock", () => {
    const f = path.join(dir, "y.lock");
    m.withLock(f, () => writeFileSync(f, "someone else"));
    assert.equal(readFileSync(f, "utf8"), "someone else");
  });

  test("many processes robbing dead locks never hold the lock at once", async () => {
    const raceDir = path.join(dir, "dead-race");
    mkdirSync(raceDir, { recursive: true });
    const lib = JSON.stringify(new URL("../../skills/collab/lib/machine.mjs", import.meta.url).href);
    const script = `
      import { appendFileSync, closeSync, openSync, rmSync, writeFileSync } from "node:fs";
      import path from "node:path";
      import { withLock } from ${lib};
      const d = process.argv[1];
      const lock = path.join(d, "x.lock");
      const marker = path.join(d, "marker");
      const end = Date.now() + 4000;
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (Date.now() < end) {
        withLock(lock, () => {
          try { closeSync(openSync(marker, "wx")); }
          catch (e) { if (e.code === "EEXIST") appendFileSync(path.join(d, "bad"), "x"); return; }
          Atomics.wait(cell, 0, 0, 12);
          rmSync(marker, { force: true });
          if (Math.random() < 0.4) writeFileSync(lock, (2 ** 30) + " 0123456789ab");
        }, { waitMs: 2000, staleMs: 150_000 });
      }
    `;
    const go = () => new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script, raceDir], { env: process.env, stdio: "ignore" }).on("close", resolve));
    await Promise.all(Array.from({ length: 10 }, go));
    let bad = 0;
    try { bad = readFileSync(path.join(raceDir, "bad"), "utf8").length; } catch {}
    assert.equal(bad, 0, `two processes held the lock at once ${bad} time(s)`);
    assert.deepEqual(readdirSync(raceDir).filter((n) => n.endsWith(".stale") || n.endsWith(".steal")), []);
  });

  test("many processes change one record and none of the changes is lost", async () => {
    m.saveRecord(KEY, "sum", rec("sum", { n: 0 }));
    const lib = JSON.stringify(new URL("../../skills/collab/lib/machine.mjs", import.meta.url).href);
    const script = `import { updateRecord } from ${lib}; for (let i = 0; i < 5; i++) updateRecord(${JSON.stringify(KEY)}, "sum", (r) => { r.n += 1; });`;
    const go = () => new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script], { env: process.env, stdio: "ignore" }).on("close", resolve));
    await Promise.all(Array.from({ length: 5 }, go));
    assert.equal(m.loadRecord(KEY, "sum").n, 25);
  });

  test("a record that is gone isn't brought back by an update", () => {
    m.saveRecord(KEY, "tmp", rec("tmp"));
    m.dropRecord(KEY, "tmp");
    assert.equal(m.updateRecord(KEY, "tmp", (r) => { r.x = 1; }), null);
    assert.equal(m.loadRecord(KEY, "tmp"), null);
  });

  test("records lists what is there, and nothing where nobody joined", () => {
    assert.ok(m.records(KEY).some((r) => r.name === "ann"));
    assert.deepEqual(m.records("nowhere"), []);
  });
});

test("alive: this process is, a pid nobody has isn't", () => {
  assert.equal(m.alive(process.pid), true);
  assert.equal(m.alive(2 ** 30), false);
  for (const p of [0, -1, null, "1", NaN]) assert.equal(m.alive(p), false);
});

test("a fresh budget follows the limit", () => {
  assert.deepEqual(m.freshBudget(), { wakes: 20, sends: 40 });
  assert.deepEqual(m.freshBudget(3), { wakes: 3, sends: 6 });
});

test("the tip cache remembers when it was looked at", () => {
  mkdirSync(m.repoDir(KEY), { recursive: true });
  m.writeTip(KEY, { tip: "abc" });
  const t = m.readTip(KEY);
  assert.equal(t.tip, "abc");
  assert.ok(Date.now() - t.at < 60_000);
});

test("an older look at the remote doesn't replace a newer one", () => {
  const key = "fedcba9876543210";
  writeTip(key, { tip: "a".repeat(40) }, 1000);
  writeTip(key, { tip: "b".repeat(40) }, 900);
  assert.equal(readTip(key).tip, "a".repeat(40), "that look began before the newer one");
  writeTip(key, { tip: "c".repeat(40) }, 1000);
  assert.equal(readTip(key).tip, "c".repeat(40));
  writeTip(key, { tip: "d".repeat(40) });
  assert.equal(readTip(key).tip, "d".repeat(40));
  // A clock that was set back must not stop the cache for good.
  writeTip(key, { tip: "e".repeat(40) }, Date.now() + 3_600_000);
  writeTip(key, { tip: "f".repeat(40) });
  assert.equal(readTip(key).tip, "f".repeat(40));
});

test("what replaces a file is no more readable than the file was", { skip: process.platform === "win32" && "Windows has no such modes" }, () => {
  const file = path.join(process.env.COLLAB_HOME, "secret.json");
  mkdirSync(path.dirname(file), { recursive: true });
  for (const mode of [0o600, 0o640, 0o664]) {
    writeFileSync(file, "{}");
    chmodSync(file, mode);
    writeAtomic(file, '{"a":1}');
    assert.equal(statSync(file).mode & 0o777, mode, mode.toString(8));
  }
  rmSync(file);
});

test("opencode's session is known from its own variable and from collab's, as one session", () => {
  assert.deepEqual(envSessions({ OPENCODE_SESSION_ID: "ses_1" }), [{ tool: "opencode", id: "opencode-ses_1" }]);
  assert.deepEqual(envSessions({ COLLAB_OPENCODE_SESSION: "ses_2", OPENCODE_SESSION_ID: "ses_1" }), [{ tool: "opencode", id: "opencode-ses_2" }]);
});

test("Antigravity is detected as gemini with its conversation id as session", () => {
  assert.deepEqual(envSessions({ ANTIGRAVITY_CONVERSATION_ID: "conv-123" }), [{ tool: "gemini", id: "gemini-conv-123" }]);
  assert.deepEqual(m.envTools({ ANTIGRAVITY_AGENT: "1" }), ["gemini"]);
  assert.deepEqual(m.envTools({ ANTIGRAVITY_CONVERSATION_ID: "conv-123", ANTIGRAVITY_AGENT: "1" }), ["gemini"]);
  assert.equal(m.isAgentEnv({ ANTIGRAVITY_AGENT: "1" }), true);
});
