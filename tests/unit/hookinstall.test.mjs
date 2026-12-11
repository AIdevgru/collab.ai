import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AFTER, HOOK_TOOLS, LISTEN_S, TIMEOUT_VAR, hooksStatus, installHooks, listenTimeoutMs, manual, ours, places, setToolHook, shellCommand, uninstallHooks } from "../../skills/collab/lib/hookinstall.mjs";
import { launcher } from "../../skills/collab/lib/machine.mjs";

const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "collab-hooks-")));
let n = 0;
let home;
let opts;
const before = process.env.COLLAB_HOME;
beforeEach(() => {
  home = path.join(dir, String(n++));
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  mkdirSync(path.join(home, ".codex"));
  mkdirSync(path.join(home, ".gemini"));
  process.env.COLLAB_HOME = path.join(home, ".collab");
  opts = { home, env: { PATH: process.env.PATH ?? process.env.Path } };
});
after(() => {
  if (before === undefined) delete process.env.COLLAB_HOME;
  else process.env.COLLAB_HOME = before;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const file = (tool) => places(opts)[tool].file;
const text = (tool) => readFileSync(file(tool), "utf8");
const json = (tool) => JSON.parse(text(tool));
const put = (tool, s) => {
  mkdirSync(path.dirname(file(tool)), { recursive: true });
  writeFileSync(file(tool), s);
};
const commands = (tool, event) => json(tool).hooks[event].flatMap((g) => g.hooks).map((h) => [h.command, ...(h.args ?? [])].join(" "));

test("each tool gets its events, and a second install changes nothing", () => {
  for (const tool of HOOK_TOOLS) {
    assert.equal(installHooks(tool, { ...opts, force: true }).status, "installed", tool);
    const first = text(tool);
    assert.equal(installHooks(tool, opts).status, "present");
    assert.equal(text(tool), first);
    assert.equal(hooksStatus(tool, opts).status, "present");
    assert.ok(AFTER[tool] && manual(tool));
  }
  assert.deepEqual(Object.keys(json("claude").hooks), ["SessionStart", "UserPromptSubmit", "Stop"]);
  assert.deepEqual(Object.keys(json("codex").hooks), ["UserPromptSubmit", "Stop"]);
  assert.deepEqual(Object.keys(json("gemini").hooks), ["BeforeAgent", "AfterAgent"]);
  assert.match(commands("gemini", "AfterAgent")[0], /hook gemini stop$/);
});

test("a tool that isn't used here is left alone, unless it is the one that joins", () => {
  assert.deepEqual([hooksStatus("opencode", opts).status, installHooks("opencode", opts).status], ["no tool", "no tool"]);
  assert.equal(existsSync(path.join(home, ".config")), false);
  assert.equal(installHooks("opencode", { ...opts, force: true }).status, "installed");
});

test("other hooks and settings, indentation and line ends stay; uninstall gives the same bytes back", () => {
  const data = { permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ matcher: "x", hooks: [{ type: "command", command: "mine" }] }], PreToolUse: [{ hooks: [{ type: "command", command: "guard" }] }] }, env: { A: "1" } };
  for (const [indent, eol, end, bom] of [[2, "\n", "\n", ""], [4, "\r\n", "\r\n", ""], ["\t", "\n", "", ""], [2, "\r\n", "", String.fromCharCode(0xfeff)]]) {
    const was = bom + JSON.stringify(data, null, indent).replace(/\n/g, eol) + end;
    put("claude", was);
    assert.equal(installHooks("claude", opts).status, "installed");
    const now = text("claude");
    assert.equal(now.startsWith(bom), true);
    assert.equal(/[^\r]\n/.test(now), eol === "\n");
    const parsed = JSON.parse(bom ? now.slice(1) : now);
    assert.deepEqual(parsed.hooks.Stop[0], data.hooks.Stop[0]);
    assert.deepEqual(parsed.hooks.PreToolUse, data.hooks.PreToolUse);
    assert.deepEqual([parsed.permissions, parsed.env], [data.permissions, data.env]);
    assert.equal(readFileSync(`${file("claude")}.before-collab`, "utf8"), was);
    assert.equal(uninstallHooks("claude", opts).status, "removed");
    assert.equal(text("claude"), was);
    assert.equal(existsSync(`${file("claude")}.before-collab`), false);
    assert.equal(uninstallHooks("claude", opts).status, "missing");
  }
});

test("a hook that someone added to our group survives the uninstall", () => {
  installHooks("codex", opts);
  const s = json("codex");
  s.hooks.Stop[0].hooks.push({ type: "command", command: "theirs" });
  put("codex", JSON.stringify(s, null, 2));
  uninstallHooks("codex", opts);
  assert.deepEqual(json("codex"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "theirs" }] }] } });
});

test("settings it can't parse, or that look different, are left exactly as they are", () => {
  for (const bad of ['{ // a comment\n "a": 1 }', "[]", "null", '{"hooks": []}', '{"hooks": {"Stop": {}}}', "{"]) {
    put("claude", bad);
    const r = installHooks("claude", opts);
    assert.equal(r.status, "unreadable", bad);
    assert.ok(r.why);
    assert.equal(text("claude"), bad);
    assert.equal(existsSync(`${file("claude")}.before-collab`), false);
  }
  put("claude", "");
  assert.equal(installHooks("claude", opts).status, "installed", "an empty file is an empty object");
});

test("an entry of ours is never rewritten: Codex would ask its user to trust it again", () => {
  installHooks("codex", opts);
  const s = json("codex");
  s.hooks.Stop[0].hooks[0].timeout = 99;
  put("codex", JSON.stringify(s));
  assert.equal(installHooks("codex", opts).status, "present");
  assert.equal(json("codex").hooks.Stop[0].hooks[0].timeout, 99);
});

test("a listener's timeout grows in place to 20 days, in Claude Code and Gemini CLI only", () => {
  assert.equal(LISTEN_S, 20 * 86_400);
  assert.ok(LISTEN_S * 1000 < 2 ** 31 - 1, "a JavaScript timer can wait that long");
  for (const tool of ["claude", "gemini"]) installHooks(tool, opts);
  assert.equal(listenTimeoutMs("claude", opts), LISTEN_S * 1000);
  assert.equal(listenTimeoutMs("gemini", opts), LISTEN_S * 1000);
  assert.equal(listenTimeoutMs("codex", opts), null);
  const g = json("gemini");
  const stop = g.hooks.AfterAgent[0].hooks[0];
  stop.timeout = 30_000;
  delete stop.env;
  put("gemini", JSON.stringify(g));
  const c = json("claude");
  c.hooks.Stop[0].hooks[0].timeout = 86_400;
  put("claude", JSON.stringify(c));
  for (const tool of ["claude", "gemini"]) assert.equal(hooksStatus(tool, opts).status, "outdated", tool);
  assert.equal(listenTimeoutMs("claude", opts), 86_400_000, "the shortest of its listener entries");
  assert.equal(installHooks("gemini", opts).status, "updated");
  assert.equal(installHooks("claude", opts).status, "updated");
  const after = json("gemini").hooks.AfterAgent[0].hooks[0];
  assert.equal(after.timeout, LISTEN_S * 1000);
  assert.deepEqual(after.env, { [TIMEOUT_VAR]: String(LISTEN_S * 1000) });
  assert.equal(json("claude").hooks.Stop[0].hooks[0].timeout, LISTEN_S);
  assert.equal(installHooks("claude", opts).status, "present");
  // A longer timeout someone set by hand stays.
  const longer = json("claude");
  longer.hooks.Stop[0].hooks[0].timeout = LISTEN_S + 5;
  put("claude", JSON.stringify(longer));
  assert.equal(installHooks("claude", opts).status, "present");
});

test("an entry whose node or launcher is gone is put in again", () => {
  put("claude", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: path.join(home, "old", "node.exe"), args: [launcher(), "hook", "claude", "listen"], timeout: 5 }] }] } }));
  assert.equal(installHooks("claude", opts).status, "installed");
  const stop = json("claude").hooks.Stop;
  assert.equal(stop.length, 1);
  assert.equal(stop[0].hooks[0].command, process.execPath.replaceAll("\\", "/"));
  // Windows backslash paths and non-array args don't crash stale detection.
  put("codex", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node "${path.join(home, "gone", "bin", "collab.mjs")}" hook codex stop`, args: "bad" }] }] } }));
  assert.equal(installHooks("codex", opts).status, "installed");
});

test("only our own entries are recognized", () => {
  const h = (command, args) => ({ type: "command", command, args });
  assert.equal(ours(h("node", ["C:/x/bin/collab.mjs", "hook", "claude", "listen"]), "claude"), "listen");
  assert.equal(ours(h('node "C:/x/bin/collab.mjs" hook codex stop'), "codex"), "stop");
  assert.equal(ours(h('& "C:\\n\\node.exe" "C:\\x\\bin\\collab.mjs" hook gemini stop'), "gemini"), "stop");
  for (const c of ["collab.mjs hook codex stop", 'node "C:/x/bin/collab.mjs" hook codex stop && evil', 'node "C:/x/bin/collab.mjs" statusline', 'node "/x/bin/other.mjs" hook codex stop']) assert.equal(ours(h(c), "codex"), null, c);
  assert.equal(ours(h('node "C:/x/bin/collab.mjs" hook codex stop'), "claude"), null);
  assert.equal(ours(null, "claude"), null);
});

test("hook command lines work in the shell each tool uses", () => {
  const o = { node: "C:\\Program Files\\nodejs\\node.exe" };
  assert.match(shellCommand("codex", "stop", { ...o, platform: "win32", onPath: true }), /^node "[^"]+collab\.mjs" hook codex stop$/);
  assert.match(shellCommand("codex", "stop", { ...o, platform: "win32", onPath: false }), /^& "C:\/Program Files\/nodejs\/node\.exe" "[^"]+" hook codex stop$/);
  assert.match(shellCommand("codex", "stop", { node: "/usr/bin/node", platform: "linux", onPath: true }), /^"\/usr\/bin\/node" "[^"]+" hook codex stop$/);
});

test("the tools' own variables say where their settings are", () => {
  const env = { CLAUDE_CONFIG_DIR: path.join(home, "c"), CODEX_HOME: path.join(home, "x"), GEMINI_CLI_HOME: path.join(home, "g"), XDG_CONFIG_HOME: path.join(home, "xdg") };
  const p = places({ home, env });
  assert.equal(p.claude.file, path.join(home, "c", "settings.json"));
  assert.equal(p.codex.file, path.join(home, "x", "hooks.json"));
  assert.equal(p.gemini.file, path.join(home, "g", ".gemini", "settings.json"));
  assert.equal(p.opencode.file, path.join(home, "xdg", "opencode", "plugins", "collab.js"));
});

test("an opencode plugin of someone else is left alone", () => {
  put("opencode", "export default {}\n");
  assert.equal(installHooks("opencode", opts).status, "unreadable");
  assert.equal(uninstallHooks("opencode", opts).status, "missing");
  assert.equal(text("opencode"), "export default {}\n");
});

test("a settings file that is a symlink stays one", (t) => {
  const real = path.join(home, "dotfiles.json");
  writeFileSync(real, "{}\n");
  try {
    symlinkSync(real, file("claude"));
  } catch (e) {
    if (e.code === "EPERM") return t.skip("no right to make symlinks here");
    throw e;
  }
  installHooks("claude", opts);
  assert.ok(JSON.parse(readFileSync(real, "utf8")).hooks.Stop);
  uninstallHooks("claude", opts);
  assert.equal(readFileSync(real, "utf8"), "{}\n");
  // A broken symlink is left alone as unreadable rather than clobbered.
  rmSync(real);
  const broken = installHooks("claude", opts);
  assert.equal(broken.status, "unreadable");
  assert.match(broken.why, /broken symlink/);
});

test("opencode plugin URL encodes spaces and special characters in paths", () => {
  const spaced = path.join(home, "with space #1", ".collab");
  mkdirSync(path.join(spaced, "bin"), { recursive: true });
  writeFileSync(path.join(spaced, "bin", "collab.mjs"), "");
  const prev = process.env.COLLAB_HOME;
  process.env.COLLAB_HOME = spaced;
  try {
    assert.equal(installHooks("opencode", { ...opts, force: true }).status, "installed");
    const content = text("opencode");
    assert.match(content, /file:\/\/\/.*with%20space%20%231/);
  } finally {
    process.env.COLLAB_HOME = prev;
  }
});

test("sessions that join at the same moment don't lose each other's change", async () => {
  put("codex", `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }, null, 2)}\n`);
  const script = `import { installHooks } from ${JSON.stringify(new URL("../../skills/collab/lib/hookinstall.mjs", import.meta.url).href)};
    console.log(installHooks("codex", { home: ${JSON.stringify(home)}, env: { PATH: process.env.PATH ?? process.env.Path } }).status);`;
  const go = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script], { env: process.env });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("close", () => resolve(out.trim()));
  });
  const all = await Promise.all(Array.from({ length: 6 }, go));
  assert.equal(all.filter((s) => s === "installed").length, 1);
  assert.equal(all.filter((s) => s === "present").length, 5);
  const stop = commands("codex", "Stop");
  assert.deepEqual([stop.length, stop[0]], [2, "mine"]);
});

test("the launcher that is installed is the one hooks name", () => {
  assert.equal(launcher(), fileURLToPath(new URL("../../skills/collab/bin/collab.mjs", import.meta.url)).replaceAll("\\", "/"));
  mkdirSync(path.join(home, ".collab", "bin"), { recursive: true });
  writeFileSync(path.join(home, ".collab", "bin", "collab.mjs"), "");
  assert.equal(launcher(), path.join(home, ".collab", "bin", "collab.mjs").replaceAll("\\", "/"));
});

test("uninstall gives back the very bytes, however the file was written", () => {
  for (const was of ['{ "a": [1, 2],\n   "b": 1.0, "c": "caf\\u00e9" }', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mine"}]}]}}\n\n', '{ "theme": "dark", "hooks": {} }\n', ""]) {
    put("claude", was);
    assert.equal(installHooks("claude", opts).status, "installed");
    assert.equal(uninstallHooks("claude", opts).status, "removed");
    assert.equal(text("claude"), was);
    assert.equal(existsSync(`${file("claude")}.before-collab`), false);
  }
});

test("what changed since the install stays changed, and there is one backup, of the file as it was before", () => {
  put("claude", '{ "theme": "dark" }');
  installHooks("claude", opts);
  put("claude", JSON.stringify({ ...json("claude"), theme: "light", hooks: { ...json("claude").hooks, Stop: [] } }));
  assert.equal(installHooks("claude", opts).status, "installed");
  assert.equal(readFileSync(`${file("claude")}.before-collab`, "utf8"), '{ "theme": "dark" }');
  uninstallHooks("claude", opts);
  assert.equal(json("claude").theme, "light");
  assert.equal(existsSync(`${file("claude")}.before-collab`), false);
  // Uninstall with user edits and no backup leaves no backup behind and keeps the edits.
  installHooks("claude", opts);
  rmSync(`${file("claude")}.before-collab`, { force: true });
  put("claude", JSON.stringify({ ...json("claude"), theme: "solarized" }));
  assert.equal(uninstallHooks("claude", opts).status, "removed");
  assert.equal(json("claude").theme, "solarized");
  assert.equal(existsSync(`${file("claude")}.before-collab`), false);
});

test("a number that can't be written back as it is: the file is left alone", () => {
  const was = '{ "id": 12345678901234567890 }';
  put("claude", was);
  const r = installHooks("claude", opts);
  assert.equal(r.status, "unreadable");
  assert.match(r.why, /12345678901234567890/);
  assert.equal(text("claude"), was);
  put("gemini", '{ "small": 9007199254740991, "e": 1e3, "minus": -0.5 }');
  assert.equal(installHooks("gemini", opts).status, "installed");
});

test("settings that can't be written are left alone, with no backup beside them", (t) => {
  put("claude", '{ "theme": "dark" }');
  const dirOf = path.dirname(file("claude"));
  const lock = (on) => {
    if (process.platform === "win32") return spawnSync("icacls", on ? [dirOf, "/deny", "*S-1-1-0:(OI)(CI)(WD,AD,DC)"] : [dirOf, "/remove:d", "*S-1-1-0"]).status === 0;
    chmodSync(dirOf, on ? 0o555 : 0o755);
    return true;
  };
  if (process.getuid?.() === 0 || !lock(true)) return t.skip("can't take the right to write away here");
  let r;
  try {
    r = installHooks("claude", opts);
  } finally {
    lock(false);
  }
  assert.equal(r.status, "unreadable");
  assert.ok(r.why);
  assert.equal(text("claude"), '{ "theme": "dark" }');
  assert.deepEqual(readdirSync(dirOf), ["settings.json"]);
});

test("a settings file only its user may read stays that way, and so does the backup", { skip: process.platform === "win32" && "Windows has no such modes" }, () => {
  put("claude", '{ "env": {} }');
  chmodSync(file("claude"), 0o600);
  installHooks("claude", opts);
  for (const f of [file("claude"), `${file("claude")}.before-collab`]) assert.equal(statSync(f).mode & 0o777, 0o600, f);
  uninstallHooks("claude", opts);
  assert.equal(statSync(file("claude")).mode & 0o777, 0o600);
});

test("Claude Code's check after each tool call is there only while it is asked for", () => {
  const mine = () => (json("claude").hooks?.PostToolUse ?? []).flatMap((g) => g.hooks).filter((h) => ours(h, "claude") === "tool");
  assert.equal(setToolHook(false, opts).status, "missing", "no settings file");
  assert.equal(installHooks("claude", opts).status, "installed");
  assert.deepEqual(mine(), [], "a join doesn't put it in");
  const joined = text("claude");
  // Someone else's PostToolUse hook stays where it is.
  const other = { matcher: "Bash", hooks: [{ type: "command", command: "lint" }] };
  put("claude", JSON.stringify({ ...json("claude"), hooks: { ...json("claude").hooks, PostToolUse: [other] } }, null, 2));
  const withOther = text("claude");
  assert.equal(setToolHook(true, opts).status, "installed");
  assert.deepEqual(json("claude").hooks.PostToolUse[0], other);
  const group = json("claude").hooks.PostToolUse[1];
  assert.equal(group.matcher, undefined, "no matcher: every tool");
  assert.deepEqual(group.hooks, [{ type: "command", command: process.execPath.replaceAll("\\", "/"), args: [launcher(), "hook", "claude", "tool"], timeout: 15 }]);
  assert.equal(setToolHook(true, opts).status, "present");
  assert.equal(installHooks("claude", opts).status, "present", "a join leaves it alone");
  assert.equal(hooksStatus("claude", opts).status, "present");
  assert.equal(setToolHook(false, opts).status, "removed");
  assert.equal(text("claude"), withOther, "taken out, the rest is as it was");
  assert.equal(setToolHook(false, opts).status, "missing");
  put("claude", joined);
  setToolHook(true, opts);
  assert.equal(setToolHook(false, opts).status, "removed");
  assert.equal(json("claude").hooks.PostToolUse, undefined);

  // One whose node is gone is put in again, by the next join too; uninstall takes it out with the rest.
  setToolHook(true, opts);
  const stale = json("claude");
  stale.hooks.PostToolUse[0].hooks[0].command = path.join(home, "old", "node.exe");
  put("claude", JSON.stringify(stale));
  assert.equal(installHooks("claude", opts).status, "installed");
  assert.equal(mine()[0].command, process.execPath.replaceAll("\\", "/"));
  assert.equal(uninstallHooks("claude", opts).status, "removed");
  assert.equal(existsSync(file("claude")) ? json("claude").hooks : undefined, undefined);
  assert.equal(setToolHook(true, { ...opts, dryRun: true }).status, "installed");
  assert.equal(existsSync(file("claude")) ? json("claude").hooks : undefined, undefined, "a dry run writes nothing");
});
