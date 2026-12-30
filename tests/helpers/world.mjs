// A little world for end-to-end tests: a bare remote, a machine (a home folder of its own, so no
// test ever touches this computer's real settings), and agents that run the real CLI and hooks.
//
// Importing this file moves the process's home: hooks are installed below it.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo } from "./bare-remote.mjs";

export const BIN = fileURLToPath(new URL("../../skills/collab/bin/collab.mjs", import.meta.url));
const AGENT_VARS = /^(CLAUDE|CODEX_|GEMINI_|ANTIGRAVITY_|AGY_|OPENCODE|AI_AGENT|COLLAB_|XDG_|GH_TOKEN|GITHUB_TOKEN|DISCORD_|SLACK_|TEAMS_)/;

export const HOME = realpathSync.native(mkdtempSync(path.join(tmpdir(), "collab-home-")));
for (const k of Object.keys(process.env)) if (AGENT_VARS.test(k)) delete process.env[k];
Object.assign(process.env, { HOME, USERPROFILE: HOME, COLLAB_HOME: path.join(HOME, ".collab"), COLLAB_NO_WINDOW: "1" }); // no test opens a window on somebody's screen
process.on("exit", () => {
  try {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // a child may still hold a file; the temp folder is cleaned some day
  }
});

const { main } = await import("../../skills/collab/lib/cli.mjs");
const { run: runHook } = await import("../../skills/collab/lib/hooks.mjs");

const IDS = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", opencode: "COLLAB_OPENCODE_SESSION" };
const MARK = {
  claude: { CLAUDECODE: "1", AI_AGENT: "claude-code_2-1-332_agent" },
  gemini: { GEMINI_CLI: "1" },
  opencode: { OPENCODE: "1", AI_AGENT: "opencode" },
};

export function world() {
  const repo = makeRepo();
  const clones = new Map();
  const clone = (name) => {
    if (!clones.has(name)) clones.set(name, repo.clone(name));
    return clones.get(name);
  };

  // An agent: a session of a tool in a clone, on this machine or (machine: "b") on another one.
  // sid null: a session of a tool that gives its shell no session id. io: more for the command line's io.
  function agent(tool, sid, { dir = clone("ws"), machine = null, extraEnv = {}, io = {} } = {}) {
    const env = { ...process.env, ...MARK[tool], ...(sid && IDS[tool] ? { [IDS[tool]]: sid } : {}), ...extraEnv };
    const home = machine ? path.join(HOME, `machine-${machine}`) : process.env.COLLAB_HOME;
    const there = async (fn) => {
      const before = process.env.COLLAB_HOME;
      process.env.COLLAB_HOME = home;
      mkdirSync(home, { recursive: true });
      try {
        return await fn();
      } finally {
        process.env.COLLAB_HOME = before;
      }
    };
    const a = { tool, sid, dir, env, home, name: null, stdin: "" };
    // Runs a command and returns how it went; run() throws unless it succeeded.
    a.try = (...argv) => there(async () => {
      let out = "";
      let err = "";
      const code = await main(argv, { cwd: a.dir, env, out: (s) => { if (s) out += `${s}\n`; }, err: (s) => { err += `${s}\n`; }, stdin: () => a.stdin, ...io });
      return { code, out, err };
    });
    a.run = async (...argv) => {
      const r = await a.try(...argv);
      if (r.code !== 0) throw new Error(`collab ${argv.join(" ")} failed (${r.code}): ${r.err}${r.out}`);
      return r.out;
    };
    a.join = async (...argv) => {
      const out = await a.run("join", "--tool", tool, ...argv);
      a.name = /^You are ([a-z0-9-]+) in /.exec(out)[1];
      return out;
    };
    // A hook event, as the tool's own JSON: { stdout, stderr, code }.
    a.hook = (event, input = {}, opts = {}) => there(() => runHook(tool, event, { session_id: sid, cwd: a.dir, ...input }, { host: process.pid, ...opts }));
    a.there = there;
    const findRecord = () => {
      const want = path.resolve(a.dir).toLowerCase();
      let fallback = null;
      for (const k of readRepos(home)) {
        try {
          const file = path.join(home, "repos", k, "agents", `${a.name}.json`);
          const rec = JSON.parse(readFileSync(file, "utf8"));
          if (rec.top && path.resolve(rec.top).toLowerCase() === want) return { file, rec };
          fallback ??= { file, rec };
        } catch {
          // not in this repo
        }
      }
      return fallback;
    };
    a.record = () => findRecord()?.rec ?? null;
    a.recordFile = () => findRecord()?.file;
    return a;
  }

  // The real program, as a process of its own.
  const spawn = (args, { cwd = clone("ws"), env = process.env, input = "", timeout } = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, input, encoding: "utf8", timeout });

  return { repo, clone, agent, spawn, cleanup: repo.cleanup };
}

function readRepos(home) {
  try {
    return readdirSync(path.join(home, "repos"));
  } catch {
    return [];
  }
}

// What a hook told its agent, whatever the tool's format.
export function told(r) {
  if (r.stderr) return r.stderr;
  if (!r.stdout?.trim()) return "";
  if (!r.stdout.trim().startsWith("{")) return r.stdout;
  const j = JSON.parse(r.stdout);
  return j.reason ?? j.hookSpecificOutput?.additionalContext ?? "";
}
