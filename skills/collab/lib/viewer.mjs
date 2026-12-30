// What the scripts next door (scripts/*.mjs) need from the core, in one place.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { iso } from "./clock.mjs";
import { EXIT, fail } from "./errors.mjs";
import * as status from "./status.mjs";

export { iso } from "./clock.mjs";
export * as inbox from "./inbox.mjs";
export * as tasks from "./tasks.mjs";
export { bar, fit, percent, view, wrap } from "./taskview.mjs";

// --since, 7 days unless it is given: { at, label }.
export const since = (flags) => status.sinceOf(flags.since ?? "7d", Date.parse(iso())) ?? fail(EXIT.PRECONDITION, "--since takes a time like 45m, 2h, 3d or 1w, a date like 2026-12-01, or all");

// Runs `collab <flag> ...` when the script itself was started: node dashboard.mjs [options]. A script
// doesn't wait for this: the command imports it again, and would wait for it in turn.
export async function runAlone(url, flag) {
  let main = false;
  try {
    main = realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(url));
  } catch {
    // no file was started (node -e), or it is gone
  }
  if (!main) return;
  const cli = await import("./cli.mjs");
  process.exitCode = await cli.main([flag, ...process.argv.slice(2)]);
}
