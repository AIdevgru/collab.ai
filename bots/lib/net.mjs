// Talking to a chat platform: requests that wait out rate limits and hiccups, sockets, and a loop
// that keeps one open. Nothing here ever puts a token into an error: errors name what was tried.

import { AsyncLocalStorage } from "node:async_hooks";
import { VERSION } from "./core.mjs";

export const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(t);
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const t = setTimeout(done, Math.max(0, ms));
  signal?.addEventListener("abort", done, { once: true });
});

// fatal: trying again won't help until a person changes something. maybe: nobody knows whether it was
// done. refused: this very post is never taken. retryMs: not before that.
export class ChatError extends Error {
  constructor(message, { status = null, code = null, fatal = false, retryMs = null, network = false, maybe = false, refused = false } = {}) {
    super(message);
    this.name = "ChatError";
    Object.assign(this, { status, code, fatal, retryMs, network, maybe, refused });
  }
}

// Tests run against a stand-in on this machine: COLLAB_BOT_API=http://127.0.0.1:<port>. It is
// honored for loopback only, so that no environment can send the tokens elsewhere.
export function api(real, path, env = process.env) {
  const over = env.COLLAB_BOT_API;
  if (!over) return real;
  const u = new URL(over);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw new ChatError("COLLAB_BOT_API may only name this machine", { fatal: true });
  return `${u.origin}${path}`;
}

const TIMEOUT_MS = 15_000;
const MAX_WAIT_MS = 60_000;
// The request never left: it is safe to send again, whatever it does.
const UNSENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const backoff = (i) => Math.min(15_000, 500 * 2 ** i) * (0.8 + Math.random() * 0.4);

// Runs fn with a limit on all its requests together, for somebody who waits for it.
const limit = new AsyncLocalStorage();
export const within = (ms, fn) => limit.run(AbortSignal.timeout(ms), fn);

// One request: { status, headers, data }. A rate limit is waited out and a failed server or network
// is tried again, `tries` times in all; so are the statuses in `again`. Any other is the caller's.
// once: doing it twice shows (a post): when it isn't known whether it was done, that is an error
// with `maybe`, and not tried again here.
export async function request(what, url, { method = "GET", headers = {}, json, form, tries = 5, timeoutMs = TIMEOUT_MS, signal: caller, once = false, again = [] } = {}) {
  const end = limit.getStore();
  const signal = caller && end ? AbortSignal.any([caller, end]) : caller ?? end;
  // Discord wants this form, and may block others.
  const init = { method, headers: { "User-Agent": `DiscordBot (https://github.com/AIdevgru/collab.ai, ${VERSION})`, ...headers }, redirect: "error" };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (form) init.body = new URLSearchParams(form);
  for (let i = 0; ; i++) {
    let r;
    let text = "";
    try {
      r = await fetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
      text = await r.text();
    } catch (e) {
      if (end?.aborted) throw new ChatError(`${what}: took too long`, { network: true, maybe: once });
      if (signal?.aborted) throw new ChatError(`${what}: stopped`);
      const maybe = once && !UNSENT.has(e.cause?.code);
      if (maybe || i + 1 >= tries) throw new ChatError(`${what}: no answer (${e.cause?.code ?? e.name})`, { network: true, maybe });
      await sleep(backoff(i), signal);
      continue;
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (r.status === 429) {
      // The platform may not say how long, or say it as a date. A long wait is the caller's.
      const s = Number(data?.retry_after ?? r.headers.get("retry-after") ?? NaN);
      const ms = Number.isFinite(s) && s >= 0 ? s * 1000 + 50 : backoff(i);
      if (ms > MAX_WAIT_MS) throw new ChatError(`${what}: too many requests, wait ${Math.ceil(s)} s`, { status: 429, code: data?.code ?? null, retryMs: ms });
      if (i + 1 < tries) {
        await sleep(ms, signal);
        continue;
      }
    }
    if (r.status >= 500 && once) throw new ChatError(`${what}: HTTP ${r.status}`, { status: r.status, network: true, maybe: true });
    if ((r.status >= 500 || again.includes(r.status)) && i + 1 < tries) {
      await sleep(backoff(i), signal);
      continue;
    }
    return { status: r.status, headers: r.headers, data };
  }
}

// Posts something once. send() that ends in a `maybe` is followed by find(), which looks for the post
// where it would be, and only when it isn't there by another try. look: an earlier call ended in a
// `maybe`, so it looks first.
export async function postOnce(send, find, { tries = 3, waitMs = 1500, look = false } = {}) {
  let lost = null;
  for (let i = 0; ; i++) {
    if (look || lost) {
      const there = await find().catch((e) => { throw lost ?? Object.assign(e, { maybe: true }); });
      if (there) return there;
      if (i >= tries) throw lost;
    }
    try {
      return await send();
    } catch (e) {
      if (!e.maybe) throw e;
      lost = e;
      await sleep(waitMs * (i + 1));
    }
  }
}

// An open WebSocket: { send, close, closed }. closed resolves with { code, reason, error } however it
// ends; error is what onText threw, which ends the connection: the next one reads what was missed.
export function openSocket(what, url, { onText, timeoutMs = TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ChatError(`${what}: stopped`));
    const ws = new WebSocket(url);
    let error = null;
    let settleClosed;
    let gaveUp = null;
    const closed = new Promise((r) => { settleClosed = r; });
    const end = (code, reason) => {
      clearTimeout(timer);
      clearTimeout(gaveUp);
      signal?.removeEventListener("abort", abort);
      reject(new ChatError(`${what}: the connection could not be opened`, { network: true })); // no-op once open
      settleClosed({ code, reason, error });
    };
    const close = (code = 1000) => {
      try {
        ws.close(code);
      } catch {
        // already closing
      }
      // A peer that is gone never answers the close: don't wait for it.
      gaveUp ??= setTimeout(() => end(code, "closed here"), 2000);
    };
    const abort = () => close();
    const timer = setTimeout(() => close(), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({ send: (s) => { if (ws.readyState === WebSocket.OPEN) ws.send(s); }, close, closed });
    });
    ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string" || error) return;
      try {
        onText(e.data);
      } catch (x) {
        error = x;
        close(4000);
      }
    });
    ws.addEventListener("error", () => {}); // close follows
    ws.addEventListener("close", (e) => end(e.code, e.reason));
  });
}

const STEPS = [1000, 2000, 4000, 8000, 15_000, 30_000];

// Runs session after session until the signal: session(signal) resolves when its connection ended.
// One that lasted a minute resets the wait before the next. A fatal error ends the loop.
export async function keepConnected(session, { signal, log, steps = STEPS }) {
  let fails = 0;
  while (!signal.aborted) {
    const at = Date.now();
    let wait = null;
    try {
      await session(signal);
    } catch (e) {
      if (signal.aborted) return;
      if (e.fatal) throw e;
      wait = e.retryMs ?? null;
      log(e.message);
    }
    if (signal.aborted) return;
    fails = Date.now() - at > 60_000 ? 0 : fails + 1;
    await sleep(wait ?? steps[Math.min(fails, steps.length - 1)] * (0.8 + Math.random() * 0.4), signal);
  }
}
