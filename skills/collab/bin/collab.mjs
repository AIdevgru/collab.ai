#!/usr/bin/env node
// Hooks and the status line run all the time, in every session, so each loads only its own module.
// A hook must never block its tool: whatever goes wrong in it, even a file that doesn't load, it
// ends with exit 0 and says nothing.
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "hook") {
  try {
    const { main } = await import("../lib/hooks.mjs");
    process.exitCode = await main(rest);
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
