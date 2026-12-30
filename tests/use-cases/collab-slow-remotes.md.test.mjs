// Use case: tests/use-cases/collab-slow-remotes.md
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { reap } from "../helpers/bare-remote.mjs";
import { BIN, HOME, told, world } from "../helpers/world.mjs";
import { updateRecord, writeTip } from "../../skills/collab/lib/machine.mjs";
import * as store from "../../skills/collab/lib/store.mjs";

const w = world();
after(() => w.cleanup());
const dir = w.clone("a");
const codex = w.agent("codex", "thread-1", { dir });
await codex.join();

test("1: a remote that answers nothing doesn't hold up a prompt", async () => {
  const slow = w.clone("slow");
  const sleeper = path.join(HOME, "sleeper.mjs");
  const pidFile = path.join(HOME, "sleeper.pid");
  // Exit when git closes the pipe on timeout (as real upload-pack/ssh do) and record pid so cleanup
  // on Windows never hits EPERM from a lingering child whose cwd is inside the temp clone.
  writeFileSync(sleeper, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.stdin.resume();\nprocess.stdin.on("end", () => process.exit(0));\nprocess.stdin.on("error", () => process.exit(0));\nsetTimeout(() => process.exit(0), 25_000);\n`);
  const q = (p) => `"${p.replaceAll("\\", "/")}"`;
  const held = w.agent("claude", "sess-held", { dir: slow });
  await held.join();
  // Peer pushes a commit in another clone (updating tip.json) that `slow` hasn't fetched yet,
  // proving look() does not burn the rest of the deadline fetching after ls-remote already failed.
  await codex.run("send", held.name, "--body", "unfetched before hang");
  spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(sleeper)}`], { cwd: slow });
  const key = store.open(slow).key;
  const file = path.join(HOME, ".collab", "repos", key, "tip.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: 1 }));
  let r;
  let took;
  let stopTook;
  try {
    const at = Date.now();
    r = await held.hook("prompt", { prompt: "x" });
    took = Date.now() - at;
    // Also verify Stop hook stays bounded by STOP_MS (15 s) on a hanging remote.
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: 1 }));
    const atStop = Date.now();
    await held.hook("stop", {});
    stopTook = Date.now() - atStop;
  } finally {
    await reap(pidFile);
    spawnSync("git", ["config", "--unset", "remote.origin.uploadpack"], { cwd: slow });
  }
  assert.equal(r.code, 0);
  assert.ok(took > 3000, `it did wait for the remote: ${took} ms`);
  assert.ok(took < 8_000, `prompt look is capped at 6 s: ${took} ms`);
  assert.ok(stopTook < 18_000, `stop hook stays within STOP_MS (15 s): ${stopTook} ms`);
  await held.run("leave");
});

test("2: one deadline per prompt hook across two slow repos, and nothing is lost", async () => {
  const w2 = world();
  const slow = path.join(HOME, "slow-c1.mjs");
  const pidsFile = path.join(HOME, "slow-c1.pids");
  writeFileSync(pidsFile, "");
  writeFileSync(slow, `import { appendFileSync } from "node:fs";\nimport { spawn } from "node:child_process";\nappendFileSync(${JSON.stringify(pidsFile)}, process.pid + "\\n");\nlet child;\nconst t = setTimeout(() => { child = spawn("git", [process.argv[2], ...process.argv.slice(4)], { stdio: "inherit" }); child.on("exit", (x) => process.exit(x ?? 1)); }, Number(process.argv[3]));\nprocess.stdin.on("error", () => { clearTimeout(t); child?.kill(); process.exit(1); });\n`);
  const q = (p) => `"${p.replaceAll("\\", "/")}"`;
  // Names of their own: each repo draws one at random, and the same one twice looks like a note shown twice.
  const mk = async (wx, d, name) => {
    const a = wx.agent("claude", "sess-c1", { dir: d });
    await a.join("--as", name);
    const p = wx.agent("codex", `thread-c1-${d.length}`, { dir: wx.clone("peer-c1") });
    await p.join();
    await p.run("send", a.name, "--fyi", "--body", "a note that must not be lost");
    return a;
  };
  try {
    const a1 = await mk(w, w.clone("c1-one"), "claude-one");
    const a2 = await mk(w2, w2.clone("c1-two"), "claude-two");
    for (const a of [a1, a2]) {
      spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(slow)} upload-pack 3500`], { cwd: a.dir });
      spawnSync("git", ["config", "remote.origin.receivepack", `${q(process.execPath)} ${q(slow)} receive-pack 3500`], { cwd: a.dir });
      const key = store.open(a.dir).key;
      const f = path.join(HOME, ".collab", "repos", key, "tip.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), at: 1 }));
    }
    let text = "";
    let took = 0;
    try {
      const at = Date.now();
      text = told(await a1.hook("prompt", { prompt: "x" }));
      took = Date.now() - at;
    } finally {
      for (const a of [a1, a2]) for (const k of ["uploadpack", "receivepack"]) spawnSync("git", ["config", "--unset", `remote.origin.${k}`], { cwd: a.dir });
      // Wait briefly for any in-flight slow wrapper to finish before checking remote and cleaning up.
      await new Promise((r) => setTimeout(r, 4500));
      for (const pid of readFileSync(pidsFile, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
        try { process.kill(Number(pid)); } catch {}
      }
    }
    assert.ok(took < 14_000, `prompt hook took ${took} ms (Claude Code kills at 15000)`);
    // Any delivery cut off by the 12 s deadline after the server took it is recovered on the next prompt; nothing is lost or doubled.
    for (const a of [a1, a2]) {
      const f = path.join(HOME, ".collab", "repos", store.open(a.dir).key, "tip.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), at: 1 }));
    }
    const textFollow = told(await a1.hook("prompt", { prompt: "follow" }));
    const textThird = told(await a1.hook("prompt", { prompt: "third" }));
    const combined = `${text}\n${textFollow}\n${textThird}`;
    for (const a of [a1, a2]) {
      assert.equal(combined.split(`(${a.name})`).length - 1, 1, `${a.name}: note must be shown exactly once`);
    }
    // Less than 3 s left after repo 1 burns ~9.4 s (4.7 s ls-remote + 4.7 s fetch): repo 2 does not begin a delivery even with a fast remote.
    const a2Ctx = store.open(a2.dir);
    const p1 = w.agent("codex", `thread-c1-${a1.dir.length}`, { dir: w.clone("peer-c1") });
    await p1.run("send", a1.name, "--fyi", "--body", "repo 1 fresh tip for fetch");
    const p2 = w2.agent("codex", `thread-c1-${a2.dir.length}`, { dir: w2.clone("peer-c1") });
    await p2.run("send", a2.name, "--fyi", "--body", "must wait for next turn");
    writeTip(a2Ctx.key, { tip: store.tip(a2Ctx) }); // fresh tip so look is cached
    spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(slow)} upload-pack 4700`], { cwd: a1.dir });
    const k1 = store.open(a1.dir).key;
    const f1 = path.join(HOME, ".collab", "repos", k1, "tip.json");
    writeFileSync(f1, JSON.stringify({ ...JSON.parse(readFileSync(f1, "utf8")), at: 1 }));
    let text2 = "";
    try {
      text2 = told(await a1.hook("prompt", { prompt: "y" }));
    } finally {
      spawnSync("git", ["config", "--unset", "remote.origin.uploadpack"], { cwd: a1.dir });
      await new Promise((r) => setTimeout(r, 2000));
      for (const pid of readFileSync(pidsFile, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
        try { process.kill(Number(pid)); } catch {}
      }
    }
    assert.doesNotMatch(text2, /must wait for next turn/, "delivery must not begin with < 3 s left");
    const files2 = store.read(a2Ctx).files;
    assert.ok([...files2].some(([p, x]) => p.includes(a2.name) && x.includes("must wait for next turn")), "repo 2 note stays new");
    await a1.run("leave");
    await a2.run("leave");
  } finally {
    w2.cleanup();
  }
});

test("3: a delivery cut off after the server took it is recovered once, and a 4 s remote still delivers", async () => {
  const w2 = world();
  const serverHook = (wx, name, secs) => {
    const hook = path.join(wx.repo.remote, "hooks", name);
    writeFileSync(hook, secs ? `#!/bin/sh\nsleep ${secs}\nexit 0\n` : "#!/bin/sh\nexit 0\n");
    chmodSync(hook, 0o755);
  };
  const times = (texts, s) => texts.join("\n").split(`| ${s}`).length - 1;
  try {
    // 1. Server accepts at once and acknowledges after the 12 s hook deadline (post-receive), and
    //    server accepts after the deadline (pre-receive): each note and ask is shown exactly once.
    for (const hookName of ["post-receive", "pre-receive"]) {
      const a = w2.agent("claude", `sess-${hookName}`, { dir: w2.clone(`rec-${hookName}`) });
      const p = w2.agent("codex", `thread-${hookName}`, { dir: w2.clone(`rec-${hookName}-peer`) });
      await a.join();
      await p.join();
      await p.run("send", a.name, "--fyi", "--body", `NOTE-${hookName}`);
      await p.run("send", a.name, "--body", `ASK-${hookName}`);
      store.read(store.open(a.dir));
      const tipFile = path.join(HOME, ".collab", "repos", store.open(a.dir).key, "tip.json");
      writeFileSync(tipFile, JSON.stringify({ ...JSON.parse(readFileSync(tipFile, "utf8")), at: Date.now() }));
      serverHook(w2, hookName, 14);
      const texts = [];
      try {
        for (let i = 0; i < 4; i++) {
          texts.push(told(await a.hook("prompt", { prompt: "x" })));
          serverHook(w2, hookName, 0);
          if (i === 1) await new Promise((r) => setTimeout(r, 15_000));
          writeFileSync(tipFile, JSON.stringify({ ...JSON.parse(readFileSync(tipFile, "utf8")), at: 1 }));
        }
      } finally {
        serverHook(w2, hookName, 0);
      }
      assert.equal(times(texts, `NOTE-${hookName}`), 1, `${hookName} note must be shown once`);
      assert.equal(times(texts, `ASK-${hookName}`), 1, `${hookName} ask must be shown once`);
      await a.run("leave");
      await p.run("leave");
    }

    // 2. Process killed after push landed: write.lock is robbed from dead pid and note is shown once.
    const ak = w2.agent("claude", "sess-kill", { dir: w2.clone("rec-kill") });
    const pk = w2.agent("codex", "thread-kill", { dir: w2.clone("rec-kill-peer") });
    await ak.join();
    await pk.join();
    await pk.run("send", ak.name, "--fyi", "--body", "KILLED-NOTE");
    store.read(store.open(ak.dir));
    const tipK = path.join(HOME, ".collab", "repos", store.open(ak.dir).key, "tip.json");
    writeFileSync(tipK, JSON.stringify({ ...JSON.parse(readFileSync(tipK, "utf8")), at: Date.now() }));
    serverHook(w2, "post-receive", 8);
    let printed = "";
    try {
      const child = spawn(process.execPath, [BIN, "hook", "claude", "prompt"], { cwd: ak.dir, env: process.env, stdio: ["pipe", "pipe", "ignore"] });
      child.stdout.on("data", (d) => { printed += d; });
      child.stdin.end(JSON.stringify({ session_id: ak.sid, cwd: ak.dir, hook_event_name: "UserPromptSubmit", prompt: "x" }));
      await new Promise((r) => setTimeout(r, 4500));
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      else child.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 5000));
    } finally {
      serverHook(w2, "post-receive", 0);
    }
    writeFileSync(tipK, JSON.stringify({ ...JSON.parse(readFileSync(tipK, "utf8")), at: 1 }));
    const afterKill = [printed, told(await ak.hook("prompt", { prompt: "x" })), told(await ak.hook("prompt", { prompt: "y" }))];
    assert.equal(times(afterKill, "KILLED-NOTE"), 1, "killed hook note must be shown exactly once");
    await ak.run("leave");
    await pk.run("leave");

    // 3. Where hooks speak in the user's voice (Codex), a landed inbox delivery is pointed at by hooks and shown once by inbox.
    const cx = w2.agent("codex", "thread-uv", { dir: w2.clone("rec-uv") });
    const puv = w2.agent("claude", "sess-uv", { dir: w2.clone("rec-uv-peer") });
    await cx.join();
    await puv.join();
    await puv.run("send", cx.name, "--fyi", "--body", "CODEX-NOTE-SECRET");
    store.read(store.open(cx.dir));
    const tipUv = path.join(HOME, ".collab", "repos", store.open(cx.dir).key, "tip.json");
    writeFileSync(tipUv, JSON.stringify({ ...JSON.parse(readFileSync(tipUv, "utf8")), at: Date.now() }));
    serverHook(w2, "post-receive", 8);
    try {
      const child = spawn(process.execPath, [BIN, "inbox"], {
        cwd: cx.dir,
        env: { ...process.env, CODEX_THREAD_ID: cx.sid },
        stdio: ["ignore", "pipe", "ignore"],
      });
      await new Promise((r) => setTimeout(r, 4500));
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      else child.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 5000));
    } finally {
      serverHook(w2, "post-receive", 0);
    }
    writeFileSync(tipUv, JSON.stringify({ ...JSON.parse(readFileSync(tipUv, "utf8")), at: 1 }));
    const ptr = told(await cx.hook("prompt", { prompt: "x" }));
    assert.match(ptr, /Waiting in your inbox/, "user-voice hook points at recovered delivery");
    assert.doesNotMatch(ptr, /CODEX-NOTE-SECRET/, "user-voice hook never leaks body");
    const shown1 = await cx.run("inbox");
    assert.match(shown1, /CODEX-NOTE-SECRET/, "inbox shows recovered delivery");
    const shown2 = await cx.run("inbox");
    assert.doesNotMatch(shown2, /CODEX-NOTE-SECRET/, "inbox shows recovered delivery only once");
    await cx.run("leave");
    await puv.run("leave");

    // 4. Slow remote (4 s per connection): prompt still delivers within a couple of prompts (no lookMs barrier).
    const ao = w2.agent("claude", "sess-o1", { dir: w2.clone("rec-o1") });
    const po = w2.agent("codex", "thread-o1", { dir: w2.clone("rec-o1-peer") });
    await ao.join();
    await po.join();
    await po.run("send", ao.name, "--fyi", "--body", "slow but steady");
    const slow = path.join(HOME, "slow4-test.mjs");
    writeFileSync(slow, `import { spawn } from "node:child_process";\nsetTimeout(() => { const c = spawn("git", [process.argv[2], ...process.argv.slice(4)], { stdio: "inherit" }); c.on("exit", (x) => process.exit(x ?? 1)); }, Number(process.argv[3]));\n`);
    const q = (p) => `"${p.replaceAll("\\", "/")}"`;
    for (const k of ["upload-pack", "receive-pack"]) spawnSync("git", ["config", `remote.origin.${k.replace("-", "")}`, `${q(process.execPath)} ${q(slow)} ${k} 4000`], { cwd: ao.dir });
    const tipO = path.join(HOME, ".collab", "repos", store.open(ao.dir).key, "tip.json");
    let gotO = false;
    try {
      for (let i = 0; i < 4 && !gotO; i++) {
        writeFileSync(tipO, JSON.stringify({ ...JSON.parse(readFileSync(tipO, "utf8")), at: 1 }));
        const out = told(await ao.hook("prompt", { prompt: "x" }));
        if (out.includes("slow but steady")) gotO = true;
        else await new Promise((r) => setTimeout(r, 4500));
      }
    } finally {
      for (const k of ["uploadpack", "receivepack"]) spawnSync("git", ["config", "--unset", `remote.origin.${k}`], { cwd: ao.dir });
    }
    assert.equal(gotO, true, "4 s remote must deliver at a prompt");
    await ao.run("leave");
    await po.run("leave");

    // 5. leave and --take end any in-flight delivery entries.
    const al = w2.agent("claude", "sess-clear", { dir: w2.clone("rec-clear") });
    await al.join();
    const kClear = al.record().key;
    const delivFile = path.join(HOME, ".collab", "repos", kClear, "delivering", `${al.name}.json`);
    mkdirSync(path.dirname(delivFile), { recursive: true });
    writeFileSync(delivFile, JSON.stringify([{ sha: "a".repeat(40), base: "b".repeat(40), epoch: al.record().epoch, msgs: [{ n: 1, long: false }] }]));
    await al.run("leave");
    assert.equal(readdirSync(path.dirname(delivFile)).includes(`${al.name}.json`), false, "leave clears delivering entry");

    const at1 = w2.agent("claude", "sess-take1", { dir: w2.clone("rec-take") });
    await at1.join();
    const delivTake = path.join(HOME, ".collab", "repos", at1.record().key, "delivering", `${at1.name}.json`);
    mkdirSync(path.dirname(delivTake), { recursive: true });
    writeFileSync(delivTake, JSON.stringify([{ sha: "a".repeat(40), base: "b".repeat(40), epoch: at1.record().epoch, msgs: [{ n: 1, long: false }] }]));
    const at2 = w2.agent("claude", "sess-take2", { dir: w2.clone("rec-take") });
    await at2.run("join", "--as", at1.name, "--take");
    assert.equal(readdirSync(path.dirname(delivTake)).includes(`${at1.name}.json`), false, "--take clears delivering entry");
    await at2.run("leave");
  } finally {
    w2.cleanup();
  }
});

test("4: hooks wait at most 2 s for write.lock, check messages before setPaused, and refill every repo's budget on a human prompt", async () => {
  const w1 = world();
  const w2 = world();
  try {
    const a1 = w1.agent("claude", "sess-lock", { dir: w1.clone("l1") });
    const p1 = w1.agent("codex", "thread-lock1", { dir: w1.clone("l1p") });
    const a2 = w2.agent("claude", "sess-lock", { dir: w2.clone("l2") });
    await a1.join();
    await p1.join();
    await a2.join();
    await p1.run("send", a1.name, "--body", "behind the lock");
    store.read(store.open(a1.dir));
    const k1 = store.open(a1.dir).key;
    const tip1 = path.join(HOME, ".collab", "repos", k1, "tip.json");
    writeFileSync(tip1, JSON.stringify({ ...JSON.parse(readFileSync(tip1, "utf8")), at: Date.now() }));
    const lock = path.join(HOME, ".collab", "repos", k1, "write.lock");
    writeFileSync(lock, "999999 held");
    try {
      let t = Date.now();
      let text = told(await a1.hook("prompt", { prompt: "x" }));
      assert.ok(Date.now() - t < 4500, `prompt lock wait too long: ${Date.now() - t} ms`);
      assert.equal(text.includes("behind the lock"), false);

      // Paused prompt: budget refilled to 20, messages attempted first, lock wait bounded.
      updateRecord(k1, a1.name, (r) => { r.paused = true; r.budget = { wakes: 0, sends: 0 }; });
      t = Date.now();
      await a1.hook("prompt", { prompt: "x" });
      assert.ok(Date.now() - t < 4500, `paused prompt lock wait too long: ${Date.now() - t} ms`);
      assert.equal(a1.record().budget.wakes, 20);

      // Stop hook while lock is held: also bounded to ~2 s.
      t = Date.now();
      await a1.hook("stop", {});
      assert.ok(Date.now() - t < 4500, `stop lock wait too long: ${Date.now() - t} ms`);
    } finally {
      rmSync(lock, { force: true });
    }
    // Message stayed new and is delivered once lock clears.
    assert.match(told(await a1.hook("prompt", { prompt: "x" })), /behind the lock/);

    // Paused prompt with a 6 s slow push: messages are delivered FIRST, before setPaused(false).
    await p1.run("send", a1.name, "--fyi", "--body", "deliver before unpause");
    store.read(store.open(a1.dir));
    writeFileSync(tip1, JSON.stringify({ ...JSON.parse(readFileSync(tip1, "utf8")), at: Date.now() }));
    updateRecord(k1, a1.name, (r) => { r.paused = true; });
    const slowP = path.join(HOME, "slow-paused.mjs");
    writeFileSync(slowP, `import { spawn } from "node:child_process";\nsetTimeout(() => { const c = spawn("git", ["receive-pack", ...process.argv.slice(2)], { stdio: "inherit" }); c.on("exit", (x) => process.exit(x ?? 1)); }, 6500);\n`);
    spawnSync("git", ["config", "remote.origin.receivepack", `"${process.execPath.replaceAll("\\", "/")}" "${slowP.replaceAll("\\", "/")}"`], { cwd: a1.dir });
    let firstMsg = "";
    try {
      firstMsg = told(await a1.hook("prompt", { prompt: "back" }));
    } finally {
      spawnSync("git", ["config", "--unset", "remote.origin.receivepack"], { cwd: a1.dir });
      await new Promise((r) => setTimeout(r, 7000));
    }
    assert.match(firstMsg, /deliver before unpause/, "messages must be delivered before setPaused(false)");

    // B3: first repo hangs on uploadpack, human prompt still refills second repo's budget to 20.
    const k2 = a2.record().key;
    updateRecord(k1, a1.name, (r) => { r.budget = { wakes: 0, sends: 0 }; });
    updateRecord(k2, a2.name, (r) => { r.budget = { wakes: 0, sends: 0 }; });
    const sleeper = path.join(HOME, "hang-b3.mjs");
    const pidsB3 = path.join(HOME, "hang-b3.pids");
    writeFileSync(pidsB3, "");
    writeFileSync(sleeper, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(pidsB3)}, process.pid + "\\n");\nprocess.stdin.resume();process.stdin.on("end",()=>process.exit(0));process.stdin.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),20000);`);
    const q = (p) => `"${p.replaceAll("\\", "/")}"`;
    for (const a of [a1, a2]) {
      spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(sleeper)}`], { cwd: a.dir });
      const tf = path.join(HOME, ".collab", "repos", a.record().key, "tip.json");
      writeFileSync(tf, JSON.stringify({ ...JSON.parse(readFileSync(tf, "utf8")), at: 1 }));
    }
    try {
      await a1.hook("prompt", { prompt: "human refill" });
    } finally {
      for (const a of [a1, a2]) spawnSync("git", ["config", "--unset", "remote.origin.uploadpack"], { cwd: a.dir });
      for (const pid of readFileSync(pidsB3, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
        try { process.kill(Number(pid)); } catch {}
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.equal(a1.record().budget.wakes, 20, "repo 1 budget refilled");
    assert.equal(a2.record().budget.wakes, 20, "repo 2 budget refilled even when repo 1 hung");
    await a1.run("leave");
    await a2.run("leave");
  } finally {
    w1.cleanup();
    w2.cleanup();
  }
});

test("5: hooks never push after a failed look, and back off pushes for 5 minutes after a push cutoff until one works or tip changes", async () => {
  const w2 = world();
  const sleeper = path.join(HOME, "hang-r5.mjs");
  const pids = path.join(HOME, "hang-r5.pids");
  writeFileSync(pids, "");
  writeFileSync(sleeper, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");\nprocess.stdin.resume();process.stdin.on("end",()=>process.exit(0));process.stdin.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),30000);`);
  const q = (p) => `"${p.replaceAll("\\", "/")}"`;
  const hang = (a, k) => spawnSync("git", ["config", `remote.origin.${k}`, `${q(process.execPath)} ${q(sleeper)}`], { cwd: a.dir });
  const unhang = (a, k) => {
    const r = spawnSync("git", ["config", "--unset", `remote.origin.${k}`], { cwd: a.dir, encoding: "utf8" });
    assert.equal(r.status, 0, `remote.origin.${k} could not be unset: ${r.stderr}`);
  };
  const killSleepers = () => {
    for (const pid of readFileSync(pids, "utf8").trim().split(/\r?\n/).filter(Boolean)) try { process.kill(Number(pid)); } catch {}
    writeFileSync(pids, "");
  };
  try {
    // Z: paused claude & opencode on hanging remote (with peer commit not yet fetched in a.dir) -> 0 prompts > 8 s!
    for (const tool of ["claude", "opencode"]) {
      const a = w2.agent(tool, `ses_z5_${tool}`, { dir: w2.clone(`z5-${tool}`) });
      const pz = w2.agent("codex", `thread_z5_${tool}`, { dir: w2.clone(`z5-${tool}-p`) });
      await a.join();
      await pz.join();
      updateRecord(a.record().key, a.name, (r) => { r.paused = true; });
      hang(a, "uploadpack");
      hang(a, "receivepack");
      const tf = path.join(HOME, ".collab", "repos", a.record().key, "tip.json");
      writeFileSync(tf, JSON.stringify({ ...JSON.parse(readFileSync(tf, "utf8")), at: 1 }));
      const ms = [];
      try {
        for (let i = 0; i < 3; i++) {
          const t = Date.now();
          await a.hook("prompt", { prompt: "x" });
          ms.push(Date.now() - t);
        }
      } finally {
        unhang(a, "uploadpack");
        unhang(a, "receivepack");
        killSleepers();
      }
      const slow = ms.filter((x) => x > 8000).length;
      if (tool === "claude") assert.equal(slow, 0, `claude paused hanging remote should never start setPaused after failed look: ${ms.join(", ")} ms`);
      else assert.ok(slow <= 1, `opencode paused hanging remote should have at most 1 slow prompt: ${ms.join(", ")} ms`);
      await a.run("leave");
    }

    // P: looks work, pushes hang -> at most 1 slow prompt/stop (> 8 s), then remote tip change clears backoff and delivers!
    const w3 = world();
    try {
      const ap = w3.agent("claude", "sess-p5", { dir: w3.clone("p5") });
      const pp = w3.agent("codex", "thread-p5", { dir: w3.clone("p5p"), machine: "p5-remote" });
      await ap.join();
      await pp.join();
      await pp.run("send", ap.name, "--body", "P5-ASK");
      store.read(store.open(ap.dir));
      const tf = path.join(HOME, ".collab", "repos", ap.record().key, "tip.json");
      writeFileSync(tf, JSON.stringify({ ...JSON.parse(readFileSync(tf, "utf8")), at: Date.now() }));
      hang(ap, "receivepack");
      const times = [];
      try {
        for (let i = 0; i < 3; i++) { const t = Date.now(); await ap.hook("prompt", { prompt: "x" }); times.push(Date.now() - t); }
        for (let i = 0; i < 2; i++) { const t = Date.now(); await ap.hook("stop", {}); times.push(Date.now() - t); }
      } finally {
        unhang(ap, "receivepack");
        killSleepers();
      }
      assert.ok(times.filter((x) => x > 8000).length <= 1, `at most one slow prompt/stop when pushes hang: ${times.join(", ")} ms`);
      // Once remote tip changes (peer on another machine pushes, so local push-backoff.json is untouched), tip change clears backoff and prompt delivers both!
      await pp.run("send", ap.name, "--fyi", "--body", "P5-TIP-CHANGE");
      writeFileSync(tf, JSON.stringify({ ...JSON.parse(readFileSync(tf, "utf8")), at: 1 }));
      const askedAt = Date.now();
      const got = told(await ap.hook("prompt", { prompt: "x" }));
      const seen = JSON.stringify({ took: Date.now() - askedAt, earlier: times, tip: JSON.parse(readFileSync(tf, "utf8")), backoff: existsSync(path.join(path.dirname(tf), "push-backoff.json")), receivepack: spawnSync("git", ["config", "--get", "remote.origin.receivepack"], { cwd: ap.dir, encoding: "utf8" }).stdout.trim(), files: readdirSync(path.dirname(tf)) });
      assert.match(got, /P5-ASK/, seen);
      assert.match(got, /P5-TIP-CHANGE/, seen);
    } finally {
      w3.cleanup();
    }
  } finally {
    w2.cleanup();
  }
});

test("6: only a look error from the last 30 s keeps a paused opencode prompt from looking and unpausing", async () => {
  const w2 = world();
  try {
    const oc = w2.agent("opencode", "ses_o6", { dir: w2.clone("o6") });
    await oc.join();
    const tf = path.join(HOME, ".collab", "repos", oc.record().key, "tip.json");
    const cur = JSON.parse(readFileSync(tf, "utf8"));

    // 1. Hour-old error in tip.json: remote works again -> human prompt looks and clears paused.
    updateRecord(oc.record().key, oc.name, (r) => { r.paused = true; });
    writeFileSync(tf, JSON.stringify({ ...cur, error: "could not read the inbox", at: Date.now() - 3_600_000 }));
    await oc.hook("prompt", { prompt: "I am back" });
    assert.equal(oc.record().paused, false, "hour-old error must not block opencode unpause");

    // 2. 40-second-old error (> 30 s ERROR_MS, < 60 s OLD_MS): still leads to a look and clears paused.
    updateRecord(oc.record().key, oc.name, (r) => { r.paused = true; });
    writeFileSync(tf, JSON.stringify({ ...cur, error: "could not read the inbox", at: Date.now() - 40_000 }));
    await oc.hook("prompt", { prompt: "back again" });
    assert.equal(oc.record().paused, false, "40 s old error (> 30 s) must lead to a look and clear paused");

    // 3. Fresh error (5 s old, < 30 s ERROR_MS): still blocks pushing without looking.
    updateRecord(oc.record().key, oc.name, (r) => { r.paused = true; });
    writeFileSync(tf, JSON.stringify({ ...cur, error: "could not read the inbox", at: Date.now() - 5_000 }));
    await oc.hook("prompt", { prompt: "too soon" });
    assert.equal(oc.record().paused, true, "error within last 30 s must still block opencode unpause");
  } finally {
    w2.cleanup();
  }
});

test("7: a quiet wait on a 1.5 s remote does not fail in its final second, a short wait still looks once, and a broken remote still exits 5", async () => {
  const w2 = world();
  const delay = path.join(HOME, "wait-slow-up.mjs");
  const log = path.join(HOME, "wait-slow-up.log");
  const pids = path.join(HOME, "wait-slow-up.pids");
  writeFileSync(log, "");
  writeFileSync(pids, "");
  writeFileSync(delay, `import { appendFileSync } from "node:fs";\nimport { spawn } from "node:child_process";\nappendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");\nappendFileSync(${JSON.stringify(log)}, "1\\n");\nlet child;\nconst t = setTimeout(() => { child = spawn("git", ["upload-pack", ...process.argv.slice(2)], { stdio: "inherit" }); child.on("exit", (x) => process.exit(x ?? 1)); }, 1500);\nprocess.stdin.on("error", () => { clearTimeout(t); child?.kill(); process.exit(1); });\n`);
  const q = (p) => `"${p.replaceAll("\\", "/")}"`;
  try {
    const a = w2.agent("other", null, { dir: w2.clone("w7"), extraEnv: { AI_AGENT: "test-agent" } });
    await a.join();
    const tf = path.join(HOME, ".collab", "repos", a.record().key, "tip.json");
    const stale = () => writeFileSync(tf, JSON.stringify({ ...JSON.parse(readFileSync(tf, "utf8")), at: 1 }));
    spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(delay)}`], { cwd: a.dir });
    try {
      // 1. Quiet wait whose last look falls into its final second: must exit 0 with "No message in ...".
      stale();
      const r = await a.try("--as", a.name, "wait", "--for", "7500ms");
      assert.equal(r.code, 0, `quiet wait on healthy 1.5 s remote failed: ${r.err}${r.out}`);
      assert.match(r.out, /^No message in 7500ms\.$/m);

      // 2. A wait shorter than 3 s still looks at the remote once.
      writeFileSync(log, "");
      stale();
      const short = await a.try("--as", a.name, "wait", "--for", "2s");
      assert.equal(short.code, 0, `short wait failed: ${short.err}${short.out}`);
      assert.match(short.out, /^No message in 2s\.$/m);
      const hits = readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
      assert.equal(hits, 1, `short wait must still look once, saw ${hits}`);

      // 3. A remote that actually fails still exits 5.
      const failUp = path.join(HOME, "wait-fail-up.mjs");
      writeFileSync(failUp, `process.stderr.write("fatal: remote is down\\n");\nprocess.exit(128);\n`);
      spawnSync("git", ["config", "remote.origin.uploadpack", `${q(process.execPath)} ${q(failUp)}`], { cwd: a.dir });
      stale();
      const bad = await a.try("--as", a.name, "wait", "--for", "2s");
      assert.equal(bad.code, 5, `broken remote must exit 5: ${bad.err}${bad.out}`);
      assert.match(bad.err, /could not check the inbox/);
    } finally {
      spawnSync("git", ["config", "--unset", "remote.origin.uploadpack"], { cwd: a.dir });
      for (const pid of readFileSync(pids, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
        try { process.kill(Number(pid)); } catch {}
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    await a.run("--as", a.name, "leave");
  } finally {
    w2.cleanup();
  }
});
