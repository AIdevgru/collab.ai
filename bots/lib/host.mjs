// The bot process: one per platform on this machine, for every repo connected to it. It holds the one
// connection to the platform, and steps each room. It ends when no room is left.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { VERSION, machine } from "./core.mjs";
import { adapter } from "./adapters.mjs";
import * as files from "./files.mjs";
import { sleep } from "./net.mjs";
import { RepoClient } from "./repo-client.mjs";
import { Room } from "./room.mjs";

const BEAT_MS = 2000;
const TICK_MS = 1000;
const FAIL_MS = [2000, 5000, 15_000, 30_000, 60_000];

// Takes tokens out of a line for the log: the platform's own, and a webhook's in an address.
const scrubber = (creds) => {
  const secrets = Object.entries(creds).filter(([k, v]) => typeof v === "string" && v.length > 7 && !["id", "tenant", "from", "installLink"].includes(k)).map(([, v]) => v);
  return (s) => secrets.reduce((t, x) => t.replaceAll(x, "***"), String(s)).replace(/(webhooks\/\d+\/)[^/?\s]+/g, "$1***").replace(/(access_token=)[^&\s]+/g, "$1***");
};

// Runs until the last room is gone, or until another process takes the platform over. Returns why:
// "busy" (one runs already), "no tokens", "empty", "replaced", "stopped", or "failed".
export async function runHost(platform, { env = process.env, signal = null, tickMs = TICK_MS, beatMs = BEAT_MS, makeChat = adapter } = {}) {
  const creds = files.creds(platform, env);
  if (!creds) return "no tokens";
  let slot = files.takeHost(platform, { version: VERSION });
  if (!slot) return "busy";
  const scrub = scrubber(creds);
  const log = (line) => files.log(platform, scrub(line));
  const stop = new AbortController();
  signal?.addEventListener("abort", () => stop.abort(), { once: true });
  const chat = makeChat(platform, creds, { env, log });
  const running = new Map(); // repo key -> { room, wake, done, stop }
  let failed = null;

  let up = false;
  const chatting = chat.start({
    signal: stop.signal,
    onMessage: (m) => { for (const r of running.values()) if (r.room.take(m)) r.wake(); },
    onUp: () => {
      up = true;
      log("connected");
      for (const r of running.values()) r.room.sweptAt = 0; // read what was missed meanwhile
    },
  }).catch((e) => {
    if (stop.signal.aborted) return;
    failed = scrub(e.message);
    log(`the connection ended for good: ${e.message}`);
    stop.abort();
  });

  // One repo: steps, a moment's sleep or a message in between, and longer after a failure.
  const open = (config) => {
    const own = new AbortController();
    const over = () => own.signal.aborted || stop.signal.aborted || room.state.ended;
    const repo = new RepoClient({ clone: config.clone, name: config.name, epoch: config.epoch });
    const room = new Room({ config, state: files.loadState(platform, config.key), chat, repo, log: (l) => log(`${config.repo ?? config.key}: ${l}`), save: (s) => files.saveState(platform, config.key, s) });
    room.save();
    const trouble = (error) => {
      room.state.error = error;
      try {
        room.save();
      } catch (e) {
        log(e.message);
      }
    };
    let fails = 0;
    let woken = false; // something came during a step: no pause after it
    let endNap = () => {};
    const nap = (ms) => new Promise((resolve) => {
      const t = setTimeout(() => endNap(), ms);
      endNap = () => {
        clearTimeout(t);
        endNap = () => {};
        resolve();
      };
      if (woken || over()) endNap();
    });
    const r = { room, rev: config.rev, stop: () => { own.abort(); endNap(); }, wake: () => { if (!fails) { woken = true; endNap(); } } };
    r.done = (async () => {
      while (!over()) {
        let wait = tickMs;
        woken = false;
        if (up) {
          try {
            await room.step();
            fails = 0;
            if (room.state.error && !room.state.ended) trouble(null);
          } catch (e) {
            if (!existsSync(config.clone)) await room.end("lost", "the folder it worked in is gone").catch((x) => log(x.message));
            else {
              log(`${config.repo ?? config.key}: ${e.stack && e.name === "TypeError" ? e.stack : e.message}`);
              trouble(scrub(e.message));
              wait = Math.max(FAIL_MS[Math.min(fails++, FAIL_MS.length - 1)], e.retryMs ?? 0);
            }
          }
        }
        await nap(wait);
      }
      // Its config was taken away: a person or an agent disconnected this repo.
      if (own.signal.aborted && !stop.signal.aborted && !room.state.ended) await room.end("stopped", "it was disconnected").catch((e) => log(e.message));
      await repo.close();
    })();
    return r;
  };

  let why = "stopped";
  stop.signal.addEventListener("abort", () => { for (const r of running.values()) r.stop(); }, { once: true });
  // Apart from everything else: a step may take long, and a process that says nothing counts as dead.
  const beating = setInterval(() => {
    try {
      if (slot.beat()) return;
      why = "replaced";
      stop.abort();
    } catch (e) {
      log(`the sign of life: ${e.message}`);
    }
  }, beatMs);
  // The repos to serve: those connected, but for the rooms that ended by themselves.
  const wants = () => files.rooms(platform).filter((c) => {
    const s = files.loadState(platform, c.key);
    return !(s?.ended && s.rev === c.rev);
  });
  try {
    log(`collab ${VERSION} starts, pid ${process.pid}`);
    let lookedAt = 0;
    while (!stop.signal.aborted) {
      if (Date.now() - lookedAt >= beatMs) {
        lookedAt = Date.now();
        const wanted = new Map(files.rooms(platform).map((c) => [c.key, c]));
        for (const [key, r] of running) {
          const c = wanted.get(key);
          r.missing = c || files.hasRoom(platform, key) ? 0 : (r.missing ?? 0) + 1;
          if (c ? c.rev === r.rev : r.missing < 2) continue; // it looks twice before it leaves
          if (c) r.room.state.ended ??= "changed"; // a new config: this room ends without a word
          r.stop();
          await r.done;
          if (!c) files.dropState(platform, key);
          running.delete(key);
        }
        for (const c of wants()) if (!running.has(c.key)) running.set(c.key, open(c));
        if ([...running.values()].every((r) => r.room.state.ended)) {
          // Give the platform up first and look once more: whoever connects a repo right now either
          // finds nobody here and starts a process, or was here before that look.
          slot.free();
          const next = wants().length ? files.takeHost(platform, { version: VERSION }) : null;
          if (!next) {
            why = "empty";
            break;
          }
          slot = next;
          continue;
        }
      }
      await sleep(Math.min(tickMs, beatMs), stop.signal);
    }
    if (failed) why = "failed";
  } catch (e) {
    why = "failed";
    failed = scrub(e.message);
    log(e.stack ?? e.message);
  } finally {
    stop.abort();
    clearInterval(beating);
    await Promise.all([...running.values()].map((r) => r.done));
    await chatting;
    if (failed) for (const r of running.values()) Object.assign(r.room.state, { ready: false, error: failed }) && r.room.save();
    log(`ends: ${why}${failed ? ` (${failed})` : ""}`);
    slot.free();
  }
  return why;
}

// Starts the bot process on its own, so that it outlives the session that asked for it. On Windows
// through Start-Process: a child of an agent's shell would keep the shell's output open, and the
// agent's tool would wait for it. It runs in a folder of its own, so that the repo's can be removed.
export function startHost(platform, { env = process.env, os = process.platform, run = spawnSync, start = spawn } = {}) {
  const args = [machine.self(), "bot", "run", platform];
  if (os === "win32") {
    const script = `$a = '"' + $env:COLLAB_LAUNCHER + '" bot run ' + $env:COLLAB_PLATFORM; Start-Process -WindowStyle Hidden -WorkingDirectory $env:COLLAB_DIR -FilePath $env:COLLAB_NODE -ArgumentList $a`;
    const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true, timeout: 20_000, env: { ...env, COLLAB_LAUNCHER: args[0], COLLAB_PLATFORM: platform, COLLAB_DIR: files.dir(platform), COLLAB_NODE: process.execPath } });
    return r.status === 0;
  }
  start(process.execPath, args, { detached: true, stdio: "ignore", env, cwd: files.dir(platform) }).unref();
  return true;
}
