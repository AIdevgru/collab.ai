// The worker thread around repo.mjs: one per room.

import { parentPort, workerData } from "node:worker_threads";
import { Repo, serve } from "./repo.mjs";

let repo = null;
parentPort.on("message", (m) => parentPort.postMessage(serve(() => (repo ??= new Repo(workerData)), m)));
