import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { HOME } from "../helpers/world.mjs";
import { makeRepo, reap, sh } from "../helpers/bare-remote.mjs";
import { git, longPath } from "../../skills/collab/lib/git.mjs";
import * as inbox from "../../skills/collab/lib/inbox.mjs";
import { readTip, repoDir, writeTip } from "../../skills/collab/lib/machine.mjs";
import * as store from "../../skills/collab/lib/store.mjs";

const repo = makeRepo();
after(() => repo.cleanup());
const a = repo.clone("a");
const put = (files) => ({ changes: new Map(Object.entries(files)), message: "test\n", by: "t", result: files });
const refOf = (remote = repo.remote) => sh(["for-each-ref", "--format=%(objectname)", store.REF], remote) || null;

describe("reading and writing", () => {
  test("the first write makes the ref; no branch, no working tree, no index is touched", () => {
    const ctx = store.open(a);
    assert.equal(store.tip(ctx), null);
    assert.deepEqual(store.read(ctx), { tip: null, files: new Map() });
    writeFileSync(path.join(a, "dirty.txt"), "mine");
    sh(["add", "dirty.txt"], a);
    const was = [sh(["status", "--porcelain"], a), sh(["rev-parse", "HEAD"], a), sh(["for-each-ref", "refs/heads", "refs/tags", "refs/remotes"], a)];
    store.write(ctx, () => put({ next: "1\n", "agents/ann.json": "{}\n" }));
    assert.deepEqual([sh(["status", "--porcelain"], a), sh(["rev-parse", "HEAD"], a), sh(["for-each-ref", "refs/heads", "refs/tags", "refs/remotes"], a)], was);
    assert.equal(sh(["for-each-ref", "refs/heads", "--format=%(refname)"], repo.remote).includes("collab"), false);
    assert.deepEqual([...store.read(ctx).files], [["agents/ann.json", "{}\n"], ["next", "1\n"]]);
    assert.equal(sh(["log", "-1", "--format=%an <%ae>", store.REF], repo.remote), "collab (t) <collab@noreply.invalid>", "no person's name or address");
  });

  test("null deletes; files that aren't the inbox's are kept on the ref but not read", () => {
    const ctx = store.open(a);
    store.write(ctx, () => put({ "agents/ann.json": null, "format": "1\n" }));
    assert.deepEqual([...store.read(ctx).files.keys()], ["format", "next"]);
    store.write(ctx, () => put({ "other/thing.txt": "x\n" }));
    assert.deepEqual([...store.read(ctx).files.keys()], ["format", "next"]);
    assert.match(sh(["ls-tree", "-r", "--name-only", store.REF], repo.remote), /other\/thing\.txt/);
  });

  test("nothing to change writes nothing", () => {
    const ctx = store.open(a);
    const was = refOf();
    assert.equal(store.write(ctx, () => ({ changes: new Map(), result: "same" })), "same");
    assert.equal(refOf(), was);
  });

  test("works from a subfolder, a worktree and a worktree that is gone", () => {
    const wt = path.join(repo.dir, "wt");
    sh(["worktree", "add", "--quiet", wt, "-b", "side"], a);
    const sub = path.join(a, "sub");
    mkdirSync(sub, { recursive: true });
    const ctx = store.open(wt);
    assert.equal(ctx.common, store.open(sub).common);
    sh(["worktree", "remove", wt], a);
    assert.ok(store.read(ctx).tip);
  });

  test("a folder that is no clone, or has no such remote, says so", () => {
    assert.throws(() => store.open(HOME), /inside a clone/);
    const lone = path.join(repo.dir, "lone");
    mkdirSync(lone);
    sh(["init", "--quiet"], lone);
    assert.throws(() => store.open(lone), /no remote called "origin"/);
  });

  test("two clones of one repo share a key, whatever the form of the URL", () => {
    assert.equal(store.open(a).key, store.open(repo.clone("a2")).key);
  });
});

describe("the clone's settings", () => {
  // git's own rule: of a setting given twice, the clone's counts, not the user's.
  test("a clone's own name, login and remote win over the user's", () => {
    const dir = repo.clone("settings");
    const globalFile = path.join(repo.dir, "gitconfig");
    const was = process.env.GIT_CONFIG_GLOBAL;
    writeFileSync(globalFile, "[user]\n\tname = everywhere\n[collab]\n\tlogin = work\n\tremote = nowhere\n");
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      for (const [k, v] of [["user.name", "here"], ["collab.login", "home"], ["collab.remote", "origin"]]) sh(["config", k, v], dir);
      const ctx = store.open(dir);
      assert.deepEqual([ctx.userName, ctx.login, ctx.remote], ["here", "home", "origin"]);
      for (const k of ["user.name", "collab.login", "collab.remote"]) sh(["config", "--unset", k], dir);
      sh(["remote", "add", "nowhere", repo.remote], dir);
      assert.deepEqual([store.open(dir).userName, store.open(dir).login, store.open(dir).remote], ["everywhere", "work", "nowhere"]);
    } finally {
      if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = was;
    }
  });

  test("a remote with several URLs is read from its first, as git does", () => {
    const dir = repo.clone("urls");
    const key = store.open(dir).key;
    sh(["remote", "set-url", "--add", "origin", "https://example.invalid/mirror.git"], dir);
    assert.equal(store.open(dir).key, key);
  });
});

describe("races", () => {
  test("a writer that lost starts over from what is there now", () => {
    const one = store.open(a);
    const two = store.open(repo.clone("b"));
    let runs = 0;
    store.write(one, (files) => {
      runs += 1;
      // While the first writer thinks, another machine writes.
      if (runs === 1) {
        const known = readTip(one.key);
        process.env.COLLAB_HOME += "-other";
        store.write(two, () => put({ "agents/bob.json": "{}\n" }));
        process.env.COLLAB_HOME = process.env.COLLAB_HOME.replace(/-other$/, "");
        writeTip(one.key, known);
      }
      return put({ "agents/cat.json": `{"saw":${files.has("agents/bob.json")}}\n` });
    });
    assert.equal(runs, 2);
    assert.equal(store.read(one).files.get("agents/cat.json"), '{"saw":true}\n');
  });

  test("what is refused on an old copy is asked again on a fresh one", () => {
    const ctx = store.open(a);
    const old = readTip(ctx.key);
    store.write(ctx, () => put({ "agents/dan.json": "{}\n" }));
    writeTip(ctx.key, old);
    const seen = [];
    store.write(ctx, (files) => {
      seen.push(files.has("agents/dan.json"));
      return files.has("agents/dan.json") ? { changes: new Map(), result: 1 } : inbox.send(new Map(), { from: "x", now: "2026-11-30T10:00:00Z", to: ["y"], kind: "ask" });
    });
    assert.deepEqual(seen, [false, true]);
  });

  test("ten sessions of one machine and several clones write at once: no message is lost, none doubled", async () => {
    const r = makeRepo();
    try {
      const clones = [r.clone("x"), r.clone("y")];
      const ctx = store.open(clones[0]);
      const now = "2026-11-30T10:00:00.000Z";
      const names = Array.from({ length: 10 }, (_, i) => `w${i}x`);
      store.write(ctx, () => ({ changes: new Map(names.concat("sink").map((name) => [`agents/${name}.json`, JSON.stringify({ name, tool: "t", seenAt: now, epoch: "e" })])), message: "all\n", by: "t" }));
      const lib = (f) => JSON.stringify(new URL(`../../skills/collab/lib/${f}.mjs`, import.meta.url).href);
      const script = `import * as store from ${lib("store")}; import * as inbox from ${lib("inbox")};
        const [name, dir] = process.argv.slice(1);
        const ctx = store.open(dir);
        const r = store.write(ctx, (f) => inbox.send(f, { from: name, epoch: "e", now: ${JSON.stringify(now)}, to: ["sink"], kind: "ask", subject: name, body: name }), { budgetMs: 120000 });
        console.log(r.sent[0].n);`;
      const go = (name, i) => new Promise((resolve) => {
        // Two machines: half the writers don't see the others' lock.
        const env = { ...process.env, COLLAB_HOME: path.join(HOME, `race-${i % 2}`) };
        const c = spawn(process.execPath, ["--input-type=module", "-e", script, name, clones[i % 2]], { env });
        let out = "";
        c.stdout.on("data", (d) => { out += d; });
        c.stderr.on("data", (d) => { out += d; });
        c.on("close", () => resolve(out.trim()));
      });
      const ns = await Promise.all(names.map(go));
      assert.deepEqual(ns.map(Number).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], ns.join(" | "));
      const st = inbox.state(store.read(ctx).files);
      assert.deepEqual(st.messages.map((m) => m.body).sort(), names);
    } finally {
      r.cleanup();
    }
  });
});

describe("a remote that misbehaves", () => {
  test("a push that landed although the client saw an error isn't sent twice", () => {
    const r = makeRepo();
    try {
      const dir = r.clone("x");
      const ctx = store.open(dir);
      store.write(ctx, () => put({ next: "1\n" }));
      // A receive-pack wrapper lets git receive-pack land the first push, then drops the response
      // stream so the client genuinely sees a network disconnect on both Windows and Linux.
      const flag = path.join(r.dir, "dropped");
      const wrapper = path.join(r.dir, "drop-once.mjs");
      writeFileSync(wrapper, `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const flag = ${JSON.stringify(flag)};
const drop = !existsSync(flag);
const child = spawn("git", ["receive-pack", ...process.argv.slice(2)], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let hold = false;
process.stdin.on("data", (d) => child.stdin.write(d));
process.stdin.on("end", () => { hold = drop; child.stdin.end(); });
child.stdout.on("data", (d) => { if (!hold) process.stdout.write(d); });
child.stderr.on("data", (d) => { if (!hold) process.stderr.write(d); });
child.on("close", (code) => {
  if (drop && code === 0) {
    writeFileSync(flag, "1");
    process.stderr.write("fatal: the remote end hung up unexpectedly\\n");
    process.exit(128);
  }
  process.exit(code ?? 1);
});
`);
      sh(["config", "remote.origin.receivepack", `"${process.execPath.replaceAll("\\", "/")}" "${wrapper.replaceAll("\\", "/")}"`], dir);
      let runs = 0;
      store.write(ctx, (files) => {
        runs += 1;
        return put({ [`agents/n${files.size}a.json`]: "{}\n" });
      });
      assert.equal(existsSync(flag), true, "the wrapper actually dropped the first push after it landed");
      assert.equal(runs, 1, "mutate was not rerun after the landed push was verified");
      const names = [...store.read(ctx).files.keys()].filter((f) => f.startsWith("agents/"));
      assert.deepEqual(names, ["agents/n1a.json"]);
    } finally {
      r.cleanup();
    }
  });

  test("a refused push says why, at once", () => {
    const r = makeRepo();
    try {
      const ctx = store.open(r.clone("x"));
      const hook = path.join(r.remote, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\necho 'not allowed here' >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      let runs = 0;
      assert.throws(() => store.write(ctx, () => (runs++, put({ next: "1\n" }))), (e) => e.code === 5 && /could not write to the inbox/.test(e.message));
      assert.equal(runs, 1);
    } finally {
      r.cleanup();
    }
  });

  test("an unreachable remote is an error, and a poll keeps what was known", () => {
    const r = makeRepo();
    try {
      const ctx = store.open(r.clone("x"));
      store.write(ctx, () => put({ next: "1\n" }));
      const known = store.poll(ctx, { maxAgeMs: 0 });
      ctx.remote = path.join(r.dir, "gone.git");
      assert.throws(() => store.tip(ctx), (e) => e.code === 5 && /could not read the inbox/.test(e.message));
      const p = store.poll(ctx, { maxAgeMs: 0 });
      assert.equal(p.tip, known.tip);
      assert.match(p.error, /could not read/);
    } finally {
      r.cleanup();
    }
  });

  test("what a push printed decides", () => {
    const out = (flag, rest) => ({ code: flag === " " ? 0 : 1, stdout: `To x\n${flag}\tabc:${store.REF}\t${rest}\nDone\n`, stderr: "" });
    assert.equal(store.classifyPush(out(" ", "1..2")), "ok");
    assert.equal(store.classifyPush(out("*", "[new reference]")), "error", "only with exit 0");
    assert.equal(store.classifyPush({ ...out("*", "[new reference]"), code: 0 }), "ok");
    for (const why of ["[rejected] (stale info)", "[rejected] (fetch first)", "[remote rejected] (cannot lock ref)", "[remote rejected] (failed to update ref)", "[remote rejected] (incorrect old value provided)"]) assert.equal(store.classifyPush(out("!", why)), "race", why);
    for (const why of ["[remote rejected] (pre-receive hook declined)", "[remote rejected] (protected ref)", "[remote rejected] (permission denied)"]) assert.equal(store.classifyPush(out("!", why)), "error", why);
    assert.equal(store.classifyPush({ code: 128, stdout: "", stderr: "fatal: unable to access 'https://x/': Could not resolve host" }), "network");
    assert.equal(store.classifyPush({ code: 124, stdout: "", stderr: "", timedOut: true }), "network");
    assert.equal(store.classifyPush({ code: 128, stdout: "", stderr: "fatal: Authentication failed" }), "error");
    assert.equal(store.classifyPush({ code: 0, stdout: "", stderr: "" }), "error", "nothing said about the ref");
  });
});

describe("a hostile or newer ref", () => {
  test("odd names, links and huge files are not read; the rest is", () => {
    const r = makeRepo();
    try {
      const dir = r.clone("x");
      const ctx = store.open(dir);
      const blob = (s) => {
        writeFileSync(path.join(r.dir, "blob"), s);
        return sh(["hash-object", "-w", path.join(r.dir, "blob")], dir);
      };
      const lines = [
        `100644 ${blob("1\n")}\tnext`,
        `100644 ${blob("x".repeat(300 * 1024))}\tinbox/ann/new/1.md`,
        `120000 ${blob("../../../etc/passwd")}\tinbox/ann/new/2.md`,
        `100755 ${blob("#!/bin/sh\n")}\tinbox/ann/new/3.md`,
        `100644 ${blob("x\n")}\tinbox/ann/new/deep/4.md`,
        `100644 ${blob("ok\n")}\tinbox/ann/new/5.md`,
      ];
      const env = { ...process.env, GIT_INDEX_FILE: path.join(r.dir, "idx") };
      const git = (args, input) => {
        const p = spawnGit(args, { cwd: dir, env, input });
        assert.equal(p.status, 0, p.stderr);
        return p.stdout.trim();
      };
      git(["update-index", "--add", "--index-info"], `${lines.join("\n")}\n`);
      const c = git(["commit-tree", git(["write-tree"]), "-m", "x"]);
      sh(["push", "--quiet", "origin", `${c}:${store.REF}`], dir);
      assert.deepEqual([...store.read(ctx).files.keys()], ["inbox/ann/new/5.md", "next"]);
    } finally {
      r.cleanup();
    }
  });

  test("an inbox of a newer collab is left alone", () => {
    const r = makeRepo();
    try {
      const ctx = store.open(r.clone("x"));
      store.write(ctx, () => put({ format: "2\n" }));
      const was = refOf(r.remote);
      assert.throws(() => store.write(ctx, () => put({ next: "1\n" })), (e) => e.code === 4 && /newer collab/.test(e.message));
      assert.equal(refOf(r.remote), was);
    } finally {
      r.cleanup();
    }
  });
});

test("a pull at the same moment as a collab fetch works, and keeps its own FETCH_HEAD", async () => {
  const dir = repo.clone("p");
  const ctx = store.open(dir);
  sh(["fetch", "--quiet", "origin", "main"], dir);
  const head = sh(["rev-parse", "FETCH_HEAD"], dir);
  store.readAt(ctx, store.tip(ctx));
  assert.equal(sh(["rev-parse", "FETCH_HEAD"], dir), head);
  const pulls = Array.from({ length: 3 }, () => new Promise((resolve) => {
    const c = spawn("git", ["fetch", "--quiet", "origin"], { cwd: dir });
    let err = "";
    c.stderr.on("data", (d) => { err += d; });
    c.on("close", (code) => resolve({ code, err }));
  }));
  for (let i = 0; i < 3; i++) store.write(ctx, () => put({ next: `${i + 5}\n` }));
  for (const r of await Promise.all(pulls)) assert.equal(r.code, 0, r.err);
});

test("history matches trailers exactly, not by prefix", () => {
  const ctx = store.open(a);
  store.write(ctx, () => ({ changes: new Map([["next", "1\n"]]), message: "msg 1\n\nCollab-Message: 1\nCollab-Thread: 1\n", by: "t" }));
  store.write(ctx, () => ({ changes: new Map([["next", "10\n"]]), message: "msg 10\n\nCollab-Message: 10\nCollab-Thread: 10\n", by: "t" }));
  const tip = store.tip(ctx);
  assert.deepEqual(store.history(ctx, tip, { trailer: "Collab-Message: 1" }).map((c) => c.subject), ["msg 1"]);
  assert.deepEqual(store.history(ctx, tip, { trailer: "Collab-Thread: 1" }).map((c) => c.subject), ["msg 1"]);
});

test("the session's own lock and records live under COLLAB_HOME", () => {
  assert.ok(repoDir("k").startsWith(HOME));
});

const spawnGit = (args, o) => spawnSync("git", args, { ...o, encoding: "utf8" });

describe("git is run so that nobody is asked and nothing of the repo's runs", () => {
  test("a pre-push hook isn't run for a message", () => {
    const dir = repo.clone("prepush");
    const flag = path.join(repo.dir, "prepush-ran");
    const hook = path.join(dir, ".git", "hooks", "pre-push");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho ran > "${flag.replaceAll("\\", "/")}"\nexit 1\n`);
    chmodSync(hook, 0o755);
    store.write(store.open(dir), () => put({ next: "77\n" }));
    assert.equal(existsSync(flag), false);
    assert.equal(store.read(store.open(dir)).files.get("next"), "77\n");
  });

  test("from within a git hook, it still uses the repo it is in", () => {
    const other = repo.clone("other-repo");
    const was = { ...process.env };
    Object.assign(process.env, { GIT_DIR: path.join(other, ".git"), GIT_INDEX_FILE: path.join(other, ".git", "index"), GIT_WORK_TREE: other });
    try {
      assert.equal(store.open(a).common, longPath(path.join(a, ".git")));
      store.write(store.open(a), () => put({ next: "78\n" }));
    } finally {
      for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) {
        if (was[k] === undefined) delete process.env[k];
        else process.env[k] = was[k];
      }
    }
    assert.equal(store.read(store.open(a)).files.get("next"), "78\n");
  });

  test("git, ssh and the credential manager may not ask", () => {
    const seen = git(["-c", "alias.show-env=!env", "show-env"], { cwd: a }).stdout;
    assert.match(seen, /^GIT_TERMINAL_PROMPT=0\r?$/m);
    assert.match(seen, /^GCM_INTERACTIVE=never\r?$/m);
    const keep = {};
    for (const k of ["GIT_SSH_COMMAND", "GIT_SSH"]) {
      keep[k] = process.env[k];
      delete process.env[k];
    }
    try {
      assert.match(store.open(a).env.GIT_SSH_COMMAND, /BatchMode=yes/);
      process.env.GIT_SSH_COMMAND = "my-ssh";
      assert.deepEqual(store.open(a).env, {}, "the user's own ssh command is theirs");
    } finally {
      for (const [k, v] of Object.entries(keep)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

test("after a look that failed, the next one waits", () => {
  const ctx = store.open(repo.clone("offline"));
  const away = `${repo.remote}.gone`;
  renameSync(repo.remote, away);
  try {
    assert.ok(store.poll(ctx, { maxAgeMs: 0 }).error);
    const t = readTip(ctx.key);
    assert.equal(store.poll(ctx, { maxAgeMs: 5000 }).at, t.at);
    writeFileSync(path.join(repoDir(ctx.key), "tip.json"), JSON.stringify({ ...t, at: Date.now() - 10_000 }));
    assert.equal(store.poll(ctx, { maxAgeMs: 5000 }).at, readTip(ctx.key).at, "10 s later not yet");
    assert.ok(Date.now() - readTip(ctx.key).at >= 9000);
    writeFileSync(path.join(repoDir(ctx.key), "tip.json"), JSON.stringify({ ...t, at: Date.now() - 40_000 }));
    store.poll(ctx, { maxAgeMs: 5000 });
    assert.ok(Date.now() - readTip(ctx.key).at < 9000, "40 s later it looked");
  } finally {
    renameSync(away, repo.remote);
  }
  writeTip(ctx.key, { tip: store.tip(ctx) });
  assert.equal(store.poll(ctx, { maxAgeMs: 5000 }).error, undefined);
});

test("a commit whose date makes no sense doesn't stop the log", () => {
  const ctx = store.open(a);
  const at = store.read(ctx);
  const tree = sh(["rev-parse", `${at.tip}^{tree}`], a);
  const bad = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], { cwd: a, encoding: "utf8", input: `tree ${tree}\nparent ${at.tip}\nauthor x <x> soon +0000\ncommitter x <x> soon +0000\n\nby hand\n` }).stdout.trim();
  assert.match(bad, /^[0-9a-f]{40}$/);
  const list = store.history(ctx, bad, { limit: 2 });
  assert.equal(list[0].subject, "by hand");
  assert.equal(list.length, 2);
});

test("poll still looks when the clock was set back", () => {
  const ctx = store.open(a);
  const realTip = store.tip(ctx);
  const future = Date.now() + 3_600_000;
  writeFileSync(path.join(repoDir(ctx.key), "tip.json"), JSON.stringify({ tip: "0".repeat(40), since: future, at: future }));
  const got = store.poll(ctx, { maxAgeMs: 60_000 });
  assert.equal(got.tip, realTip);
  assert.ok(Date.now() - got.at >= 0 && Date.now() - got.at < 10_000);
});

test("write counts time spent waiting for its lock in budgetMs", async () => {
  const r = makeRepo();
  try {
    const dir = r.clone("locked");
    const ctx = store.open(dir);
    store.write(ctx, () => put({ next: "1\n" }));
    const slow = path.join(r.dir, "slow-recv.mjs");
    const pidFile = path.join(r.dir, "slow-recv.pid");
    writeFileSync(slow, `import { writeFileSync } from "node:fs";\nimport { spawn } from "node:child_process";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconst t = setTimeout(() => { const c = spawn("git", ["receive-pack", ...process.argv.slice(2)], { stdio: "inherit" }); c.on("exit", (x) => process.exit(x ?? 1)); }, 1500);\nprocess.stdin.resume();\nprocess.stdin.on("end", () => { clearTimeout(t); process.exit(0); });\nprocess.stdin.on("error", () => { clearTimeout(t); process.exit(0); });\n`);
    sh(["config", "remote.origin.receivepack", `"${process.execPath.replaceAll("\\", "/")}" "${slow.replaceAll("\\", "/")}"`], dir);
    // Hold the write lock in a child for 900 ms while write() has a 1400 ms budget:
    // after waiting 900 ms for the lock, only ~500 ms remain, so the 1500 ms push must not get a fresh 1400 ms budget.
    const lock = path.join(repoDir(ctx.key), "write.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, "999999 held");
    const release = spawn(process.execPath, ["-e", `import { rmSync } from "node:fs"; setTimeout(() => rmSync(${JSON.stringify(lock)}, { force: true }), 900);`], { stdio: "ignore" });
    const at = Date.now();
    try {
      assert.throws(() => store.write(ctx, () => put({ next: "2\n" }), { budgetMs: 1400 }));
      const took = Date.now() - at;
      assert.ok(took < 2000, `lock wait should count in budgetMs, took ${took} ms`);
    } finally {
      release.kill();
      await reap(pidFile);
      await new Promise((res) => setTimeout(res, 150));
    }
  } finally {
    r.cleanup();
  }
});

test("write stops before pushing when less than minPushMs remains", async () => {
  const r = makeRepo();
  try {
    const dir = r.clone("minpush");
    const ctx = store.open(dir);
    store.write(ctx, () => put({ next: "1\n" }));
    const pushed = path.join(r.dir, "pushed");
    const hook = path.join(r.remote, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\necho pushed > "${pushed.replaceAll("\\", "/")}"\nexit 0\n`);
    chmodSync(hook, 0o755);
    const lock = path.join(repoDir(ctx.key), "write.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, "999999 held");
    const release = spawn(process.execPath, ["-e", `import { rmSync } from "node:fs"; setTimeout(() => rmSync(${JSON.stringify(lock)}, { force: true }), 600);`], { stdio: "ignore" });
    try {
      assert.throws(() => store.write(ctx, () => put({ next: "2\n" }), { budgetMs: 1200, minPushMs: 900 }), (e) => e.code === 3 && /ran out of time/.test(e.message));
      assert.equal(existsSync(pushed), false, "push must not start once remaining budget is below minPushMs");
    } finally {
      release.kill();
      await new Promise((res) => setTimeout(res, 150));
    }
  } finally {
    r.cleanup();
  }
});

test("changes: what each commit did to the messages, and whose card it removed", () => {
  const r = makeRepo();
  try {
    const ctx = store.open(r.clone("changes"));
    assert.deepEqual(store.changes(ctx, null), { commits: [], truncated: false });
    const ask = inbox.format({ n: 1, kind: "ask", from: "ann", to: ["bob"], thread: 1, hop: 1, at: "2026-11-30T10:00:00.000Z", subject: "Do it", body: "x" });
    store.write(ctx, () => put({ "agents/ann.json": "{}\n", "agents/bob.json": "{}\n", "inbox/bob/new/1.md": ask }));
    store.write(ctx, () => ({ changes: new Map([["agents/ann.json", "{\"seen\":1}\n"]]), message: "ann was seen\n", by: "ann" }));
    store.write(ctx, () => ({ changes: new Map([["agents/bob.json", null], ["inbox/bob/new/1.md", null]]), message: "bob left\n", by: "bob" }));
    const tip = store.tip(ctx);
    const { commits, truncated } = store.changes(ctx, tip);
    assert.equal(truncated, false);
    assert.deepEqual(commits.map((c) => [c.subject, c.by, c.left, c.changes.map((ch) => [ch.status, ch.owner, ch.box, ch.n, ch.text === ask])]), [
      ["test", null, [], [["A", "bob", "new", 1, true]]], // "t" is no participant's name
      ["ann was seen", "ann", [], []],
      ["bob left", "bob", ["bob"], [["D", "bob", "new", 1, true]]],
    ]);
    assert.ok(commits.every((c) => c.at === new Date(c.at).toISOString()));
    const parent = sh(["rev-parse", `${tip}^`], ctx.common);
    assert.deepEqual(store.changes(ctx, tip, { after: parent }).commits, commits.slice(-1), "after: only what came since that commit");
    assert.deepEqual(store.changes(ctx, tip, { after: tip }).commits, []);
    const newest = store.changes(ctx, tip, { max: 1 });
    assert.equal(newest.truncated, true);
    assert.deepEqual(newest.commits.map((c) => c.subject), ["bob left"]);
    assert.deepEqual(store.changes(ctx, tip, { since: Date.now() + 3_600_000 }).commits, []);
  } finally {
    r.cleanup();
  }
});
