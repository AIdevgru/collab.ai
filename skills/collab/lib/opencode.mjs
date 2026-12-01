// The opencode plugin, for opencode 1 and 2. opencode loads it from ~/.config/opencode/plugins/
// collab.js, a shim that imports this file (hookinstall.mjs writes it). It only passes events on:
// everything is done by `collab hook opencode ...`, in a process of its own.
//
// Between two turns of a session, one listener process waits for that session's mail. When it
// prints something, that text becomes the session's next turn. A session that hasn't joined has no
// listener: the process sees that and exits at once.

import { spawn } from "node:child_process";
import { TOKEN_RE } from "./machine.mjs";

// Runs `collab hook opencode <event>` and resolves with what it printed. Never rejects.
function hook(opts, event, input) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(opts.node, [opts.launcher, "hook", "opencode", event], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve("");
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out.trim()));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

export function plugin(opts) {
  const run = opts.run ?? ((event, input) => hook(opts, event, input));
  const listening = new Set();
  const children = new Set(); // sessions of subagents: their parent has the inbox
  const bound = new Set();

  // Waits for mail of an idle session; `say` gives the text to it.
  async function idle(session_id, say) {
    if (!session_id || children.has(session_id) || listening.has(session_id)) return;
    listening.add(session_id);
    let text = "";
    try {
      text = await run("listen", { session_id });
    } finally {
      listening.delete(session_id);
    }
    if (!text) return;
    try {
      await say(text);
    } catch {
      // the message is still in the inbox
    }
  }

  const prompted = (session_id, text) => run("prompt", { session_id, prompt: String(text ?? "") });

  // A join's token in a command's output says which session joined.
  async function sawOutput(session_id, output, say) {
    const tokens = String(output ?? "").match(TOKEN_RE);
    if (!session_id || !tokens || children.has(session_id)) return;
    const fresh = tokens.filter((t) => !bound.has(t));
    if (!fresh.length) return;
    fresh.forEach((t) => bound.add(t));
    await run("bind", { session_id, bind_text: fresh.join(" ") });
    void idle(session_id, say);
  }

  return {
    id: "collab",

    // opencode 1
    async server({ client }) {
      const say = (id) => (text) => client.session.promptAsync({ path: { id }, body: { parts: [{ type: "text", text }] } });
      return {
        // Tells collab, in the shell, which session it runs in.
        "shell.env": async (input, output) => {
          if (input?.sessionID) output.env.COLLAB_OPENCODE_SESSION = input.sessionID;
        },
        "chat.message": async (input, output) => {
          const text = (output?.parts ?? []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
          if (input?.sessionID) void prompted(input.sessionID, text);
        },
        "tool.execute.after": async (input, output) => {
          await sawOutput(input?.sessionID, output?.output, say(input?.sessionID));
        },
        event: async ({ event }) => {
          const info = event?.properties?.info;
          if (event?.type === "session.created" && info?.parentID) children.add(info.id);
          if (event?.type === "session.deleted" && info?.id) children.delete(info.id);
          const id = event?.properties?.sessionID;
          if (event?.type === "session.idle") void idle(id, say(id));
        },
      };
    },

    // opencode 2. Version 1 calls this too, with a context that has no session hooks.
    async setup(ctx) {
      if (typeof ctx?.session?.hook !== "function") return;
      const say = (sessionID) => (text) => ctx.session.synthetic({ sessionID, text });
      const on = (domain, name, fn) => {
        try {
          domain?.hook?.(name, async (event) => {
            await fn(event);
          });
        } catch {
          // a hook this version doesn't have
        }
      };
      on(ctx.session, "prompt", (e) => { void prompted(e?.sessionID, e?.prompt?.text ?? ""); });
      on(ctx.session, "experimental.idle", (e) => {
        const busy = Array.isArray(e?.background) ? e.background.length > 0 : Boolean(e?.background);
        if (!busy) void idle(e?.sessionID, say(e?.sessionID));
      });
      on(ctx.tool, "execute.after", (e) => sawOutput(e?.sessionID, JSON.stringify(e?.result ?? e?.output ?? ""), say(e?.sessionID)));
    },
  };
}
