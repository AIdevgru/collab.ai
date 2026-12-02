// The processes around a hook. A tool runs its hooks through a shell (PowerShell on Windows), so a
// hook's parent is often that shell, and the tool itself is further up. Only listeners ask: a look
// costs a PowerShell start on Windows (about a second), and a hook that blocks its tool has no
// second to spare.

import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import path from "node:path";

// A name pattern PowerShell can take as it is: letters, digits and . \ ^ $ - only.
const SAFE_RE = /^[\w.\\^$-]+$/;

const parseLine = (line) => {
  const [pid, ppid, name, exe, started] = line.split("|");
  const t = Date.parse(started);
  return Number(pid) > 0 ? { pid: Number(pid), ppid: Number(ppid), name, exe: exe || null, started: Number.isFinite(t) ? t : null } : null;
};

function winChain(pid, depth, stop) {
  const until = stop ? `if ($p.Name -match '${stop}') { break }; ` : "";
  const script = `$id = ${pid}; for ($i = 0; $i -lt ${depth}; $i++) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"; if (-not $p) { break }; "$($p.ProcessId)|$($p.ParentProcessId)|$($p.Name)|$($p.ExecutablePath)|$(if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') })"; ${until}if ($p.ParentProcessId -eq 0 -or $p.ParentProcessId -eq $id) { break }; $id = $p.ParentProcessId }`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  return (r.stdout ?? "").split(/\r?\n/).filter(Boolean).map(parseLine).filter(Boolean);
}

// ps's elapsed time, [[dd-]hh:]mm:ss, in ms.
const elapsedMs = (s) => {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(s);
  return m ? ((((Number(m[1] ?? 0) * 24) + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
};

function posixProc(pid) {
  // One -o per field: procps takes everything after the first = as that column's header, commas too.
  // LC_ALL=C: lstart in English, as Date.parse wants it.
  const ps = (...fields) => {
    const r = spawnSync("ps", [...fields.flatMap((f) => ["-o", `${f}=`]), "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const m = /^(\d+)\s+(.+)$/.exec(ps("ppid", "comm"));
  if (!m) return null;
  // On Linux comm is the main thread's name, which a program may change (Node's is MainThread): the
  // name comes from the program's file. Elsewhere comm is the program's path.
  let exe = m[2];
  try {
    exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
  } catch {
    // not Linux
  }
  let t = Date.parse(ps("lstart").replace(/\s+/g, " "));
  if (!Number.isFinite(t)) {
    const e = elapsedMs(ps("etime"));
    t = e === null ? NaN : Date.now() - e;
  }
  return { pid, ppid: Number(m[1]), name: path.basename(exe), exe, started: Number.isFinite(t) ? t : null };
}

// pid and its parents, nearest first: [{ pid, ppid, name, exe, started }]. Stops after the first
// whose name matches stop. Empty when nothing can be learned.
export function chain(pid, { depth = 6, stop = null, platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  if (stop && !SAFE_RE.test(stop)) throw new Error(`unsafe pattern: ${stop}`);
  try {
    if (platform === "win32") return winChain(pid, depth, stop);
    const out = [];
    for (let id = pid; out.length < depth && id > 1; ) {
      const p = posixProc(id);
      if (!p) break;
      out.push(p);
      if (stop && new RegExp(stop, "i").test(p.name)) break;
      if (p.ppid === id) break;
      id = p.ppid;
    }
    return out;
  } catch {
    return [];
  }
}

// The nearest of pid and its parents whose name matches pattern (case ignored), or null.
export function ancestor(pid, pattern, opts = {}) {
  const re = new RegExp(pattern, "i");
  return chain(pid, { ...opts, stop: pattern }).find((p) => re.test(p.name)) ?? null;
}

// When pid started, in ms, or null.
export const startedAt = (pid, opts = {}) => chain(pid, { ...opts, depth: 1 })[0]?.started ?? null;
