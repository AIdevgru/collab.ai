// Use case: tests/use-cases/collab-install.md
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BIN, HOME } from "../helpers/world.mjs";
import { HOOK_TOOLS } from "../../skills/collab/lib/hookinstall.mjs";

const INSTALL = fileURLToPath(new URL("../../scripts/install.mjs", import.meta.url));
const MINE = { hooks: { Stop: [{ hooks: [{ type: "command", command: "my-own" }] }] }, theme: "dark" };
let n = 0;

// A home with the folders of these tools, and settings of Zach's own in each.
function newHome(tools = HOOK_TOOLS) {
  const home = path.join(HOME, `install-${n++}`);
  const at = { claude: [".claude", "settings.json"], codex: [".codex", "hooks.json"], gemini: [".gemini", "settings.json"], opencode: [".config/opencode", "opencode.json"] };
  mkdirSync(home);
  for (const t of tools) {
    mkdirSync(path.join(home, at[t][0]), { recursive: true });
    writeFileSync(path.join(home, at[t][0], at[t][1]), `${JSON.stringify(MINE, null, 2)}\n`);
  }
  return home;
}

const env = () => {
  const e = { ...process.env };
  delete e.COLLAB_HOME;
  return e;
};
const installFrom = (script, home, ...args) => {
  const r = spawnSync(process.execPath, [script, "--home", home, ...args], { encoding: "utf8", env: env() });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r.stdout;
};
const install = (home, ...args) => installFrom(INSTALL, home, ...args);

// Everything below a folder: path -> text (links by what they point at).
function tree(dir, base = dir, out = {}) {
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const s = lstatSync(p);
    if (s.isSymbolicLink()) out[path.relative(base, p)] = "link";
    else if (s.isDirectory()) tree(p, base, out);
    else out[path.relative(base, p)] = readFileSync(p, "utf8");
  }
  return out;
}
const rel = (p) => p.split("/").join(path.sep);

test("1: a dry run changes nothing and says what it would do", () => {
  const home = newHome();
  const was = tree(home);
  const out = install(home, "--dry-run");
  assert.deepEqual(tree(home), was);
  for (const tool of HOOK_TOOLS) assert.match(out, new RegExp(`${tool}'s between-turns hook`));
});

test("2-5: skill, launcher, commands and hooks, once", () => {
  const home = newHome();
  const out = install(home);
  const t = tree(home);
  for (const p of [".claude/skills/collab", ".codex/skills/collab", ".gemini/skills/collab", ".collab/skill"]) assert.equal(t[rel(p)], "link", p);
  assert.match(t[rel(".gemini/commands/collab.toml")], /\{\{args\}\}/);
  assert.match(t[rel(".config/opencode/commands/collab.md")], /\$ARGUMENTS/);
  assert.match(t[rel(".claude/settings.json")], /"listen"/);
  assert.match(t[rel(".codex/hooks.json")], /hook codex stop/);
  assert.match(t[rel(".gemini/settings.json")], /hook gemini stop/);
  assert.match(t[rel(".config/opencode/plugins/collab.js")], /export default plugin/);
  assert.match(out, /type \/hooks and trust collab's entries/);
  assert.match(out, /Gemini CLI loads it at its next start/);

  install(home);
  const again = tree(home);
  delete t[rel(".collab/install.json")]; // carries the time
  delete again[rel(".collab/install.json")];
  assert.deepEqual(again, t);

  const launcher = path.join(home, ".collab", "bin", "collab.mjs");
  for (const p of [".claude/settings.json", ".codex/hooks.json", ".gemini/settings.json", ".config/opencode/plugins/collab.js"]) assert.ok(t[rel(p)].includes(JSON.stringify(launcher.replaceAll("\\", "/")).slice(1, -1)), p);
  const stop = JSON.parse(t[rel(".claude/settings.json")]).hooks.Stop.at(-1).hooks[0];
  const r = spawnSync(stop.command, stop.args, { cwd: home, input: JSON.stringify({ session_id: "nobody" }), encoding: "utf8", env: { ...env(), HOME: home, USERPROFILE: home } });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
});

test("3: a tool that isn't here gets nothing", () => {
  const home = newHome(["claude"]);
  install(home);
  for (const p of [".codex", ".gemini", ".config"]) assert.equal(existsSync(path.join(home, p)), false, p);
});

test("6: a command of the user's own is left alone", () => {
  const home = newHome();
  const file = path.join(home, ".gemini", "commands", "collab.toml");
  mkdirSync(path.dirname(file));
  writeFileSync(file, 'prompt = "mine"\n');
  assert.match(install(home), /it is a command of your own/);
  assert.equal(readFileSync(file, "utf8"), 'prompt = "mine"\n');
  install(home, "--uninstall");
  assert.equal(readFileSync(file, "utf8"), 'prompt = "mine"\n');
});

test("7: settings that can't be parsed stay exactly as they are", () => {
  const home = newHome();
  const file = path.join(home, ".gemini", "settings.json");
  writeFileSync(file, "{ // mine\n}\n");
  assert.match(install(home), /left .*settings\.json alone[\s\S]*hooks install gemini/);
  assert.equal(readFileSync(file, "utf8"), "{ // mine\n}\n");
});

test("8: without hooks", () => {
  const home = newHome();
  install(home, "--no-hooks");
  const t = tree(home);
  assert.equal(t[rel(".claude/skills/collab")], "link");
  assert.deepEqual(JSON.parse(t[rel(".claude/settings.json")]), MINE);
});

test("9: collab hooks shows and removes them", () => {
  const home = newHome();
  install(home);
  const e = { ...env(), HOME: home, USERPROFILE: home };
  const run = (...a) => spawnSync(process.execPath, [BIN, "hooks", ...a], { cwd: home, encoding: "utf8", env: e }).stdout;
  assert.match(run(), /Claude Code: in place.*\nCodex: in place.*\nGemini CLI: in place.*\nopencode: in place/);
  assert.match(run("uninstall", "codex"), /Codex: removed/);
  assert.match(run("status", "codex"), /Codex: not installed/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, ".codex", "hooks.json"), "utf8")), MINE);
});

test("10: uninstall leaves the machine as it was", () => {
  const home = newHome();
  mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  const was = tree(home);
  install(home);
  assert.equal(tree(home)[rel(".gemini/config/skills/collab")], "link");
  const skillsJson = JSON.parse(tree(home)[rel(".gemini/config/skills.json")]);
  assert.equal(skillsJson.entries.length, 1);
  install(home, "--uninstall");
  assert.deepEqual(tree(home), was);
});

test("11: the skill names only commands that exist", () => {
  const skill = readFileSync(new URL("../../skills/collab/SKILL.md", import.meta.url), "utf8");
  const help = spawnSync(process.execPath, [BIN, "help"], { encoding: "utf8", cwd: HOME }).stdout;
  const named = [...skill.matchAll(/`collab (\w+)/g), ...skill.matchAll(/^collab (\w+)/gm)].map((m) => m[1]);
  assert.ok(named.length > 12, `found ${named.length}`);
  for (const cmd of new Set(named)) assert.match(help, new RegExp(`\\b${cmd}\\b`), cmd);
  for (const [, flag] of skill.matchAll(/ (--[a-z-]+)/g)) assert.ok(help.includes(flag) || ["--body-file", "--for"].includes(flag), flag);
  const meta = /^---\nname: collab\ndescription: "(.+)"\n---\n/.exec(skill.replace(/\r\n/g, "\n"));
  assert.ok(meta, "front matter");
  assert.ok(meta[1].length <= 1024, `the description has ${meta[1].length} characters`);
});

test("12: the README's two commands update a linked and a copied install", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const readme = readFileSync(path.join(root, "README.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(readme, /\n## Update\n[^#]+\ngit -C collab\.ai pull\nnode collab\.ai\/scripts\/install\.mjs\n/);

  const clone = path.join(HOME, "clone");
  for (const p of ["package.json", "scripts", "skills", "bots"]) cpSync(path.join(root, p), path.join(clone, p), { recursive: true });
  const script = path.join(clone, "scripts", "install.mjs");
  // What a pull changes in the clone.
  const pull = (version) => {
    for (const p of ["package.json", "skills/collab/lib/version.mjs"]) {
      const file = path.join(clone, p);
      writeFileSync(file, readFileSync(file, "utf8").replace(/"\d+\.\d+\.\d+"/, `"${version}"`));
    }
  };
  const version = (home) => spawnSync(process.execPath, [path.join(home, ".collab", "bin", "collab.mjs"), "--version"], { encoding: "utf8", cwd: home, env: { ...env(), HOME: home, USERPROFILE: home } }).stdout.trim();
  const recorded = (home) => JSON.parse(readFileSync(path.join(home, ".collab", "install.json"), "utf8")).version;
  const settings = (home) => HOOK_TOOLS.map((t) => readFileSync(path.join(home, ...{ claude: [".claude", "settings.json"], codex: [".codex", "hooks.json"], gemini: [".gemini", "settings.json"], opencode: [".config", "opencode", "opencode.json"] }[t]), "utf8"));

  pull("0.0.1");
  const [linked, copied] = [newHome(), newHome()];
  installFrom(script, linked);
  installFrom(script, copied, "--copy");
  const was = [settings(linked), settings(copied)];
  assert.deepEqual([version(linked), version(copied)], ["collab 0.0.1", "collab 0.0.1"]);

  pull("0.0.2");
  assert.deepEqual([version(linked), version(copied)], ["collab 0.0.2", "collab 0.0.1"], "a copy needs the installer");
  installFrom(script, linked);
  installFrom(script, copied, "--copy");
  for (const home of [linked, copied]) assert.deepEqual([version(home), recorded(home)], ["collab 0.0.2", "0.0.2"]);
  assert.deepEqual([settings(linked), settings(copied)], was);
});
