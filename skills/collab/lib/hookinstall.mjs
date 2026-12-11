// Puts collab's hooks into the tools' own settings, and takes them out again. They are user-level
// (one place per tool), so every session on this machine can join without a setup step of its own.
//
// A settings file is merged, never rewritten from scratch: the other hooks and settings, the
// indentation, the line ends and a BOM stay. It is backed up before the first change, written
// atomically, through a symlink if it is one, and left alone when it can't be parsed. An entry of
// ours that is already there is never rewritten, because Codex asks its user to trust every new
// version of a hook. The one exception is the timeout of a listener in Claude Code and Gemini CLI,
// which neither asks about: it only grows, to LISTEN_S.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { home as collabHome, launcher, locksDir, modeOf, readJson, withLock, writeAtomic, writeJson } from "./machine.mjs";

const DAY_S = 86_400;
// How long a listener may wait for mail: 20 days. Claude Code and Gemini CLI time a hook with a
// JavaScript timer, which can't wait longer than 24.8 days; both took 20 days (docs/spikes.md). A
// listener renews itself before its time is up, so listening never ends while the session lives.
export const LISTEN_S = 20 * DAY_S;
// The timeouts collab put in before listeners renewed themselves.
export const OLD_LISTEN_MS = { claude: DAY_S * 1000, gemini: 30_000 };
// Gemini CLI passes an entry's env to its hook, so the hook knows the timeout Gemini runs it with.
export const TIMEOUT_VAR = "COLLAB_HOOK_TIMEOUT_MS";
const slash = (p) => p.replaceAll("\\", "/");

// { event of the tool: [our event, ...] }
const WANT = {
  claude: { SessionStart: ["start", "listen"], UserPromptSubmit: ["prompt", "listen"], Stop: ["listen"] },
  codex: { UserPromptSubmit: ["prompt"], Stop: ["stop"] },
  gemini: { BeforeAgent: ["prompt"], AfterAgent: ["stop"] },
};
// Entries that are there only while something on this machine needs them, put in and taken out by
// their own command: Claude Code's check after each tool call, for the usage limit (setToolHook). A
// join or hooks install neither adds nor misses them; one whose program is gone is put in again.
const EXTRA = { claude: { PostToolUse: ["tool"] } };
export const HOOK_TOOLS = Object.freeze(["claude", "codex", "gemini", "opencode"]);

// Where each tool keeps its settings, and the folder that says the tool is used here at all.
export function places({ home = homedir(), env = process.env } = {}) {
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  const gemini = path.join(env.GEMINI_CLI_HOME || home, ".gemini");
  const opencode = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  return {
    claude: { dir: claude, file: path.join(claude, "settings.json") },
    codex: { dir: codex, file: path.join(codex, "hooks.json") },
    gemini: { dir: gemini, file: path.join(gemini, "settings.json") },
    opencode: { dir: opencode, file: path.join(opencode, "plugins", "collab.js") },
  };
}

function nodeOnPath(env = process.env) {
  const name = process.platform === "win32" ? "node.exe" : "node";
  return (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean).some((d) => existsSync(path.join(d, name)));
}

// A command line for a tool that runs hooks through a shell. On Windows that is PowerShell for both
// Codex and Gemini CLI, where a quoted program needs the call operator; plain `node` works in every
// shell, so it is used whenever node is on PATH.
export function shellCommand(tool, event, { node = process.execPath, onPath = nodeOnPath(), platform = process.platform } = {}) {
  const tail = `"${launcher()}" hook ${tool} ${event}`;
  if (platform !== "win32") return `"${node}" ${tail}`;
  return onPath ? `node ${tail}` : `& "${slash(node)}" ${tail}`;
}

// What a listener entry needs that an older one may lack: { tool: { event: fields } }.
const LISTENING = {
  claude: { listen: { timeout: LISTEN_S } },
  gemini: { stop: { timeout: LISTEN_S * 1000, env: { [TIMEOUT_VAR]: String(LISTEN_S * 1000) } } },
};

function entry(tool, event) {
  if (tool === "claude") {
    const h = { type: "command", command: slash(process.execPath), args: [launcher(), "hook", "claude", event], timeout: 15, ...LISTENING.claude[event] };
    return event === "listen" ? { ...h, asyncRewake: true } : h;
  }
  const command = shellCommand(tool, event);
  if (tool === "gemini") return { name: `collab-${event}`, type: "command", command, timeout: 15_000, ...LISTENING.gemini[event] };
  return { type: "command", command, timeout: event === "stop" ? 30 : 15 };
}

// Gives an older listener entry its time to listen. Whether anything changed.
function grow(h, tool, ev) {
  const want = LISTENING[tool]?.[ev];
  if (!want) return false;
  let changed = false;
  if (!(Number(h.timeout) >= want.timeout)) {
    h.timeout = want.timeout;
    changed = true;
  }
  if (want.env && !isDeepStrictEqual(h.env, want.env)) {
    h.env = { ...(h.env && typeof h.env === "object" ? h.env : {}), ...want.env };
    changed = true;
  }
  return changed;
}

// When collab last gave a tool's listener more time: a session started before then may still run
// the old entry, so its listener renews itself as early as the old timeout says.
const grownFile = () => path.join(collabHome(), "hooks-grown.json");
export const grownAt = (tool) => {
  const t = Date.parse(readJson(grownFile())?.[tool]);
  return Number.isFinite(t) ? t : null;
};
function noteGrown(tool) {
  try {
    writeJson(grownFile(), { ...(readJson(grownFile()) ?? {}), [tool]: new Date().toISOString() });
  } catch {
    // the listener then renews at the old timeout, which is only sooner
  }
}

// The timeout, in ms, of collab's listener entry in a tool's settings (the shortest, when there are
// several), or null.
export function listenTimeoutMs(tool, { home, env } = {}) {
  const event = Object.keys(LISTENING[tool] ?? {})[0];
  if (!event) return null;
  try {
    const { data } = readSettings(places({ home, env })[tool].file);
    let ms = null;
    for (const groups of Object.values(data.hooks ?? {})) {
      for (const g of Array.isArray(groups) ? groups : []) {
        for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
          if (ours(h, tool) !== event || !(Number(h.timeout) > 0)) continue;
          const t = tool === "claude" ? Number(h.timeout) * 1000 : Number(h.timeout);
          ms = ms === null ? t : Math.min(ms, t);
        }
      }
    }
    return ms;
  } catch {
    return null;
  }
}

// Is this hook ours, and for which of our events? Recognized by what it runs, wherever node is.
export function ours(h, tool) {
  const line = slash([h?.command, ...(Array.isArray(h?.args) ? h.args : [])].filter((s) => typeof s === "string").join(" "));
  const m = new RegExp(`bin/collab\\.mjs"? hook ${tool} (\\w+)$`).exec(line);
  return m ? m[1] : null;
}

// The program of one of our hooks, when it names one by path and that file is gone (node was
// updated or moved): such a hook fails every time, so it is put in again.
function stale(h) {
  const args = Array.isArray(h?.args) ? h.args : null;
  const cmd = slash(typeof h?.command === "string" ? h.command : "");
  const exe = args ? cmd : /^(?:& )?"([^"]+)"/.exec(cmd)?.[1];
  const script = slash([cmd, ...(args ?? [])].join(" ")).match(/([^"\s]*[^"]*bin\/collab\.mjs)/)?.[1];
  const gone = (p) => Boolean(p) && path.isAbsolute(p) && !existsSync(p);
  return gone(exe) || (args ? gone(args[0]) : gone(/"([^"]*bin\/collab\.mjs)"/.exec(cmd)?.[1] ?? script));
}

const BOM = String.fromCharCode(0xfeff);

// A number JavaScript can't hold would be written back as another one.
function exact(key, v, { source } = {}) {
  if (typeof v === "number" && /^-?\d+$/.test(source ?? "") && !Number.isSafeInteger(v)) throw new Error(`the number ${source} in it can't be kept as it is`);
  return v;
}
const stripBom = (raw) => (raw.startsWith(BOM) ? raw.slice(1) : raw);
const parse = (text) => (text.trim() ? JSON.parse(text, exact) : {});

function readSettings(file) {
  let st = null;
  try {
    st = lstatSync(file);
  } catch {
    // missing
  }
  if (!st) return { data: {}, indent: 2, eol: "\n", bom: "", text: null };
  if (st.isSymbolicLink() && !existsSync(file)) throw new Error("broken symlink");
  const raw = readFileSync(file, "utf8");
  const text = stripBom(raw);
  const data = parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
  return { data, indent: /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? 2, eol: text.includes("\r\n") ? "\r\n" : "\n", bom: raw.startsWith(BOM) ? BOM : "", end: /\n$/.test(text), text: raw };
}

function formatSettings(s) {
  let text = JSON.stringify(s.data, null, s.indent);
  if (s.text === null || s.end || !s.text.trim()) text += "\n";
  if (s.eol !== "\n") text = text.replace(/\n/g, s.eol);
  return s.bom + text;
}

function writeSettings(file, s) {
  const target = existsSync(file) ? realpathSync.native(file) : file;
  const backup = `${target}.before-collab`;
  const first = s.text !== null && !existsSync(backup);
  if (first) writeFileSync(backup, s.text, { mode: modeOf(target) });
  try {
    writeAtomic(target, formatSettings(s));
  } catch (e) {
    if (first) rmSync(backup, { force: true });
    throw e;
  }
}

// Takes collab's hooks out of a settings file. When nothing else in it changed since they were put
// in, the file becomes what it was, to the byte.
function restore(file, s) {
  const target = realpathSync.native(file);
  const backup = `${target}.before-collab`;
  let was = null;
  try {
    const raw = readFileSync(backup, "utf8");
    const old = parse(stripBom(raw));
    if (old.hooks && typeof old.hooks === "object" && !Array.isArray(old.hooks) && !Object.keys(old.hooks).length) delete old.hooks;
    if (isDeepStrictEqual(old, s.data)) was = raw;
  } catch {
    // no backup, or one that isn't JSON any more
  }
  writeAtomic(target, was ?? formatSettings(s));
  rmSync(backup, { force: true });
}

// Adds what is missing, and gives listeners their time. Returns { added, grown }.
function addHooks(data, tool) {
  let changed = false;
  let grown = false;
  if (data.hooks !== undefined && (typeof data.hooks !== "object" || data.hooks === null || Array.isArray(data.hooks))) throw new Error('"hooks" is not an object');
  for (const [event, mine] of Object.entries(WANT[tool])) {
    const groups = data.hooks?.[event] ?? [];
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not a list`);
    const have = new Set();
    for (const g of groups) {
      if (!Array.isArray(g?.hooks)) continue;
      g.hooks.forEach((h, i) => {
        const ev = ours(h, tool);
        if (!ev) return;
        if (stale(h) && mine.includes(ev)) {
          g.hooks[i] = entry(tool, ev);
          changed = true;
        } else if (mine.includes(ev) && grow(h, tool, ev)) grown = true;
        have.add(ev);
      });
    }
    const missing = mine.filter((ev) => !have.has(ev));
    if (!missing.length) continue;
    data.hooks ??= {};
    data.hooks[event] = [...groups, { hooks: missing.map((ev) => entry(tool, ev)) }];
    changed = true;
  }
  for (const [event, mine] of Object.entries(EXTRA[tool] ?? {})) {
    const groups = data.hooks?.[event];
    for (const g of Array.isArray(groups) ? groups : []) {
      if (!Array.isArray(g?.hooks)) continue;
      g.hooks.forEach((h, i) => {
        const ev = ours(h, tool);
        if (ev && mine.includes(ev) && stale(h)) {
          g.hooks[i] = entry(tool, ev);
          changed = true;
        }
      });
    }
  }
  return { added: changed, grown };
}

// Puts Claude Code's check after each tool call in (want) or takes it out, leaving collab's other
// hooks and the backup as they are. It runs on every tool call of every session, so it is there only
// while a Claude Code participant on this machine has a usage limit. A group without a matcher runs
// for every tool. { file, status: "installed" | "present" | "removed" | "missing" | "unreadable" }.
export function setToolHook(want, { home, env, dryRun = false } = {}) {
  const at = places({ home, env }).claude;
  if (!want && !existsSync(at.file)) return { file: at.file, status: "missing" };
  return { file: at.file, ...locked("claude", dryRun, () => {
    const s = readSettings(at.file);
    if (s.data.hooks !== undefined && (typeof s.data.hooks !== "object" || s.data.hooks === null || Array.isArray(s.data.hooks))) throw new Error('"hooks" is not an object');
    const groups = s.data.hooks?.PostToolUse ?? [];
    if (!Array.isArray(groups)) throw new Error('"hooks.PostToolUse" is not a list');
    const mine = (h) => ours(h, "claude") === "tool";
    const has = groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => mine(h) && !stale(h)));
    if (want && has) return { status: "present" };
    const keep = [];
    for (const g of groups) {
      const rest = Array.isArray(g?.hooks) ? g.hooks.filter((h) => !mine(h)) : null;
      if (!rest) keep.push(g);
      else if (rest.length) keep.push(rest.length === g.hooks.length ? g : { ...g, hooks: rest });
    }
    if (want) keep.push({ hooks: [entry("claude", "tool")] });
    else if (keep.length === groups.length && keep.every((g, i) => g === groups[i])) return { status: "missing" };
    if (keep.length) {
      s.data.hooks ??= {};
      s.data.hooks.PostToolUse = keep;
    } else if (s.data.hooks) {
      delete s.data.hooks.PostToolUse;
      if (!Object.keys(s.data.hooks).length) delete s.data.hooks;
    }
    if (!dryRun) {
      mkdirSync(path.dirname(at.file), { recursive: true });
      writeSettings(at.file, s);
    }
    return { status: want ? "installed" : "removed" };
  }) };
}

function dropHooks(data, tool) {
  let changed = false;
  if (!data.hooks || typeof data.hooks !== "object") return false;
  for (const event of Object.keys(data.hooks)) {
    const groups = data.hooks[event];
    if (!Array.isArray(groups)) continue;
    const keep = [];
    for (const g of groups) {
      if (!Array.isArray(g?.hooks) || !g.hooks.some((h) => ours(h, tool))) {
        keep.push(g);
        continue;
      }
      changed = true;
      const rest = g.hooks.filter((h) => !ours(h, tool));
      if (rest.length) keep.push({ ...g, hooks: rest });
    }
    if (keep.length) data.hooks[event] = keep;
    else if (groups.length) delete data.hooks[event];
  }
  if (changed && !Object.keys(data.hooks).length) delete data.hooks;
  return changed;
}

// The opencode plugin file: the code lives in the skill, so an update needs no new install.
function pluginText() {
  const skill = path.join(path.dirname(launcher()), "..", "skill", "lib", "opencode.mjs");
  const code = existsSync(skill) ? skill : path.join(path.dirname(launcher()), "..", "lib", "opencode.mjs");
  const url = pathToFileURL(path.resolve(code)).href;
  return `// collab's between-turns check, written by collab. To remove it: node "${launcher()}" hooks uninstall opencode
import { plugin } from ${JSON.stringify(url)};

export default plugin({ node: ${JSON.stringify(slash(process.execPath))}, launcher: ${JSON.stringify(launcher())} });
`;
}

const OURS_PLUGIN = /^\/\/ collab's between-turns check, written by collab\./;

// What has to happen before a hook that was just put in works.
export const AFTER = {
  claude: "Claude Code picks it up by itself, sometimes only at its next start. If no message arrives between two turns, restart it (claude --continue goes on with the conversation).",
  codex: "Codex runs a new hook only after you trust it once: restart Codex (codex resume goes on with the conversation), type /hooks and trust collab's entries.",
  gemini: "Gemini CLI loads it at its next start: restart it (gemini --resume goes on with the conversation).",
  opencode: "opencode loads it at its next start: restart it (opencode --continue goes on with the conversation).",
};

// Looking changes nothing, so it needs no lock. A file that can't be read or written is left alone,
// and must not stop the join that wanted to change it.
function locked(tool, dryRun, fn) {
  try {
    return dryRun ? fn() : withLock(path.join(locksDir(), `hooks-${tool}.lock`), fn, { waitMs: 10_000 }) ?? { status: "unreadable", why: "another collab is changing it" };
  } catch (e) {
    return { status: "unreadable", why: e.message };
  }
}

// { tool, file, status: "present" | "installed" | "updated" | "missing" | "no tool" | "unreadable" }.
// "updated": only a listener's timeout grew.
export function installHooks(tool, { home, env, dryRun = false, force = false } = {}) {
  const at = places({ home, env })[tool];
  if (!at) return { tool, status: "no tool" };
  if (!force && !existsSync(at.dir)) return { tool, file: at.file, status: "no tool" };
  return { tool, file: at.file, ...locked(tool, dryRun, () => {
    if (tool === "opencode") {
      const old = existsSync(at.file) ? readFileSync(at.file, "utf8") : null;
      const text = pluginText();
      if (old === text) return { status: "present" };
      if (old !== null && !OURS_PLUGIN.test(old)) return { status: "unreadable", why: "there is another plugin called collab.js" };
      if (!dryRun) writeAtomic(at.file, text);
      return { status: "installed" };
    }
    const s = readSettings(at.file);
    const { added, grown } = addHooks(s.data, tool);
    if (!added && !grown) return { status: "present" };
    if (!dryRun) {
      mkdirSync(path.dirname(at.file), { recursive: true });
      writeSettings(at.file, s);
      if (grown) noteGrown(tool);
    }
    return { status: added ? "installed" : "updated" };
  }) };
}

export function uninstallHooks(tool, { home, env, dryRun = false } = {}) {
  const at = places({ home, env })[tool];
  if (!at || !existsSync(at.file)) return { tool, file: at?.file, status: "missing" };
  return { tool, file: at.file, ...locked(tool, dryRun, () => {
    if (tool === "opencode") {
      if (!OURS_PLUGIN.test(readFileSync(at.file, "utf8"))) return { status: "missing" };
      if (!dryRun) rmSync(at.file, { force: true });
      return { status: "removed" };
    }
    const s = readSettings(at.file);
    if (!dropHooks(s.data, tool)) return { status: "missing" };
    if (!dryRun) restore(at.file, s);
    return { status: "removed" };
  }) };
}

// "outdated": in place, with a listener that would stop too soon.
export function hooksStatus(tool, opts = {}) {
  const r = installHooks(tool, { ...opts, dryRun: true });
  return { ...r, status: { installed: "missing", updated: "outdated" }[r.status] ?? r.status };
}

// For a settings file collab can't change itself: what to add by hand.
export function manual(tool) {
  if (tool === "opencode") return pluginText();
  const data = {};
  addHooks(data, tool);
  return JSON.stringify(data, null, 2);
}
