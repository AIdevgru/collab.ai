// The session's place in the collab, for Claude Code's status line: "(collab claude-otter, 2 open)".
// Nothing in a session that hasn't joined.
//
//   collab statusline [-- <another status line command…>]
//
// With a command after --, that command runs first with the same input (the JSON Claude Code
// sends), and the segment goes at the end of its last line. Fast and offline: it reads this
// machine's records, never git or GitHub. It never fails: whatever goes wrong, it prints what it
// has.

import { spawn } from "node:child_process";
import { iso } from "./clock.mjs";
import { participantsOf, readSummary, readTip, sessionId } from "./machine.mjs";

const INNER_TIMEOUT_MS = 10_000;
// Claude Code writes its JSON and closes stdin at once; by hand, stdin may stay open.
const STDIN_TIMEOUT_MS = 1000;
// How long the summary of the repo's asks counts: while nothing changed, until the window it covers
// has moved too far; after a change, until the listener has had time to bring it up to date.
const SUMMARY_SAME_TIP_MS = 3_600_000;
const SUMMARY_NEW_TIP_MS = 5 * 60_000;

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

// "3 running, 70% done": the asks of the last 24 h, as collab status or the listener last saw them.
function asks(key, tip) {
  const s = readSummary(key);
  if (!s || !(s.total > 0) || !(s.running >= 0) || !(s.finished >= 0)) return "";
  const age = Date.parse(iso()) - Date.parse(s.at);
  if (!(age >= 0 && age < (s.tip === tip ? SUMMARY_SAME_TIP_MS : SUMMARY_NEW_TIP_MS))) return "";
  return `${s.running} running, ${Math.floor((100 * s.finished) / s.total)}% done`;
}

export function segment(session) {
  return participantsOf(sessionId("claude", session)).map(({ key, name, rec }) => {
    const t = readTip(key);
    const more = [rec.open ? `${rec.open} open` : "", rec.usage?.over ? "usage limit" : rec.paused ? "paused" : "", t?.error ? "offline" : ""].filter(Boolean);
    const team = asks(key, t?.tip ?? null);
    return `(collab ${[name, ...more].join(", ")}${team ? ` · ${team}` : ""})`;
  }).join(" ");
}

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let text = "";
    const done = () => { clearTimeout(timer); process.stdin.destroy(); resolve(text); };
    const timer = setTimeout(done, STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { text += d; });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

// One argument for cmd.exe, quoted the way programs on Windows split their command line.
const winArg = (a) => (/^[\w\-.:\\/=@+,%]+$/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`);

// The other status line's output, or what it printed before it failed or timed out.
function runInner(argv, input, env) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    const opts = { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] };
    try {
      // node runs directly. On Windows anything else goes through cmd.exe, as the status line
      // command would: npm's npx, and status lines installed with npm, are .cmd files.
      if (/^node(\.exe)?$/i.test(argv[0])) child = spawn(process.execPath, argv.slice(1), opts);
      else if (process.platform === "win32") child = spawn(argv.map(winArg).join(" "), { ...opts, shell: true });
      else child = spawn(argv[0], argv.slice(1), opts);
    } catch { resolve(""); return; }
    const timer = setTimeout(() => { child.kill(); child.stdout.destroy(); child.unref(); resolve(out); }, INNER_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve(out); });
    child.on("close", () => { clearTimeout(timer); resolve(out); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function main(argv, io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s));
  const input = io.stdin ?? await readStdin();
  const sep = argv.indexOf("--");
  const inner = sep >= 0 ? argv.slice(sep + 1) : [];
  const info = json(input);

  // The other status line runs while this one reads its records.
  const pending = inner.length ? runInner(inner, input, io.env ?? process.env) : Promise.resolve("");
  let seg = "";
  try { seg = segment(info?.session_id); } catch { /* the status line must still print */ }
  const out = String(await pending).replace(/\s+$/, "");
  const line = out && seg ? `${out} ${seg}` : out || seg;
  if (line) stdout(`${line}\n`);
  return 0;
}
