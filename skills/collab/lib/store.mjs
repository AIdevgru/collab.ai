// The inbox lives on one ref of the repo's remote, refs/collab/inbox. Its tree is what is true now,
// its history is the archive. A write is a commit on the tip, built in a temporary index (the
// working tree, HEAD and the real index are never touched) and pushed with a lease on that tip: a
// compare-and-swap. Whoever loses the race reads the new tip and applies the change again.
//
// Nothing here trusts local state. The mirror ref only spares a fetch from sending the whole
// history again, and the tip cache (machine.mjs) only spares a look at the remote: the push has the
// last word. So agents that share a clone, or a machine, can't get in each other's way.

import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { iso } from "./clock.mjs";
import { CollabError, EXIT } from "./errors.mjs";
import { NETWORK_MS, git, locate, normText, parseGithubUrl } from "./git.mjs";
import { line1 } from "./text.mjs";
import { clearPushBackoff, pause, pollLock, readTip, repoKey, withLock, writeLock, writePushBackoff, writeTip } from "./machine.mjs";

export const REF = "refs/collab/inbox";
export const MIRROR = "refs/collab-cache/inbox";
// The layout this version reads and writes. A newer one is left alone.
export const FORMAT = 1;
// Not an address under users.noreply.github.com: GitHub would show some stranger as the author.
const EMAIL = "collab@noreply.invalid";
const NETWORK_RETRIES = 3;
export const ERROR_MS = 30_000; // after a look that failed, the next one waits this long
const MAX_BLOB = 256 * 1024;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// What the inbox reads from the tree; anything else on the ref is left alone.
const OURS = /^(?:agents\/[^/]+\.json|inbox\/[^/]+\/(?:new|open)\/\d+\.md|tasks\/[0-9a-f-]{36}\.md|settings\.json|next|format|README\.md)$/;

// The token of the account this clone is pinned to (git config collab.login), or null: then git
// uses its own credentials. GH_TOKEN and GITHUB_TOKEN would override --user, so they are dropped.
function pinnedToken(login) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(login ?? "")) return null;
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GH|GITHUB)_TOKEN$/i.test(k)) delete env[k];
  const r = spawnSync("gh", ["auth", "token", "--user", login], { env, encoding: "utf8", shell: false, windowsHide: true, timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

// The clone at cwd. Every later git call runs in its git directory, so a listener goes on working
// when the worktree it was started in is removed.
export function open(cwd) {
  const { common, top } = locate(cwd);
  const r = git(["config", "-z", "--get-regexp", "^(collab\\.(remote|login)|user\\.name|core\\.sshcommand|remote\\..*\\.(url|pushurl))$"], { cwd: common, allowFail: true });
  // Of a setting given twice git uses the last (the clone's, not the user's); of a remote's URLs it
  // reads from the first.
  const cfg = {};
  for (const rec of r.stdout.split("\0").filter(Boolean)) {
    const nl = rec.indexOf("\n");
    const key = rec.slice(0, nl);
    if (nl > 0 && !(key.startsWith("remote.") && key in cfg)) cfg[key] = rec.slice(nl + 1);
  }
  const remote = cfg["collab.remote"] ?? "origin";
  if (remote.startsWith("-")) throw new CollabError(EXIT.ENV, `invalid collab.remote "${remote}"`);
  const url = cfg[`remote.${remote}.url`];
  if (!url) throw new CollabError(EXIT.ENV, `this clone has no remote called "${remote}". collab keeps the inbox on it; to use another remote: git config collab.remote <name>`);
  const ctx = { common, top, remote, url, key: repoKey(url), repo: parseGithubUrl(url), pushTo: cfg[`remote.${remote}.pushurl`] ? url : remote, login: cfg["collab.login"] ?? "", userName: cfg["user.name"] ?? "" };
  // A background listener has nobody to ask: ssh must fail rather than wait for a passphrase.
  ctx.env = process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || cfg["core.sshcommand"] ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  let token;
  ctx.forgetToken = () => { token = undefined; };
  Object.defineProperty(ctx, "token", { get: () => (token === undefined ? (token = pinnedToken(ctx.login)) : token) });
  return ctx;
}

const run = (ctx, args, opts = {}) => git(args, { cwd: ctx.common, ...opts });

function net(ctx, args, { timeout = NETWORK_MS, ...opts } = {}) {
  const r = git(args, { cwd: ctx.common, token: ctx.token, timeout, allowFail: true, env: ctx.env, ...opts });
  if (r.code !== 0) ctx.forgetToken(); // it may have been replaced: ask gh again next time
  return r;
}

const NETWORK_RE = /could not resolve|unable to access|connection|timed? ?out|took longer|early EOF|remote end hung up|RPC failed|reset by peer|temporarily unavailable|internal server error/i;
const isNetwork = (r) => r.timedOut || NETWORK_RE.test(r.stderr);

function remoteError(ctx, what, r) {
  const lines = r.stderr.trim().split(/\r?\n/);
  const line = lines.find((l) => /fatal|error|rejected|denied|remote:/i.test(l)) ?? lines[0] ?? "";
  return new CollabError(EXIT.ENV, `could not ${what} the inbox on ${ctx.repo ?? ctx.remote}: ${line || `git exit ${r.code}`}`, { stderr: r.stderr.trim(), code: r.code, network: isNetwork(r) });
}

// ---------------------------------------------------------------------------
// Reading

// The commit refs/heads/<branch> points at on the remote, or null when the branch isn't there.
export function branchHead(ctx, branch, { timeout } = {}) {
  const ref = `refs/heads/${branch}`;
  const r = net(ctx, ["ls-remote", "--", ctx.remote, ref], { timeout });
  if (r.code !== 0) throw remoteError(ctx, "read", r);
  for (const line of r.stdout.split(/\r?\n/)) {
    const [oid, name] = line.split("\t");
    if (name === ref && OID_RE.test(oid)) return oid;
  }
  return null;
}

// A branch's name that may be printed, also in a command somebody copies. Git allows more (";", "$", "`"), and
// whoever may push could put a command of their own into the one an agent is told to run.
export const PLAIN_BRANCH = /^[A-Za-z0-9_][\w./+@#=-]{0,199}$/;

// The branches on the remote with one of these texts (UUIDs, in small letters) in their names:
// [{ branch, head }]. The names are as they came: print only plain ones.
export function branchesWith(ctx, needles, { timeout } = {}) {
  const r = net(ctx, ["ls-remote", "--heads", "--", ctx.remote, ...needles.flatMap((n) => [`*${n}*`, `*${n.toUpperCase()}*`])], { timeout });
  if (r.code !== 0) throw remoteError(ctx, "read", r);
  return r.stdout.split(/\r?\n/).map((l) => /^([0-9a-f]+)\trefs\/heads\/(.+)$/.exec(l)).filter((m) => m && OID_RE.test(m[1])).map((m) => ({ branch: m[2], head: m[1] }));
}

// When the newest commits of these branches ([{ branch, head }]) were made: Map(head -> ISO text),
// without those that can't be found out. One fetch gets all that this clone doesn't have. No ref and
// no file of the clone changes: git would move origin/<branch> along, which somebody's push
// --force-with-lease goes by, but for --refmap.
const MAX_FETCH = 100; // branches in one fetch: a command line has an end
export function commitTimes(ctx, list, { timeout } = {}) {
  const out = new Map();
  const read = (heads) => {
    if (!heads.length) return;
    // Not git show or git log: what they print depends on the user's settings (log.showSignature).
    const buf = run(ctx, ["cat-file", "--batch"], { input: heads.map((h) => `${h}\n`).join(""), encoding: "buffer", allowFail: true, env: { GIT_NO_LAZY_FETCH: "1" } }).stdout;
    for (let at = 0; at < buf.length;) {
      const nl = buf.indexOf(10, at);
      if (nl < 0) return;
      const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(buf.subarray(at, nl).toString("utf8"));
      at = nl + 1;
      if (!m) continue; // "<head> missing"
      const head = buf.subarray(at, at + Number(m[3])).toString("utf8").split("\n\n", 1)[0];
      const s = Number(/^committer .* (\d{1,11}) [+-]\d{4}$/m.exec(head)?.[1]);
      if (m[2] === "commit" && s > 0) out.set(m[1], new Date(s * 1000).toISOString());
      at += Number(m[3]) + 1;
    }
  };
  read([...new Set(list.map((b) => b.head))]);
  // A name that isn't UTF-8 can't be asked for, and would spoil the fetch for the others.
  const missing = list.filter((b) => !out.has(b.head) && !b.branch.includes("\ufffd")).slice(0, MAX_FETCH);
  if (!missing.length || (timeout !== undefined && timeout < 500)) return out;
  net(ctx, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", ctx.remote, ...new Set(missing.map((b) => `refs/heads/${b.branch}`))], { timeout });
  read([...new Set(missing.map((b) => b.head))]);
  return out;
}

// What is checked out where the command runs: { branch, upstream, head }, each null when there is none.
// upstream: the name of the branch on this remote that it is pushed to.
export function checkedOut(ctx) {
  const ask = (...args) => {
    const r = ctx.top ? git(args, { cwd: ctx.top, allowFail: true }) : null;
    return r?.code === 0 ? r.stdout.trim() || null : null;
  };
  const up = ask("rev-parse", "--symbolic-full-name", "@{upstream}");
  const own = `refs/remotes/${ctx.remote}/`;
  return { branch: ask("symbolic-ref", "--short", "-q", "HEAD"), upstream: up?.startsWith(own) ? up.slice(own.length) : null, head: ask("rev-parse", "HEAD") };
}

// The commit refs/collab/inbox points at on the remote, or null when there is none yet.
export function tip(ctx, { timeout } = {}) {
  const since = Date.now();
  const r = net(ctx, ["ls-remote", "--", ctx.remote, REF], { timeout });
  if (r.code !== 0) throw remoteError(ctx, "read", r);
  let sha = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    const [oid, ref] = line.split("\t");
    if (ref === REF && OID_RE.test(oid)) sha = oid;
  }
  if (Date.now() >= since) writeTip(ctx.key, { tip: sha }, since);
  return sha;
}

// The newest known tip. The sessions on this machine share one look at the remote per maxAgeMs:
// whoever finds the last one too old takes the lock and looks, the others use what is there.
// Returns { tip, at, error }: the old tip and an error when the remote can't be reached.
export function poll(ctx, { maxAgeMs, timeout } = {}) {
  const fresh = () => {
    const t = readTip(ctx.key);
    const age = t ? Date.now() - t.at : -1;
    return t && age >= 0 && age < (t.error ? Math.max(maxAgeMs, ERROR_MS) : maxAgeMs) ? t : null;
  };
  const known = fresh();
  if (known) return known;
  if (timeout !== undefined && timeout < 500) return readTip(ctx.key) ?? { tip: null, at: 0 };
  const got = withLock(pollLock(ctx.key), () => {
    if (!fresh()) {
      try {
        tip(ctx, { timeout });
      } catch (e) {
        const was = readTip(ctx.key);
        writeTip(ctx.key, { tip: was?.tip ?? null, error: e.message }, was?.since ?? 0);
      }
    }
    return readTip(ctx.key);
  }, { waitMs: 0, staleMs: 90_000 });
  return got ?? readTip(ctx.key) ?? { tip: null, at: 0 };
}

// Best effort: another agent in this clone may hold the ref's lock, and the next command repairs it.
const setMirror = (ctx, sha) => {
  try {
    run(ctx, ["update-ref", MIRROR, sha], { allowFail: true });
  } catch {
    // best effort after a push that already succeeded
  }
};

function fetchInbox(ctx, { timeout } = {}) {
  const r = net(ctx, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", ctx.remote, REF], { timeout });
  if (r.code !== 0) throw remoteError(ctx, "fetch", r);
}

// { path: text } of the inbox files at a commit, or null when this clone doesn't have all of it:
// never fetched, or another agent's fetch is still writing it. The tree is written by anyone who
// can push, so files that aren't ours and files too big to be ours are skipped.
function load(ctx, sha) {
  const files = new Map();
  if (!sha) return files;
  const want = [];
  const ls = run(ctx, ["ls-tree", "-r", "-z", "-l", `${sha}^{tree}`], { allowFail: true });
  if (ls.code !== 0) return null;
  for (const rec of ls.stdout.split("\0")) {
    const m = /^100644 blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(rec);
    if (m && OURS.test(m[3]) && Number(m[2]) <= MAX_BLOB) want.push({ oid: m[1], path: m[3] });
  }
  if (!want.length) return files;
  const buf = run(ctx, ["cat-file", "--batch"], { input: want.map((w) => `${w.oid}\n`).join(""), encoding: "buffer" }).stdout;
  let at = 0;
  for (const { path } of want) {
    const nl = buf.indexOf(10, at);
    const m = nl < 0 ? null : /^[0-9a-f]+ blob (\d+)$/.exec(buf.subarray(at, nl).toString("utf8"));
    if (!m) return null;
    const size = Number(m[1]);
    files.set(path, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    at = nl + 1 + size + 1;
  }
  return files;
}

// The inbox as it is on the remote now: { tip, files }.
export function read(ctx, { timeout, ...opts } = {}) {
  const end = timeout !== undefined ? Date.now() + timeout : null;
  const rem = () => (end === null ? undefined : Math.max(0, end - Date.now()));
  const sha = tip(ctx, { ...opts, timeout: rem() });
  return readAt(ctx, sha, { ...opts, timeout: rem() });
}

// The inbox at a tip poll() found, fetching it when this clone doesn't have it.
export function readAt(ctx, sha, { timeout, ...opts } = {}) {
  const end = timeout !== undefined ? Date.now() + timeout : null;
  const rem = () => (end === null ? undefined : Math.max(0, end - Date.now()));
  let files = load(ctx, sha);
  for (let i = 0; !files && i < 3; i++) {
    const left = rem();
    if (left !== undefined && left < 500) break;
    if (i) pause(Math.min(150, left ?? 150));
    const left2 = rem();
    if (left2 !== undefined && left2 < 500) break;
    fetchInbox(ctx, { ...opts, timeout: left2 });
    files = load(ctx, sha);
    if (files) setMirror(ctx, sha);
  }
  if (!files) throw new CollabError(EXIT.CONTENTION, "the inbox changed while it was being read; run the command again", { network: true });
  return { tip: sha, files };
}

// The inbox for somebody who only looks: { tip, files, offline }. When the remote doesn't answer it is
// what this machine saw last, and offline says why; an error when that is nothing.
export function latest(ctx, { maxAgeMs = 0 } = {}) {
  const t = poll(ctx, { maxAgeMs });
  let offline = t.error ?? null;
  if (t.tip && !t.error) {
    try {
      return { ...readAt(ctx, t.tip), offline };
    } catch (e) {
      if (!(e instanceof CollabError) || e.fatal) throw e;
      offline = e.message;
    }
  }
  const files = t.tip ? readLocal(ctx, t.tip) : null;
  if (!files && offline) throw new CollabError(EXIT.ENV, `could not read the inbox: ${offline}`);
  return { tip: files ? t.tip : null, files: files ?? new Map(), offline };
}

// The inbox at the newest tip this machine knows, when this clone has it: no network.
export function readKnown(ctx) {
  const sha = readTip(ctx.key)?.tip ?? null;
  const files = sha ? load(ctx, sha) : null;
  return files ? { tip: sha, files } : null;
}

// The inbox files at a commit already in this clone: no network.
export const readLocal = (ctx, sha) => load(ctx, sha);

// ---------------------------------------------------------------------------
// Writing

function commit(ctx, base, { changes, message, by }) {
  const tmp = join(ctx.common, `collab-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(tmp);
  try {
    const texts = [...changes].filter(([, t]) => t !== null);
    texts.forEach(([, t], i) => writeFileSync(join(tmp, String(i)), normText(t)));
    const oids = texts.length
      ? git([`--git-dir=${ctx.common}`, "hash-object", "-w", "--no-filters", "--stdin-paths"], { cwd: tmp, input: texts.map((_, i) => `${i}\n`).join("") }).stdout.trim().split(/\r?\n/)
      : [];
    const zero = "0".repeat(base?.length ?? 40);
    const gone = [...changes].filter(([, t]) => t === null).map(([p]) => `0 ${zero}\t${p}\n`);
    const info = gone.concat(texts.map(([p], i) => `100644 ${oids[i]}\t${p}\n`));
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    if (base) run(ctx, ["read-tree", base], { env });
    run(ctx, ["update-index", "--add", "--index-info"], { env, input: info.join("") });
    const tree = run(ctx, ["write-tree"], { env }).stdout.trim();
    const when = iso();
    const name = `collab (${by})`;
    const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: EMAIL, GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: EMAIL, GIT_COMMITTER_DATE: when };
    return run(ctx, ["commit-tree", tree, ...(base ? ["-p", base] : []), "-F", "-"], { env: who, input: normText(message) }).stdout.trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

// "ok", "race" (someone else moved the ref first), "network", or "error".
export function classifyPush(r) {
  const line = r.stdout.split(/\r?\n/).find((l) => /^[ +\-*=!]\t/.test(l) && l.split("\t")[1]?.endsWith(`:${REF}`));
  if (line?.startsWith("!")) {
    if (/declined|denied|protected|prohibited/i.test(line)) return "error";
    if (/stale info|fetch first|non-fast-forward|cannot lock ref|failed to update ref|already exists|incorrect old value|\[rejected\]/i.test(line)) return "race";
    return isNetwork(r) ? "network" : "error";
  }
  if (r.code === 0 && line) return "ok";
  return isNetwork(r) ? "network" : "error";
}

function push(ctx, sha, base, { timeout } = {}) {
  // --no-verify: a repo's pre-push hook must not run its test suite for a message.
  const r = net(ctx, ["-c", "push.gpgSign=false", "push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${REF}:${base ?? ""}`, ctx.pushTo, `${sha}:${REF}`], { timeout });
  return { ...r, outcome: classifyPush(r) };
}

// Is commit part of the inbox's history at sha? A push can land although the client saw an error.
export function landed(ctx, commitSha, sha) {
  if (!sha || !commitSha) return false;
  if (run(ctx, ["cat-file", "-e", `${commitSha}^{commit}`], { allowFail: true }).code !== 0) return false;
  if (run(ctx, ["cat-file", "-e", `${sha}^{commit}`], { allowFail: true }).code !== 0) return false;
  const r = run(ctx, ["merge-base", "--is-ancestor", commitSha, sha], { allowFail: true });
  if (r.code > 1) throw remoteError(ctx, "read", { ...r, stderr: `connection: ${r.stderr}` });
  return r.code === 0;
}

const major = (files) => parseInt(files.get("format") ?? "", 10) || FORMAT;

// Applies mutate(files, tip) to the newest inbox until its push wins. mutate returns
// { changes: Map(path -> text, or null to delete), message, by, result }; with no changes nothing
// is written and result is returned. It may run several times, each time on newer files, so it must
// not keep anything between runs.
//
// It starts from the newest tip this machine knows, without asking the remote: the push says whether
// that was still the newest. What mutate refuses on such files, or finds nothing to do on, it is
// asked again on fresh ones, so nobody is told "no such participant" because of an old copy. One
// writer per repo and machine at a time: the others would only lose the race to it.
export function write(ctx, mutate, { budgetMs = 60_000, minPushMs = 0, lockWaitMs = budgetMs, fresh = false, onBeforePush = null, onPushDone = null, recordPushCutOff = false } = {}) {
  const deadline = Date.now() + budgetMs;
  const held = withLock(writeLock(ctx.key), () => ({ value: writeLocked(ctx, mutate, deadline, { minPushMs, fresh, onBeforePush, onPushDone, recordPushCutOff }) }), { waitMs: Math.max(0, Math.min(budgetMs, lockWaitMs)), staleMs: 150_000 });
  if (!held) throw new CollabError(EXIT.CONTENTION, "another session on this machine is writing to the inbox; run the command again", { lockBusy: true });
  return held.value;
}

function writeLocked(ctx, mutate, deadline, { minPushMs = 0, fresh = false, onBeforePush = null, onPushDone = null, recordPushCutOff = false } = {}) {
  const rem = () => deadline - Date.now();
  const timeout = () => {
    const left = rem();
    if (left <= 0) throw new CollabError(EXIT.CONTENTION, "the inbox write ran out of time; run the command again", { network: true });
    return Math.min(NETWORK_MS, left);
  };
  let fails = 0;
  let races = 0;
  let sent = null; // our commit, when its push ended in a network error
  let activeSha = null;
  let known = fresh ? null : readKnown(ctx);
  let pushCutOff = false;
  let pushBase = null;
  let pushSpent = 0;
  try {
    for (;;) {
      try {
        const guess = known !== null;
        const at = known ?? read(ctx, { timeout: timeout() });
        known = null;
        if (sent) {
          if (landed(ctx, sent.sha, at.tip)) {
            clearPushBackoff(ctx.key);
            setMirror(ctx, at.tip);
            onPushDone?.(sent.sha, "ok");
            activeSha = null;
            return sent.result;
          }
          onPushDone?.(sent.sha, at.tip !== sent.base ? "refused" : "uncertain");
          activeSha = null;
          sent = null;
        }
        if (major(at.files) > FORMAT) throw new CollabError(EXIT.UNSUPPORTED, `this repo's inbox was written by a newer collab (format ${major(at.files)}). Update collab, then try again.`);
        let next;
        try {
          next = mutate(at.files, at.tip);
        } catch (e) {
          if (guess && e instanceof CollabError) continue;
          throw e;
        }
        if (!next.changes.size) {
          if (guess) continue;
          return next.result;
        }
        if (minPushMs && rem() < minPushMs) throw new CollabError(EXIT.CONTENTION, "the inbox write ran out of time; run the command again");
        const sha = commit(ctx, at.tip, next);
        onBeforePush?.({ sha, base: at.tip, result: next.result });
        activeSha = sha;
        const pushAt = Date.now();
        const r = push(ctx, sha, at.tip, { timeout: timeout() });
        if (r.outcome === "ok") {
          clearPushBackoff(ctx.key);
          setMirror(ctx, sha);
          writeTip(ctx.key, { tip: sha });
          onPushDone?.(sha, "ok");
          activeSha = null;
          return next.result;
        }
        if (r.outcome === "network") {
          if (r.timedOut) {
            pushCutOff = true;
            pushBase = at.tip ?? null;
            pushSpent += Date.now() - pushAt;
          }
          sent = { sha, base: at.tip, result: next.result };
          throw remoteError(ctx, "write to", r);
        }
        onPushDone?.(sha, "refused");
        activeSha = null;
        if (r.outcome === "error") throw Object.assign(remoteError(ctx, "write to", r), { fatal: true });
        races += 1;
        const wait = Math.round((60 + Math.random() * 340) * Math.min(races, 6));
        if (rem() <= wait || (minPushMs && rem() - wait < minPushMs)) throw new CollabError(EXIT.CONTENTION, `the inbox was busy: lost ${races} races writing to it; run the command again`, { races });
        pause(wait);
      } catch (e) {
        if (!(e instanceof CollabError) || e.fatal || !e.details?.network) {
          if (recordPushCutOff && pushCutOff && pushSpent >= 4500) writePushBackoff(ctx.key, pushBase);
          throw e;
        }
        fails += 1;
        const wait = Math.round((60 + Math.random() * 340) * Math.min(fails * 2, 6));
        if (fails > NETWORK_RETRIES || rem() <= wait) {
          if (recordPushCutOff && pushCutOff && pushSpent >= 4500) writePushBackoff(ctx.key, pushBase);
          throw e;
        }
        pause(wait);
      }
    }
  } finally {
    if (activeSha) onPushDone?.(activeSha, "uncertain");
  }
}

// ---------------------------------------------------------------------------
// The archive

const SEP = "\x1f";
const END = "\x1e";

// Newest first: [{ sha, at, by, subject }] of the newest commits, or of those with one trailer
// line ("Collab-Thread: 12").
export function history(ctx, sha, { limit = 20, trailer = null } = {}) {
  if (!sha) return [];
  const escaped = trailer ? trailer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
  const filter = trailer ? ["-E", `--grep=^${escaped}$`] : [];
  const out = run(ctx, ["log", sha, ...filter, `--format=%H${SEP}%cI${SEP}%an${SEP}%s${SEP}%(trailers:only,unfold)${END}`, "-n", String(trailer ? Math.max(limit, 200) : limit)]).stdout;
  const list = [];
  for (const rec of out.split(END)) {
    const [h, date, by, subject, trailers] = rec.replace(/^\s+/, "").split(SEP);
    if (!h || trailers === undefined) continue;
    if (trailer && !trailers.split(/\r?\n/).includes(trailer)) continue;
    list.push({ sha: h, at: Number.isNaN(Date.parse(date)) ? "" : new Date(date).toISOString(), by, subject });
  }
  return list.slice(0, limit);
}

// The tasks that ended since then (ms, null for all), newest first: [{ id, title, how: "done" or
// "dropped", who, at }].
export function endedTasks(ctx, sha, { since = null, max = 1000 } = {}) {
  if (!sha) return [];
  const args = ["log", sha, "-E", "--grep=^Collab-Task-End: ", `--format=%cI${SEP}%s${SEP}%(trailers:key=Collab-Task,valueonly,separator=%x20)${SEP}%(trailers:key=Collab-Task-Title,valueonly,unfold,separator=%x20)${END}`, "-n", String(max)];
  if (since !== null) args.push(`--since=${new Date(since).toISOString()}`);
  return run(ctx, args).stdout.split(END).map((rec) => {
    const [date, subject = "", id = "", title = ""] = rec.trim().split(SEP);
    const m = /^task [0-9a-f]{8} (done|dropped) by ([a-z][a-z0-9-]{1,30}): (.*)$/.exec(subject);
    return m && !Number.isNaN(Date.parse(date)) && /^[0-9a-f-]{36}$/.test(id.trim()) ? { id: id.trim(), title: line1(title) || m[3], how: m[1], who: m[2], at: new Date(date).toISOString() } : null;
  }).filter(Boolean);
}

// The UUID of the newest task that ended and starts with this, or null.
export function endedTask(ctx, sha, start) {
  if (!sha || !/^[0-9a-f][0-9a-f-]{3,35}$/.test(start)) return null;
  const out = run(ctx, ["log", sha, "-E", `--grep=^Collab-Task: ${start}`, "--format=%(trailers:key=Collab-Task,valueonly)", "-n", "1"]).stdout;
  return out.split(/\r?\n/).find((l) => l.startsWith(start)) ?? null;
}

// The text a file last had before it was taken away, or null.
export function lastText(ctx, sha, path) {
  const gone = run(ctx, ["log", sha, "--diff-filter=D", "--no-renames", "--format=%H", "-n", "1", "--", path]).stdout.trim();
  if (!gone) return null;
  const r = run(ctx, ["cat-file", "blob", `${gone}^:${path}`], { allowFail: true });
  return r.code === 0 && r.stdout.length <= MAX_BLOB ? r.stdout : null;
}

// What the commits up to sha did to the message files, oldest first: [{ at, by, subject, left,
// changes: [{ status: "A" | "D", owner, box, n, text }] }], each with the text of the file it added
// or removed, and in left the participants whose cards it removed. Only commits since `since` (ms; null for all), and at most `max` of them: `truncated`
// says that older ones were left out. With after, only the commits since that one, which must be part
// of the history (landed). Local only: readAt fetched the history with the tip.
const MSG_PATH = /^inbox\/([a-z][a-z0-9-]{1,30})\/(new|open)\/([1-9]\d{0,15})\.md$/;
const CARD_PATH = /^agents\/([a-z][a-z0-9-]{1,30})\.json$/;
const RAW = /^:\d{6} \d{6} ([0-9a-f]+) ([0-9a-f]+) ([AD])\t(.+)$/;
export function changes(ctx, sha, { since = null, after = null, max = 10_000 } = {}) {
  if (!sha) return { commits: [], truncated: false };
  const args = ["log", sha, "--raw", "--no-abbrev", "--no-renames", `--format=${END}%cI${SEP}%an${SEP}%s`, "-n", String(max + 1)];
  if (after) args.splice(2, 0, `^${after}`);
  if (since !== null) args.push(`--since=${new Date(since).toISOString()}`);
  const out = run(ctx, [...args, "--", "inbox", "agents"]).stdout;
  const commits = [];
  const want = new Map();
  for (const rec of out.split(END).slice(1)) {
    const [head, ...lines] = rec.split(/\r?\n/);
    const [date, author, subject = ""] = head.split(SEP);
    const at = Number.isNaN(Date.parse(date)) ? "" : new Date(date).toISOString();
    const c = { at, by: /^collab \(([a-z][a-z0-9-]{1,30})\)$/.exec(author ?? "")?.[1] ?? null, subject, left: [], changes: [] };
    for (const line of lines) {
      const r = RAW.exec(line);
      if (!r) continue;
      const card = r[3] === "D" && CARD_PATH.exec(r[4]);
      if (card) c.left.push(card[1]);
      const p = MSG_PATH.exec(r[4]);
      if (!p) continue;
      const oid = r[3] === "A" ? r[2] : r[1];
      const ch = { status: r[3], owner: p[1], box: p[2], n: Number(p[3]), oid, text: null };
      c.changes.push(ch);
      want.set(oid, null);
    }
    commits.push(c);
  }
  const truncated = commits.length > max;
  if (truncated) commits.length = max;
  if (want.size) {
    const oids = [...want.keys()];
    const buf = run(ctx, ["cat-file", "--batch"], { input: oids.map((o) => `${o}\n`).join(""), encoding: "buffer" }).stdout;
    let at = 0;
    for (const oid of oids) {
      const nl = buf.indexOf(10, at);
      if (nl < 0) break;
      const m = /^[0-9a-f]+ blob (\d+)$/.exec(buf.subarray(at, nl).toString("utf8"));
      if (!m) { at = nl + 1; continue; } // "<oid> missing"
      const size = Number(m[1]);
      if (size <= MAX_BLOB) want.set(oid, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
      at = nl + 1 + size + 1;
    }
    for (const c of commits) for (const ch of c.changes) ch.text = want.get(ch.oid) ?? null;
  }
  return { commits: commits.reverse(), truncated };
}

// Can anyone read this repo? An anonymous ls-remote answers, without any API. Null when unknown.
export function isPublic(ctx) {
  if (!ctx.repo) return null;
  const env = { GIT_ASKPASS: "echo", SSH_ASKPASS: "echo", GH_TOKEN: "", GITHUB_TOKEN: "" };
  const r = git(["-c", "credential.helper=", "-c", "http.extraHeader=", "ls-remote", `https://github.com/${ctx.repo}.git`, "HEAD"], { cwd: ctx.common, env, allowFail: true, timeout: 15_000 });
  if (r.code === 0) return true;
  return r.timedOut || /could not resolve|connection/i.test(r.stderr) ? null : false;
}
