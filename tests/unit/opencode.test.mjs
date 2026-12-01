import assert from "node:assert/strict";
import { test } from "node:test";
import { plugin } from "../../skills/collab/lib/opencode.mjs";

const TOKEN = `collab-bind-${"a1".repeat(12)}`;
const soon = () => new Promise((r) => setTimeout(r, 20));

// A plugin whose `collab hook` is this recorder; `answers` is what the listener prints, in order.
function rig(answers = []) {
  const calls = [];
  const run = async (event, input) => {
    calls.push([event, input]);
    return event === "listen" ? answers.shift() ?? "" : "";
  };
  return { calls, p: plugin({ node: "n", launcher: "l", run }), events: (name) => calls.filter(([e]) => e === name) };
}

async function v1(r) {
  const said = [];
  const client = { session: { promptAsync: async (m) => { said.push(m); } } };
  return { hooks: await r.p.server({ client }), said };
}

test("v1: the shell knows its session, prompts are reported", async () => {
  const r = rig();
  const { hooks } = await v1(r);
  const out = { env: { A: "1" } };
  await hooks["shell.env"]({ sessionID: "ses_1" }, out);
  assert.deepEqual(out.env, { A: "1", COLLAB_OPENCODE_SESSION: "ses_1" });
  await hooks["shell.env"]({}, out);
  await hooks["chat.message"]({ sessionID: "ses_1" }, { parts: [{ type: "text", text: "hello" }, { type: "file" }] });
  assert.deepEqual(r.calls, [["prompt", { session_id: "ses_1", prompt: "hello" }]]);
});

test("v1: an idle session listens, and what arrives becomes its next turn", async () => {
  const r = rig(["[collab] Waiting in your inbox"]);
  const { hooks, said } = await v1(r);
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } });
  await soon();
  assert.deepEqual(said, [{ path: { id: "ses_1" }, body: { parts: [{ type: "text", text: "[collab] Waiting in your inbox" }] } }]);
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_1" } } });
  await soon();
  assert.equal(said.length, 1, "nothing arrived, nothing said");
  assert.equal(r.events("listen").length, 2);
});

test("one listener per session at a time, none for a subagent's session", async () => {
  let free;
  const gate = new Promise((res) => { free = res; });
  const calls = [];
  const p = plugin({ run: async (event, input) => { calls.push(input.session_id); await gate; return ""; } });
  const hooks = await p.server({ client: {} });
  const idle = (id) => hooks.event({ event: { type: "session.idle", properties: { sessionID: id } } });
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "sub", parentID: "ses_1" } } } });
  await idle("ses_1");
  await idle("ses_1");
  await idle("sub");
  await idle(undefined);
  assert.deepEqual(calls, ["ses_1"]);
  free();
  await soon();
  await idle("ses_1");
  assert.deepEqual(calls, ["ses_1", "ses_1"]);
});

test("a join's token in a command's output binds the session once", async () => {
  const r = rig();
  const { hooks } = await v1(r);
  const after = (id, output) => hooks["tool.execute.after"]({ sessionID: id }, { output });
  await after("ses_1", "nothing here");
  await after("ses_1", `You are x\n(${TOKEN}: ...)`);
  await after("ses_2", `(${TOKEN}: shown again)`);
  assert.deepEqual(r.events("bind"), [["bind", { session_id: "ses_1", bind_text: TOKEN }]]);
  await soon();
  assert.equal(r.events("listen").length, 1, "and it listens from then on");
});

test("v2: session hooks, with synthetic turns", async () => {
  const r = rig(["wake up"]);
  const on = {};
  const said = [];
  const ctx = { session: { hook: (n, fn) => { on[n] = fn; }, synthetic: async (m) => { said.push(m); } }, tool: { hook: (n, fn) => { on[n] = fn; } } };
  await r.p.setup(ctx);
  await on.prompt({ sessionID: "s", prompt: { text: "hi" } });
  await on["experimental.idle"]({ sessionID: "s", background: [{ kind: "shell", sessionID: "s", shellID: "1", command: "x" }] });
  assert.equal(r.events("listen").length, 0, "work is still running in the background");
  await on["experimental.idle"]({ sessionID: "s", background: [] });
  await soon();
  assert.deepEqual(said, [{ sessionID: "s", text: "wake up" }]);
  await on["execute.after"]({ sessionID: "s", result: { output: `x ${TOKEN} y` } });
  assert.deepEqual(r.events("bind")[0][1], { session_id: "s", bind_text: TOKEN });
  assert.deepEqual(r.events("prompt")[0][1], { session_id: "s", prompt: "hi" });
});

test("v1 calls setup too: without session hooks it does nothing", async () => {
  for (const ctx of [undefined, {}, { session: {} }]) await rig().p.setup(ctx);
});

test("a hook this version of opencode doesn't have is no error", async () => {
  const ctx = { session: { hook: (n) => { if (n !== "prompt") throw new Error("unknown hook"); } } };
  await rig().p.setup(ctx);
});

test("a session that is gone when the mail arrives is no error, and a missing program neither", async () => {
  const r = rig(["text"]);
  const hooks = await r.p.server({ client: { session: { promptAsync: async () => { throw new Error("gone"); } } } });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s" } } });
  await soon();
  const real = plugin({ node: "no-such-program-here", launcher: "x" });
  const h = await real.server({ client: {} });
  await h.event({ event: { type: "session.idle", properties: { sessionID: "s" } } });
  await soon();
});

test("whatever opencode's own calls do, nothing is thrown into it", async () => {
  const lost = [];
  const on = (e) => lost.push(e);
  process.on("unhandledRejection", on);
  try {
    const idle1 = { event: { type: "session.idle", properties: { sessionID: "ses_1" } } };
    for (const client of [{}, { session: {} }, { session: { promptAsync: () => undefined } }, { session: { promptAsync: () => { throw new Error("no"); } } }, { session: { promptAsync: async () => { throw new Error("no"); } } }]) {
      const hooks = await rig(["mail"]).p.server({ client });
      await hooks.event(idle1);
      await soon();
    }
    for (const synthetic of [() => undefined, () => { throw new Error("no"); }, async () => { throw new Error("no"); }]) {
      let idle;
      await rig(["mail"]).p.setup({ session: { hook: (name, fn) => { if (name === "experimental.idle") idle = fn; }, synthetic } });
      await idle({ sessionID: "ses_2" });
      await soon();
    }
  } finally {
    process.off("unhandledRejection", on);
  }
  assert.deepEqual(lost, []);
});
