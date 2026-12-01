// Every git child process goes through git(): argument arrays, no shell, stable English output,
// and a time limit, so a hung connection can't hang an agent's turn.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { CollabError, EXIT } from "./errors.mjs";

const MAX_BUFFER = 64 * 1024 * 1024;
export const LOCAL_MS = 30_000;
export const NETWORK_MS = 60_000;

// With a pinned account (git config collab.login), gh's credential helper answers with that
// account's token whichever account is active. The empty helper first clears any configured ones.
const PINNED_ARGS = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

// Variables that point git at another repository or index. A git hook sets them for its children
// (`collab` run from one must still use the repo it is in).
const REPO_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_PREFIX"];

export function git(args, { cwd, env, input, allowFail = false, token = null, timeout = LOCAL_MS, encoding = "utf8" } = {}) {
  const childEnv = { ...process.env };
  for (const k of REPO_VARS) delete childEnv[k];
  Object.assign(childEnv, env, { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" });
  if (token) childEnv.GH_TOKEN = token;
  const r = spawnSync("git", token ? [...PINNED_ARGS, ...args] : args, {
    cwd,
    env: childEnv,
    input: typeof input === "string" ? Buffer.from(input) : input,
    shell: false,
    encoding,
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    timeout,
    killSignal: "SIGKILL",
  });
  const timedOut = r.error?.code === "ETIMEDOUT";
  if (r.error && !timedOut) throw new CollabError(EXIT.ENV, `could not run git: ${r.error.message}`, { args, cwd });
  const res = { code: timedOut ? 124 : r.status ?? 1, stdout: r.stdout ?? "", stderr: timedOut ? `git ${args[0]} took longer than ${Math.round(timeout / 1000)} s` : String(r.stderr ?? ""), timedOut };
  if (res.code !== 0 && !allowFail) {
    const first = res.stderr.trim().split(/\r?\n/)[0] || `exit ${res.code}`;
    throw new CollabError(EXIT.ENV, `git ${args[0]} failed: ${first}`, { args, cwd, ...res });
  }
  return res;
}

// Both paths absolute, in their long real form: Windows can name one folder two ways (RUNNER~1),
// and the common dir is a key in the session records.
export function longPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

// { common, top } for the clone cwd is in. Worktrees of one clone share `common`; top is null in a
// bare repository.
export function locate(cwd) {
  const r = git(["rev-parse", "--path-format=absolute", "--git-common-dir", "--is-bare-repository"], { cwd, allowFail: true });
  if (r.code !== 0) throw new CollabError(EXIT.ENV, "run collab inside a clone of the repository", { stderr: r.stderr.trim() });
  const [common, bare] = r.stdout.trim().split(/\r?\n/);
  const top = bare === "true" ? null : git(["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, allowFail: true }).stdout.trim();
  return { common: longPath(common), top: top ? longPath(top) : null };
}

// "owner/name" from a GitHub remote URL, or null when the URL isn't a GitHub repo.
export function parseGithubUrl(url) {
  const u = String(url ?? "").trim();
  const m =
    u.match(/^(?:https?|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) ||
    u.match(/^ssh:\/\/(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) ||
    u.match(/^(?:[^@/:]+@)?github\.com:\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}


// One spelling for every text in the inbox: "\n" line ends, no BOM, exactly one final "\n".
export function normText(s) {
  let t = String(s ?? "");
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  t = t.replace(/\r\n?/g, "\n");
  // A loop, not /\n+$/: that regex is quadratic on a long run of newlines in untrusted text.
  let end = t.length;
  while (end > 0 && t[end - 1] === "\n") end--;
  return end ? `${t.slice(0, end)}\n` : "";
}
