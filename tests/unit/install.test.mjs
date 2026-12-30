import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SKILL, SKILLS_DIR, antigravitySkillsPath, install, linkTarget, uninstall } from "../../scripts/install.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_CLI = path.join(REPO, "scripts", "install.mjs");
const VERSION = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8")).version;
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const same = (a, b) => realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();

// Every link under home is removed before the recursive rm, so a junction can never take SKILL with it.
function cleanup(home) {
  for (const rel of [".claude/skills/collab", ".codex/skills/collab", ".gemini/skills/collab", ".gemini/config/skills/collab", ".collab/skill"]) {
    const p = path.join(home, rel);
    if (isLink(p)) unlinkSync(p);
  }
  rmSync(home, { recursive: true, force: true });
}

function withHome(fn, { codex = true, gemini = false, antigravity = false } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "collab-install-"));
  if (codex) mkdirSync(path.join(home, ".codex"));
  if (gemini || antigravity) mkdirSync(path.join(home, ".gemini"));
  if (antigravity) mkdirSync(path.join(home, ".gemini", typeof antigravity === "string" ? antigravity : "config"));
  try {
    return fn(home);
  } finally {
    cleanup(home);
  }
}

afterEach(() => {
  assert.ok(existsSync(path.join(SKILL, "SKILL.md")), "skills/collab/SKILL.md must survive every test");
});

const dests = (home) => ({
  claude: path.join(home, ".claude", "skills", "collab"),
  codex: path.join(home, ".codex", "skills", "collab"),
  skill: path.join(home, ".collab", "skill"),
});

describe("install", () => {
  test("fresh install links all three places to SKILL", () =>
    withHome((home) => {
      const r = install({ home });
      assert.equal(r.ok, true);
      for (const d of Object.values(dests(home))) {
        assert.ok(isLink(d), `${d} is a link`);
        assert.ok(same(d, SKILL));
      }
    }));

  test("with ~/.gemini links Gemini CLI, and with Antigravity also links ~/.gemini/config/skills/collab and writes skills.json", () => {
    withHome(
      (home) => {
        const r = install({ home });
        assert.equal(r.ok, true);
        const geminiSkill = path.join(home, ".gemini", "skills", "collab");
        assert.ok(isLink(geminiSkill), "gemini skill is a link");
        assert.ok(same(geminiSkill, SKILL));
        assert.equal(existsSync(path.join(home, ".gemini", "config")), false);
        assert.equal(r.manifest.links.length, 4);
      },
      { gemini: true },
    );
    for (const marker of ["config", "antigravity", "antigravity-cli"]) {
      withHome(
        (home) => {
          const r = install({ home });
          assert.equal(r.ok, true);
          const geminiSkill = path.join(home, ".gemini", "skills", "collab");
          const agySkill = path.join(home, ".gemini", "config", "skills", "collab");
          const skillsJson = path.join(home, ".gemini", "config", "skills.json");
          assert.ok(isLink(geminiSkill), `${marker}: gemini skill is a link`);
          assert.ok(isLink(agySkill), `${marker}: antigravity skill is a link`);
          assert.ok(same(geminiSkill, SKILL));
          assert.ok(same(agySkill, SKILL));
          assert.equal(r.manifest.links.length, 5);
          assert.deepEqual(JSON.parse(readFileSync(skillsJson, "utf8")), {
            entries: [{ path: antigravitySkillsPath(SKILLS_DIR, home) }],
          });
          // Re-running is idempotent and keeps created: true
          const r2 = install({ home });
          assert.ok(r2.actions.includes(`already registered: ${skillsJson}`));
          assert.equal(JSON.parse(readFileSync(skillsJson, "utf8")).entries.length, 1);
          uninstall({ home });
          assert.equal(lstatOrNull(geminiSkill), null);
          assert.equal(lstatOrNull(agySkill), null);
          assert.equal(existsSync(skillsJson), false);
        },
        { antigravity: marker },
      );
    }
  });

  test("Antigravity skills.json merges with existing config, preserves user entries on uninstall, and leaves invalid JSON alone", () => {
    withHome(
      (home) => {
        const skillsJson = path.join(home, ".gemini", "config", "skills.json");
        const existing = {
          inherits: [{ path: "~/shared/skills.json" }],
          entries: [{ path: "~/my-skills" }],
        };
        writeFileSync(skillsJson, JSON.stringify(existing, null, 2) + "\n");
        const r = install({ home });
        assert.equal(r.ok, true);
        assert.deepEqual(JSON.parse(readFileSync(skillsJson, "utf8")), {
          inherits: [{ path: "~/shared/skills.json" }],
          entries: [{ path: "~/my-skills" }, { path: antigravitySkillsPath(SKILLS_DIR, home) }],
        });
        uninstall({ home });
        assert.deepEqual(JSON.parse(readFileSync(skillsJson, "utf8")), existing);
      },
      { antigravity: "config" },
    );

    // User adds another entry after a fresh install: uninstall keeps their entry
    withHome(
      (home) => {
        const skillsJson = path.join(home, ".gemini", "config", "skills.json");
        install({ home });
        const doc = JSON.parse(readFileSync(skillsJson, "utf8"));
        doc.entries.push({ path: "~/later-skills" });
        writeFileSync(skillsJson, JSON.stringify(doc, null, 2) + "\n");
        uninstall({ home });
        assert.deepEqual(JSON.parse(readFileSync(skillsJson, "utf8")), {
          entries: [{ path: "~/later-skills" }],
        });
      },
      { antigravity: "config" },
    );

    // Unparseable skills.json is left untouched with a note
    withHome(
      (home) => {
        const skillsJson = path.join(home, ".gemini", "config", "skills.json");
        writeFileSync(skillsJson, "{ // user comment\n}\n");
        const r = install({ home });
        assert.equal(r.ok, true);
        assert.equal(readFileSync(skillsJson, "utf8"), "{ // user comment\n}\n");
        assert.ok(r.notes.some((n) => n.includes("skills.json") && n.includes("by hand")));
      },
      { antigravity: "config" },
    );

    // --copy does not create skills.json and cleans up an earlier link-mode entry
    withHome(
      (home) => {
        const skillsJson = path.join(home, ".gemini", "config", "skills.json");
        install({ home, copy: true });
        assert.equal(existsSync(skillsJson), false);
        install({ home });
        assert.equal(existsSync(skillsJson), true);
        install({ home, copy: true });
        assert.equal(existsSync(skillsJson), false);
      },
      { antigravity: "config" },
    );

    // --dry-run does not create skills.json
    withHome(
      (home) => {
        const skillsJson = path.join(home, ".gemini", "config", "skills.json");
        const r = install({ home, dryRun: true });
        assert.equal(existsSync(skillsJson), false);
        assert.ok(r.actions.some((a) => a.startsWith("[dry run] would register") && a.includes("skills.json")));
      },
      { antigravity: "config" },
    );
  });

  test("antigravitySkillsPath uses ~/... when inside home and forward slashes otherwise", () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "collab-agy-home-"));
    try {
      const inner = path.join(fakeHome, "Projects", "collab.ai", "skills");
      mkdirSync(inner, { recursive: true });
      assert.equal(antigravitySkillsPath(inner, fakeHome), "~/Projects/collab.ai/skills");
      const outer = antigravitySkillsPath(SKILLS_DIR, fakeHome);
      assert.equal(outer.includes("\\"), false);
      assert.equal(outer.startsWith("~/"), false);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("without ~/.codex only two links and a skip message", () =>
    withHome(
      (home) => {
        const r = install({ home });
        const d = dests(home);
        assert.ok(isLink(d.claude) && isLink(d.skill));
        assert.equal(existsSync(path.join(home, ".codex")), false);
        assert.ok(r.notes.includes("Codex not found (no ~/.codex); skipped"));
        assert.equal(r.manifest.links.length, 2);
      },
      { codex: false },
    ));

  test("running again is a no-op", () =>
    withHome((home) => {
      install({ home });
      const m1 = readFileSync(path.join(home, ".collab", "install.json"), "utf8");
      const r = install({ home });
      assert.equal(r.actions.filter((a) => a.startsWith("already linked")).length, 3);
      assert.equal(r.actions.some((a) => /back up|replace|link .* ->/.test(a)), false);
      assert.deepEqual(JSON.parse(readFileSync(path.join(home, ".collab", "install.json"), "utf8")).backups, JSON.parse(m1).backups);
      assert.deepEqual(readdirSync(path.join(home, ".claude", "skills")), ["collab"]);
    }));

  test("a stale link is replaced", () =>
    withHome((home) => {
      const other = mkdtempSync(path.join(tmpdir(), "collab-other-"));
      try {
        writeFileSync(path.join(other, "keep.txt"), "x");
        const d = dests(home);
        mkdirSync(path.dirname(d.claude), { recursive: true });
        symlinkSync(other, d.claude, process.platform === "win32" ? "junction" : "dir");
        assert.ok(!same(d.claude, SKILL));
        install({ home });
        assert.ok(same(d.claude, SKILL));
        assert.ok(existsSync(path.join(other, "keep.txt")), "the old link's target is untouched");
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    }));

  test("a real directory at the destination is backed up", () =>
    withHome((home) => {
      const d = dests(home);
      mkdirSync(d.claude, { recursive: true });
      writeFileSync(path.join(d.claude, "mine.txt"), "mine");
      const r = install({ home });
      assert.ok(isLink(d.claude));
      const bak = r.manifest.backups.find((b) => b.startsWith(d.claude + ".bak-"));
      assert.ok(bak, "backup recorded");
      assert.match(path.basename(bak), /^collab\.bak-\d{14}/);
      assert.equal(readFileSync(path.join(bak, "mine.txt"), "utf8"), "mine");
    }));

  test("the launcher prints the version through the link", () =>
    withHome((home) => {
      install({ home });
      const launcher = path.join(home, ".collab", "bin", "collab.mjs");
      const text = readFileSync(launcher, "utf8");
      assert.ok(text.startsWith("#!/usr/bin/env node\n"));
      assert.ok(text.includes('await import(new URL("../skill/bin/collab.mjs", import.meta.url));'));
      const r = spawnSync(process.execPath, [launcher, "--version"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), `collab ${VERSION}`);
    }));

  test("shims exist and collab.cmd uses CRLF", () =>
    withHome((home) => {
      install({ home });
      const bin = path.join(home, ".collab", "bin");
      const sh = readFileSync(path.join(bin, "collab"), "utf8");
      assert.equal(sh, '#!/bin/sh\nexec node "$HOME/.collab/bin/collab.mjs" "$@"\n');
      if (process.platform !== "win32") assert.equal(lstatSync(path.join(bin, "collab")).mode & 0o777, 0o755);
      const cmd = readFileSync(path.join(bin, "collab.cmd"), "utf8");
      assert.equal(cmd, '@node "%USERPROFILE%\\.collab\\bin\\collab.mjs" %*\r\n');
      assert.equal(cmd.replace(/\r\n/g, "").includes("\n"), false);
    }));

  test("the manifest has the expected shape", () =>
    withHome((home) => {
      install({ home });
      const m = JSON.parse(readFileSync(path.join(home, ".collab", "install.json"), "utf8"));
      assert.equal(m.version, VERSION);
      assert.equal(m.repo, REPO);
      assert.equal(m.mode, "link");
      assert.ok(!Number.isNaN(Date.parse(m.installedAt)));
      assert.equal(m.links.length, 3);
      for (const l of m.links) {
        assert.ok(path.isAbsolute(l.dest));
        assert.equal(l.src, SKILL);
        assert.equal(l.kind, "link");
      }
      assert.deepEqual(m.files.map((f) => path.basename(f)), ["collab.mjs", "collab", "collab.cmd"]);
      assert.deepEqual(m.backups, []);
    }));

  test("--copy copies, is re-runnable, and replaces only its own copy", () =>
    withHome((home) => {
      const d = dests(home);
      install({ home, copy: true });
      for (const p of Object.values(d)) {
        assert.equal(isLink(p), false);
        assert.ok(existsSync(path.join(p, "SKILL.md")));
      }
      const m = JSON.parse(readFileSync(path.join(home, ".collab", "install.json"), "utf8"));
      assert.equal(m.mode, "copy");
      assert.ok(m.links.every((l) => l.kind === "copy"));
      writeFileSync(path.join(d.claude, "stray.txt"), "ours, will be replaced");
      const r = install({ home, copy: true });
      assert.equal(existsSync(path.join(d.claude, "stray.txt")), false);
      assert.deepEqual(r.manifest.backups, [], "own previous copy is deleted, not backed up");
      assert.ok(existsSync(path.join(SKILL, "SKILL.md")));
    }));

  test("--copy brings the chat bots, which find the copied core; linking again takes that copy out", () =>
    withHome((home) => {
      install({ home, copy: true });
      const bots = path.join(home, ".collab", "bots");
      const r = spawnSync(process.execPath, [path.join(home, ".collab", "bin", "collab.mjs"), "bot"], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, COLLAB_HOME: path.join(home, ".collab") }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Slack: not set up/);
      install({ home });
      assert.equal(existsSync(bots), false);
      install({ home, copy: true });
      uninstall({ home });
      assert.equal(existsSync(bots), false);
    }));

  test("--dry-run changes nothing", () =>
    withHome((home) => {
      const r = install({ home, dryRun: true });
      assert.ok(r.actions.length > 0);
      assert.ok(r.actions.every((a) => a.startsWith("[dry run] would ") || a.startsWith("already")));
      assert.deepEqual(readdirSync(home), [".codex"]);
      install({ home });
      const r2 = uninstall({ home, dryRun: true });
      assert.ok(r2.actions.length > 0);
      assert.ok(isLink(dests(home).claude));
      assert.ok(existsSync(path.join(home, ".collab", "install.json")));
    }));

  test("the CLI honors --home, --json, --dry-run and exits 0", () =>
    withHome((home) => {
      const dry = spawnSync(process.execPath, [INSTALL_CLI, "--home", home, "--dry-run", "--json"], { encoding: "utf8" });
      assert.equal(dry.status, 0, dry.stderr);
      const j = JSON.parse(dry.stdout);
      assert.equal(j.ok, true);
      assert.ok(Array.isArray(j.actions) && j.actions.length > 0);
      assert.equal(existsSync(path.join(home, ".collab")), false);
      const run = spawnSync(process.execPath, [INSTALL_CLI, "--home", home], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(isLink(dests(home).claude));
      const bad = spawnSync(process.execPath, [INSTALL_CLI, "--nope"], { encoding: "utf8" });
      assert.equal(bad.status, 1);
    }));
});

describe("uninstall", () => {
  test("removes only manifest items and keeps runs/ agents/ archive/", () =>
    withHome((home) => {
      install({ home });
      const c = path.join(home, ".collab");
      for (const d of ["runs", "agents", "archive"]) {
        mkdirSync(path.join(c, d), { recursive: true });
        writeFileSync(path.join(c, d, "keep.txt"), d);
      }
      writeFileSync(path.join(c, "bin", "mine.txt"), "not ours");
      writeFileSync(path.join(home, ".claude", "skills", "other.txt"), "not ours");
      const r = uninstall({ home });
      assert.ok(r.actions.length >= 6);
      const d = dests(home);
      for (const p of Object.values(d)) assert.equal(lstatOrNull(p), null);
      assert.ok(existsSync(path.join(SKILL, "SKILL.md")) && existsSync(path.join(SKILL, "bin", "collab.mjs")), "link targets survive");
      for (const f of ["collab.mjs", "collab", "collab.cmd"]) assert.equal(existsSync(path.join(c, "bin", f)), false);
      assert.equal(existsSync(path.join(c, "install.json")), false);
      for (const x of ["runs", "agents", "archive"]) assert.equal(readFileSync(path.join(c, x, "keep.txt"), "utf8"), x);
      assert.ok(existsSync(path.join(c, "bin", "mine.txt")));
      assert.ok(existsSync(path.join(home, ".claude", "skills", "other.txt")));
    }));

  test("copy mode uninstall deletes the copies; link mode never deletes a real directory", () =>
    withHome((home) => {
      install({ home, copy: true });
      uninstall({ home });
      for (const p of Object.values(dests(home))) assert.equal(lstatOrNull(p), null);
      install({ home });
      const d = dests(home);
      unlinkSync(d.claude);
      mkdirSync(d.claude);
      writeFileSync(path.join(d.claude, "user.txt"), "u");
      const r = uninstall({ home });
      assert.ok(existsSync(path.join(d.claude, "user.txt")));
      assert.ok(r.notes.some((n) => n.includes("not a link we made")));
    }));

  test("stops the chat bots, and says that their tokens are still there", () =>
    withHome((home) => {
      install({ home });
      const dir = path.join(home, ".collab", "chat", "slack");
      mkdirSync(dir, { recursive: true });
      for (const f of ["bot.json", "creds.json"]) writeFileSync(path.join(dir, f), "{}");
      const dry = uninstall({ home, dryRun: true });
      assert.ok(dry.actions.some((a) => /would stop the slack bot/.test(a)) && existsSync(path.join(dir, "bot.json")));
      const r = uninstall({ home });
      assert.equal(existsSync(path.join(dir, "bot.json")), false, "a bot ends when its claim is gone");
      assert.ok(existsSync(path.join(dir, "creds.json")));
      assert.ok(r.notes.some((n) => /the slack bot's tokens are still in/.test(n)));
    }));

  test("ignores manifest paths outside home", () =>
    withHome((home) => {
      install({ home });
      const outside = mkdtempSync(path.join(tmpdir(), "collab-outside-"));
      try {
        writeFileSync(path.join(outside, "x.txt"), "x");
        const outsideSkills = path.join(outside, "skills.json");
        writeFileSync(outsideSkills, JSON.stringify({ entries: [{ path: antigravitySkillsPath(SKILLS_DIR, home) }] }));
        const mp = path.join(home, ".collab", "install.json");
        const m = JSON.parse(readFileSync(mp, "utf8"));
        m.files.push(path.join(outside, "x.txt"));
        m.links.push({ dest: outside, src: SKILL, kind: "copy" });
        m.antigravitySkills = { file: outsideSkills, path: antigravitySkillsPath(SKILLS_DIR, home), created: true };
        writeFileSync(mp, JSON.stringify(m));
        uninstall({ home });
        assert.ok(existsSync(path.join(outside, "x.txt")));
        assert.ok(existsSync(outsideSkills));
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }));

  test("with no manifest it does nothing", () =>
    withHome((home) => {
      const r = uninstall({ home });
      assert.equal(r.ok, true);
      assert.equal(r.actions.length, 0);
    }));
});

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

test("linkTarget is null for a real directory", () => {
  assert.equal(linkTarget(SKILL), null);
});
