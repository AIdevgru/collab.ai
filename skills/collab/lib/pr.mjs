// PR and issue references, the supported-PR check, the marked-block splice (dashboard and plan
// blocks) and the CI filter probe.

import { CollabError, EXIT } from "./errors.mjs";
import { lsFiles, showFile } from "./git.mjs";

// ---------------------------------------------------------------------------
// PR references

const URL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const SHORT_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const NUM_RE = /^#?(\d+)$/;

// Accepts https://github.com/o/r/pull/42 (with any /files, ?query or #anchor), o/r#42, #42 and 42.
export function parsePrRef(arg, defaultRepo) {
  const s = String(arg ?? "").trim();
  const usage = "Use a PR URL (https://github.com/owner/repo/pull/42), owner/repo#42, #42 or 42.";
  let m = URL_RE.exec(s) ?? SHORT_RE.exec(s);
  if (m) return { repo: `${m[1]}/${m[2]}`, number: toNumber(m[3], s, usage) };
  m = NUM_RE.exec(s);
  if (m) {
    if (!defaultRepo) {
      throw new CollabError(EXIT.PRECONDITION, `"${s}" names no repo and none could be worked out from origin. ${usage}`);
    }
    return { repo: defaultRepo, number: toNumber(m[1], s, usage) };
  }
  throw new CollabError(EXIT.PRECONDITION, `not a PR reference: "${s}". ${usage}`);
}

function toNumber(digits, s, usage, noun = "PR") {
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n <= 0) throw new CollabError(EXIT.PRECONDITION, `not a${noun === "issue" ? "n" : ""} ${noun} number: "${s}". ${usage}`);
  return n;
}

const ISSUE_URL_RE = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/i;

// Accepts https://github.com/o/r/issues/57 (or /pull/57, with any /files, ?query or #anchor),
// o/r#57, #57 and 57. GitHub shares one number space between issues and PRs.
export function parseIssueRef(arg, defaultRepo) {
  const s = String(arg ?? "").trim();
  const usage = "Use an issue URL (https://github.com/owner/repo/issues/57), owner/repo#57, #57 or 57.";
  let m = ISSUE_URL_RE.exec(s) ?? SHORT_RE.exec(s);
  if (m) return { repo: `${m[1]}/${m[2]}`, number: toNumber(m[3], s, usage, "issue") };
  m = NUM_RE.exec(s);
  if (m) {
    if (!defaultRepo) {
      throw new CollabError(EXIT.PRECONDITION, `"${s}" names no repo and none could be worked out from origin. ${usage}`);
    }
    return { repo: defaultRepo, number: toNumber(m[1], s, usage, "issue") };
  }
  throw new CollabError(EXIT.PRECONDITION, `not an issue reference: "${s}". ${usage}`);
}

// ---------------------------------------------------------------------------
// Supported PRs (exit 4 otherwise)

export function checkSupported(pr, repoInfo) {
  const label = pr?.number ? `PR #${pr.number}` : "This PR";
  const state = String(pr?.state ?? "").toUpperCase();
  if (pr?.isCrossRepository) {
    throw new CollabError(
      EXIT.UNSUPPORTED,
      `${label} comes from a fork. collab needs the head branch in this repo: push the branch here, open a new PR from it, and run collab on that PR.`,
      { reason: "fork" },
    );
  }
  if (pr?.merged || state === "MERGED") {
    throw new CollabError(EXIT.UNSUPPORTED, `${label} is already merged. Open a new PR for further work and run collab on that one.`, { reason: "merged" });
  }
  if (state === "CLOSED") {
    throw new CollabError(EXIT.UNSUPPORTED, `${label} is closed. Reopen it on GitHub, then run the command again.`, { reason: "closed" });
  }
  // A task's sub-PR (head collab/pr-<n>/t<k>) belongs to the collab on PR #n; a second collab on it
  // would only confuse everyone.
  const sub = /^collab\/pr-(\d+)\/t(\d+)$/.exec(String(pr?.headRef ?? ""));
  if (sub) {
    throw new CollabError(
      EXIT.UNSUPPORTED,
      `${label} is the sub-PR for task T${sub[2]} of the collab on PR #${sub[1]}. Join that PR instead: collab join ${sub[1]}`,
      { reason: "sub-pr", mainPr: Number(sub[1]) },
    );
  }
  const def = repoInfo?.defaultBranch;
  if (def && pr?.headRef === def) {
    throw new CollabError(
      EXIT.UNSUPPORTED,
      `${label} uses the default branch (${def}) as its head. Create a feature branch, open a PR from it into ${def}, and run collab on that PR.`,
      { reason: "default-head" },
    );
  }
  return true;
}

// ---------------------------------------------------------------------------
// Marked blocks: <!-- collab:<name>:start seq=N at=… --> … <!-- collab:<name>:end -->
// The PR dashboard is the block named "dashboard"; a plan issue holds "plan-status" and "plan-doc".

export const MARK_START = /<!-- collab:dashboard:start seq=(\d+)(?: at=([^ ]+))? -->/;
export const MARK_END = "<!-- collab:dashboard:end -->";

const BLOCK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const markerCache = new Map([["dashboard", { start: MARK_START, end: MARK_END, prefix: "<!-- collab:dashboard:" }]]);

// The start regex, end marker and the prefix a block may not hold, for one block name.
function markersFor(name = "dashboard") {
  const hit = markerCache.get(name);
  if (hit) return hit;
  if (typeof name !== "string" || !BLOCK_NAME_RE.test(name)) throw new Error(`not a collab block name: "${name}"`);
  const m = {
    start: new RegExp(`<!-- collab:${name}:start seq=(\\d+)(?: at=([^ ]+))? -->`),
    end: `<!-- collab:${name}:end -->`,
    prefix: `<!-- collab:${name}:`,
  };
  markerCache.set(name, m);
  return m;
}

export function readMarker(body, { name = "dashboard" } = {}) {
  const m = markersFor(name).start.exec(String(body ?? ""));
  return m ? { seq: Number(m[1]), at: m[2] ?? null } : null;
}

const startLine = (name, seq, at) => `<!-- collab:${name}:start seq=${seq}${at ? ` at=${at}` : ""} -->`;

// CRLF -> LF, then leading and trailing newlines dropped. A loop, not /\n+$/, which is quadratic
// on a long run of newlines, and block text can come from a browser edit.
function normalise(s) {
  const t = String(s).replace(/\r\n/g, "\n");
  let i = 0;
  let j = t.length;
  while (i < j && t[i] === "\n") i++;
  while (j > i && t[j - 1] === "\n") j--;
  return t.slice(i, j);
}

// Drops blank (empty or spaces/tabs only) lines at both ends of LF text.
function trimBlankLines(t) {
  const lines = t.split("\n");
  const blank = (l) => /^[ \t]*$/.test(l);
  let i = 0;
  let j = lines.length;
  while (i < j && blank(lines[i])) i++;
  while (j > i && blank(lines[j - 1])) j--;
  return lines.slice(i, j).join("\n");
}

function checkContent(name, content) {
  if (content.includes(markersFor(name).prefix)) throw new Error(`${name} block must not contain collab markers`);
}

// Start marker, the content, end marker, joined with "\n".
export function markedBlock(name, seq, at, content) {
  const { end } = markersFor(name);
  const text = String(content ?? "");
  checkContent(name, text);
  return `${startLine(name, seq, at)}\n${text}\n${end}`;
}

// The first complete block with this name: { seq, at, text } where text is what lies between
// the markers with "\n" line endings and the blank lines at either end dropped. Null when the
// start marker or the end marker after it is missing.
export function readBlock(body, { name } = {}) {
  const text = String(body ?? "");
  const { start, end } = markersFor(name);
  const m = start.exec(text);
  const endAt = m ? text.indexOf(end, m.index + m[0].length) : -1;
  if (!m || endAt < 0) return null;
  const inner = trimBlankLines(text.slice(m.index + m[0].length, endAt).replace(/\r\n?/g, "\n"));
  return { seq: Number(m[1]), at: m[2] ?? null, text: inner };
}

// Returns the new body, or null when nothing should be written: the body already holds a newer
// render (existing seq > seq) or the same block. Only the text between the markers changes; the
// owner's text around them (and any other named block) stays byte-for-byte (CRLF included). With
// no complete marker pair, the block plus a blank line goes at the very top.
export function splice(body, block, seq, at, { name = "dashboard" } = {}) {
  const { start, end } = markersFor(name);
  const text = String(body ?? "");
  const content = String(block ?? "");
  checkContent(name, content);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const inner = content.replace(/\r\n/g, "\n").replace(/\n/g, eol);
  const fresh = `${startLine(name, seq, at)}${eol}${inner}${eol}${end}`;

  const m = start.exec(text);
  const endAt = m ? text.indexOf(end, m.index + m[0].length) : -1;
  if (!m || endAt < 0) return text.length ? `${fresh}${eol}${eol}${text}` : `${fresh}${eol}`;

  if (Number(m[1]) > Number(seq)) return null;
  const existing = text.slice(m.index + m[0].length, endAt);
  if (normalise(existing) === normalise(content)) return null;
  return text.slice(0, m.index) + fresh + text.slice(endAt + end.length);
}

// ---------------------------------------------------------------------------
// CI filtered to the default branch

const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

// True when some workflow on origin/<default> runs for pull requests only when the base is the
// default branch, so sub-PRs (based on the main PR's head branch) get no checks from it.
export function ciFilteredToDefault(cwd, defaultBranch) {
  const ref = `origin/${defaultBranch}`;
  for (const file of lsFiles(cwd, ref).filter((f) => WORKFLOW_RE.test(f))) {
    const text = showFile(cwd, ref, file);
    if (text && workflowFiltersToDefault(text, defaultBranch)) return true;
  }
  return false;
}

// What stops `collab verify` from starting the workflows in ciWorkflows on a task's branch, as
// they are on origin/<default> (GitHub only starts a workflow_dispatch run of a workflow the
// default branch has): one line per workflow that is missing or has no workflow_dispatch trigger.
export function ciWorkflowProblems(cwd, defaultBranch, workflows) {
  const ref = `origin/${defaultBranch}`;
  const out = [];
  for (const wf of workflows ?? []) {
    const text = showFile(cwd, ref, `.github/workflows/${wf}`);
    if (text === null || text === undefined) out.push(`${wf} is not in .github/workflows on ${defaultBranch}`);
    else if (!hasDispatchTrigger(text)) out.push(`${wf} has no workflow_dispatch trigger, so collab can't start it; add \`workflow_dispatch:\` to its on: block`);
  }
  return out;
}

// The workflows in `workflows` that origin/<default> doesn't have in .github/workflows.
export function missingWorkflows(cwd, defaultBranch, workflows) {
  const ref = `origin/${defaultBranch}`;
  return (workflows ?? []).filter((wf) => {
    const text = showFile(cwd, ref, `.github/workflows/${wf}`);
    return text === null || text === undefined;
  });
}

// The workflow files on origin/<default> that collab can start (they have a workflow_dispatch
// trigger), by file name: what `collab tests remote` offers when no workflow is named.
export function dispatchableWorkflows(cwd, defaultBranch) {
  const ref = `origin/${defaultBranch}`;
  return lsFiles(cwd, ref).filter((f) => WORKFLOW_RE.test(f)).filter((f) => hasDispatchTrigger(showFile(cwd, ref, f))).map((f) => f.split("/").pop());
}

// The ones of these workflows on origin/<default> that also run on pull requests: GitHub already
// runs them on a PR's code, so starting them on a task's branch exposes nothing new.
export function pullRequestWorkflows(cwd, defaultBranch, workflows) {
  const ref = `origin/${defaultBranch}`;
  return (workflows ?? []).filter((wf) => hasPullRequestTrigger(showFile(cwd, ref, `.github/workflows/${wf}`)));
}

// Pure, line-based: does the workflow's `on:` have a pull_request trigger (not
// pull_request_target, which runs with the base branch's secrets)? Any branch filter counts.
export function hasPullRequestTrigger(yamlText) {
  const lines = toLines(yamlText);
  const onIdx = lines.findIndex((l) => l.indent === 0 && /^["']?on["']?\s*:/.test(l.text));
  if (onIdx < 0) return false;
  const PR = /(^|[\s,["'])pull_request(?=$|[\s,\]"':])/;
  const onValue = valueAfterKey(lines[onIdx].text);
  if (onValue) return PR.test(onValue);
  const onBlock = blockAfter(lines, onIdx);
  if (!onBlock.length) return false;
  const evIndent = onBlock[0].indent;
  return onBlock.some((l) => l.indent === evIndent && /^(-\s*)?["']?pull_request["']?\s*(:|$)/.test(l.text));
}

// Pure, line-based: does the workflow's `on:` list workflow_dispatch (as a key, in a list, or
// as its only event)?
export function hasDispatchTrigger(yamlText) {
  const text = String(yamlText ?? "").replace(/#.*$/gm, "");
  return /^["']?on["']?\s*:\s*(\[[^\]]*\bworkflow_dispatch\b[^\]]*\]|["']?workflow_dispatch["']?)\s*$/m.test(text)
    || /^\s+["']?workflow_dispatch["']?\s*:/m.test(text)
    || /^\s+-\s+["']?workflow_dispatch["']?\s*$/m.test(text);
}

// Pure, line-based (no YAML library). True when the workflow has a pull_request or
// pull_request_target trigger and every such trigger has a `branches:` list holding only the
// default branch. Flow mappings beyond `{ branches: [...] }` are treated as unfiltered.
export function workflowFiltersToDefault(yamlText, defaultBranch) {
  const lines = toLines(yamlText);
  const onIdx = lines.findIndex((l) => l.indent === 0 && /^["']?on["']?\s*:/.test(l.text));
  if (onIdx < 0) return false;
  const onValue = valueAfterKey(lines[onIdx].text);
  if (onValue) return false; // on: pull_request / on: [push, pull_request]: no branch filter
  const onBlock = blockAfter(lines, onIdx);
  if (!onBlock.length) return false;
  const evIndent = onBlock[0].indent;
  let prTriggers = 0;
  let filtered = 0;
  for (let i = 0; i < onBlock.length; i++) {
    const l = onBlock[i];
    if (l.indent !== evIndent) continue;
    const km = /^["']?(pull_request(?:_target)?)["']?\s*:(.*)$/.exec(l.text);
    if (!km) {
      if (/^-\s*["']?pull_request(?:_target)?["']?\s*$/.test(l.text)) prTriggers++; // list form: unfiltered
      continue;
    }
    prTriggers++;
    const inline = km[2].trim();
    let branches = null;
    if (inline) {
      const fm = /\bbranches\s*:\s*\[([^\]]*)\]/.exec(inline);
      if (fm) branches = splitFlow(fm[1]);
    } else {
      branches = branchesIn(blockAfter(onBlock, i));
    }
    if (branches && branches.length && branches.every((b) => b === defaultBranch)) filtered++;
  }
  return prTriggers > 0 && filtered === prTriggers;
}

function toLines(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const noComment = raw.replace(/(^|\s)#.*$/, "");
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    out.push({ indent, text: noComment.trim() });
  }
  return out;
}

function valueAfterKey(text) {
  const i = text.indexOf(":");
  return i < 0 ? "" : text.slice(i + 1).trim();
}

// The lines indented deeper than lines[idx] that directly follow it.
function blockAfter(lines, idx) {
  const base = lines[idx].indent;
  const out = [];
  for (let j = idx + 1; j < lines.length && lines[j].indent > base; j++) out.push(lines[j]);
  return out;
}

function branchesIn(block) {
  if (!block.length) return null;
  const keyIndent = block[0].indent;
  for (let i = 0; i < block.length; i++) {
    const l = block[i];
    if (l.indent !== keyIndent || !/^["']?branches["']?\s*:/.test(l.text)) continue;
    const v = valueAfterKey(l.text);
    if (v.startsWith("[")) return splitFlow(v.replace(/^\[/, "").replace(/\].*$/, ""));
    if (v) return [unquote(v)];
    // Block sequence, indented deeper or (valid YAML) at the key's own indent.
    const items = [];
    for (let j = i + 1; j < block.length; j++) {
      const x = block[j];
      if (x.indent < keyIndent || (x.indent === keyIndent && !x.text.startsWith("-"))) break;
      if (x.text.startsWith("-")) items.push(unquote(x.text.slice(1).trim()));
    }
    return items;
  }
  return null;
}

const splitFlow = (s) => s.split(",").map((x) => unquote(x.trim())).filter(Boolean);
const unquote = (s) => s.replace(/^(["'])(.*)\1$/, "$2");
