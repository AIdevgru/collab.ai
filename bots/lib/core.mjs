// The only file here that knows where collab's core is: beside this folder in the repo
// (skills/collab), or beside its copy in ~/.collab (skill) when collab was installed with --copy.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const base = [new URL("../../skills/collab/lib/", import.meta.url), new URL("../../skill/lib/", import.meta.url)].find((d) => existsSync(fileURLToPath(new URL("inbox.mjs", d))));
if (!base) throw new Error("collab's core is not where the chat bots look for it (skills/collab or skill, beside bots). Run collab's installer again.");
const load = (name) => import(new URL(`${name}.mjs`, base).href);

export const inbox = await load("inbox");
export const store = await load("store");
export const status = await load("status");
export const { watch } = await load("taskwatch");
export const machine = await load("machine");
export const { iso } = await load("clock");
export const { CollabError, EXIT, fail, isCollabError } = await load("errors");
export const { bestEffort } = await load("mail");
export const { VERSION } = await load("version");
export const { CHATS } = inbox;

// Not used on the real platform enough yet to promise anything.
const BETA = new Set(["discord", "teams"]);
export const betaNote = (p) => (BETA.has(p) ? `The ${CHATS[p]} bot is in beta: expect rough edges, and please report them at https://github.com/AIdevgru/collab.ai/issues` : "");

// How a person or an agent runs the collab that has these bots.
export const command = () => `node "${machine.self()}"`;

// The same for a chat, where everybody reads it: without the names of this machine's folders.
export const chatCommand = () => {
  const usual = path.join(homedir(), ".collab", "bin", "collab.mjs").replaceAll("\\", "/");
  return machine.self() === usual ? 'node "$HOME/.collab/bin/collab.mjs"' : "collab";
};
