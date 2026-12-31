import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

test("package is a zero-dependency ES module CLI named collab", () => {
  assert.equal(pkg.type, "module");
  assert.equal(pkg.bin.collab, "skills/collab/bin/collab.mjs");
  assert.equal(pkg.dependencies, undefined);
  assert.match(pkg.engines.node, />=22/);
});

test("the skill's VERSION matches package.json", async () => {
  const { VERSION } = await import("../../skills/collab/lib/version.mjs");
  const pkg = JSON.parse((await import("node:fs")).readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

test("docs/modules.md has every module, and none that is gone", () => {
  const root = new URL("../../", import.meta.url);
  const text = readFileSync(new URL("docs/modules.md", root), "utf8");
  const listed = (from, to) => [...text.slice(text.indexOf(from), to ? text.indexOf(to) : undefined).matchAll(/^\| (`.*?`) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([\w-]+\.mjs)`/g)].map((x) => x[1])).sort();
  const files = (dir) => readdirSync(new URL(dir, root)).filter((f) => f.endsWith(".mjs")).sort();
  assert.deepEqual(listed("| Module |", "### Scripts"), files("skills/collab/lib/"));
  assert.deepEqual(listed("### Scripts", "## The chat bots"), files("skills/collab/scripts/"));
  assert.deepEqual(listed("## The chat bots", "## Conventions"), files("bots/lib/"));
});
