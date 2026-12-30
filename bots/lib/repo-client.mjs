// The bot process's end of a room's worker thread: call(op, args) -> its result, or a RepoError.

import { Worker } from "node:worker_threads";

// later: worth trying again by itself (the network, or somebody else is writing). gone: the bot's
// card was removed, or another session has its name. unknown: the one it was for isn't here.
export class RepoError extends Error {
  constructor(e) {
    super(e.message);
    this.name = "RepoError";
    this.known = Boolean(e.known);
    this.gone = Boolean(e.gone);
    this.unknown = Boolean(e.unknown);
    this.later = Boolean(e.network || e.busy || !e.known);
  }
}

export class RepoClient {
  #waiting = new Map();
  #next = 1;
  #worker = null;

  constructor(data) {
    this.data = data;
  }

  #start() {
    const w = new Worker(new URL("./repo-worker.mjs", import.meta.url), { workerData: this.data });
    w.unref();
    const drop = (why) => {
      if (this.#worker === w) this.#worker = null; // the next call starts a new one
      for (const { reject } of this.#waiting.values()) reject(new RepoError({ message: why }));
      this.#waiting.clear();
    };
    w.on("message", ({ id, result, error }) => {
      const p = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (error) p?.reject(new RepoError(error));
      else p?.resolve(result);
    });
    w.on("error", (e) => drop(`the collab worker stopped: ${e.message}`));
    w.on("exit", () => drop("the collab worker stopped"));
    this.#worker = w;
  }

  call(op, args) {
    if (!this.#worker) this.#start();
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#worker.postMessage({ id, op, args });
    });
  }

  async close() {
    const w = this.#worker;
    this.#worker = null;
    await w?.terminate();
  }
}
