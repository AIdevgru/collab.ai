import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ancestor, chain, startedAt } from "../../skills/collab/lib/procs.mjs";

const node = path.basename(process.execPath).replace(/\.exe$/i, "");

test("chain: this process first, then its parents", () => {
  const c = chain(process.pid, { depth: 2 });
  assert.ok(c.length >= 1);
  assert.equal(c[0].pid, process.pid);
  assert.match(c[0].name, new RegExp(`^${node}`, "i"));
  if (c.length > 1) assert.equal(c[1].pid, c[0].ppid);
  assert.deepEqual(chain(0), []);
  assert.deepEqual(chain(-5), []);
});

test("startedAt: when a process started", () => {
  const t = startedAt(process.pid);
  assert.ok(t !== null && t <= Date.now() + 1000 && t > Date.now() - 24 * 3_600_000, String(t));
});

test("ancestor: the nearest that matches, or null; only plain patterns", () => {
  assert.equal(ancestor(process.pid, `^${node}`)?.pid, process.pid);
  assert.equal(ancestor(process.pid, "^no-such-program-here$", { depth: 3 }), null);
  assert.throws(() => chain(process.pid, { stop: "x'; Remove-Item" }), /unsafe pattern/);
});
