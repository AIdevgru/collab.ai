#!/usr/bin/env node
// Hooks and the status line run all the time, in every session, so each loads only its own module.
// A hook must never block its tool: whatever goes wrong in it, even a file that doesn't load, it
// ends with exit 0 and says nothing.
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "hook") {
  try {
    let stdin;
    let skip = false;
    // Claude Code's check after each tool call runs on every tool call of every session, while any
    // participant on this machine has a usage limit: a session with no such participant reads its
    // own small files and stops here, before the hooks load.
    if (rest[0] === "claude" && rest[1] === "tool") {
      const { readFileSync } = await import("node:fs");
      const { participantsOf, sessionId } = await import("../lib/machine.mjs");
      stdin = readFileSync(0, "utf8");
      const id = sessionId("claude", JSON.parse(stdin || "{}")?.session_id);
      skip = !id || !participantsOf(id).some((p) => p.rec.usage?.limit);
    }
    if (skip) process.exitCode = 0;
    else {
      const { main } = await import("../lib/hooks.mjs");
      process.exitCode = await main(rest, stdin === undefined ? {} : { stdin: () => stdin });
    }
  } catch {
    if (rest[0] === "gemini") console.log("{}"); // Gemini CLI wants JSON, whatever happened
    process.exitCode = 0;
  }
} else if (cmd === "statusline") {
  const { main } = await import("../lib/statusline.mjs");
  process.exitCode = await main(rest);
} else {
  const { main } = await import("../lib/cli.mjs");
  process.exitCode = await main(process.argv.slice(2));
}
