// collab bot login: the one thing a person does, once per platform. It says where to click, takes
// the tokens, checks them, and keeps them on this machine.

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { CHATS, CollabError, EXIT, betaNote, command, fail, inbox } from "./core.mjs";
import { adapter } from "./adapters.mjs";
import * as files from "./files.mjs";
import { ChatError, sleep } from "./net.mjs";
import { createLink } from "./slack.mjs";
import { RSC } from "./teams.mjs";

const CTRL_C = "\x03";
const TEAMS_CLI = "@microsoft/teams.cli@^3.1.0"; // the first with socket mode

// Reads one line without showing it.
export function askSecret(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    let line = "";
    const raw = input.isTTY === true;
    const end = (fn, v) => {
      input.off("data", onData);
      input.off("end", onEnd);
      if (raw) input.setRawMode(false);
      input.pause();
      output.write("\n");
      fn(v);
    };
    const onEnd = () => (line.trim() ? end(resolve, line.trim()) : end(reject, new ChatError("stopped: nothing more to read")));
    const onData = (buf) => {
      for (const c of buf.toString("utf8")) {
        if (c === CTRL_C) return end(reject, new ChatError("stopped"));
        if (c === "\r" || c === "\n") return end(resolve, line.trim());
        if (c === "\x7f" || c === "\b") line = line.slice(0, -1);
        else if (c >= " ") line += c;
      }
    };
    if (raw) input.setRawMode(true);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}

// Reads one line, and shows it.
export function askLine(question, { input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, output });
  return new Promise((resolve, reject) => {
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => reject(new ChatError("stopped")));
    rl.question(question, resolve);
  }).finally(() => rl.close());
}

const TRIES = 5;

// Asks for a token until one comes that has the right shape and that the platform takes: check(token)
// says why not, as a ChatError. What was pasted is never shown.
async function take(io, question, { shape: [re, what], known = [], check }) {
  for (let left = TRIES - 1; ; left--) {
    const v = String(await io.ask(question)).trim();
    let why;
    if (!v) why = "Nothing was pasted.";
    else if (!re.test(v)) why = known.find(([other]) => other.test(v))?.[1] ?? `That isn't ${what}.`;
    else {
      try {
        return { token: v, found: await check(v) };
      } catch (e) {
        if (e.name !== "ChatError" || e.network) throw e;
        why = e.message;
      }
    }
    if (left <= 0) fail(EXIT.PRECONDITION, `${why} Nothing was saved. Start again when you have it.`);
    io.out(`${why} Try again; Ctrl+C stops, and nothing is saved.`);
  }
}

// What a person does with a code, once the channels are there (where names them). The line looks like
// a command, and people typed it into a terminal.
export const howToPair = (p, code, where) => [
  `in ${CHATS[p]}, open ${where} and send this there as a message, within 24 hours:`,
  "",
  `         !pair ${code}`,
  "",
  `     It is a message for ${CHATS[p]}, not a command: typed into a terminal, it does nothing.`,
].join("\n");

const APPS = "https://api.slack.com/apps";
// Slack's own word for what is wrong with a token, for somebody who just pasted it.
const refusal = (e, what) => (e.fatal ? new ChatError(`Slack doesn't take that token (${e.code}). Copy ${what} again.`) : e);

const PERSONAL = "9188040d-6c67-4c5b-b112-36a304b66dad"; // the tenant of all personal Microsoft accounts
// What is wrong with the account that signed in, or "". Microsoft lets any account in, and fails later.
export const wrongAccount = (st) => (st?.tenantId === PERSONAL ? "That is a personal Microsoft account. Teams takes bots only from a work or school one."
  : st?.loggedIn && st.tdp?.connected === false ? "Microsoft gives that account no access to making Teams apps. It needs a work or school account that has Teams." : "");

// Why this account can't add the app to a team, or "": it can, or nobody knows. Asked before the app is
// made, because it would be of no use. tenant, user: may the organization's people, and this one?
export function customApps({ tenant = null, user = null } = {}) {
  if (tenant !== false && user !== false) return "";
  const where = [
    tenant === false && "for everyone: Teams apps > Manage apps > Org-wide app settings > Custom apps, and turn on that people can use them",
    user === false && "for you: Users > Manage users > (you) > Policies > App setup policy, with Upload custom apps turned on",
  ].filter(Boolean);
  return `your organization doesn't let you add an app of your own to Teams, and the bot is one. Nothing was made. Whoever manages Teams there can allow it at https://admin.teams.microsoft.com, ${where.join("; and ")}. It can take a day until it counts. Then start this again`;
}

const STEPS = {
  async discord(io) {
    io.out([
      "Discord, once, in two steps:",
      "",
      "Step 1 of 2: the app.",
      "  No application for collab yet? Open https://discord.com/developers/applications?new_application=true and make one. Its name is the bot's name.",
      "  Made one already? Open that one, at https://discord.com/developers/applications",
      "",
      "Step 2 of 2: its token.",
      "  On the application's Bot page: Reset Token, and copy the token.",
      "",
    ].join("\n"));
    const { token } = await take(io, "Paste the bot token (it isn't shown): ", {
      shape: [/^[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}$/, "a Discord bot token: three parts with dots between them, from the app's Bot page"],
      check: (v) => adapter("discord", { token: v }, { env: io.env, log: () => {} }).verify(),
    });
    return { token };
  },

  async slack(io) {
    const slack = (bot, app) => adapter("slack", { bot, app }, { env: io.env, log: () => {} });
    io.out([
      "Slack, once, in three steps. Each one is checked before the next.",
      "",
      "Step 1 of 3: the app.",
      "  No collab app in your workspace yet? Open this link, pick the workspace, and press Next and then Create. The form is filled in already:",
      `  ${createLink()}`,
      `  Made one already? Don't make another. Open that one, at ${APPS}`,
      "",
      "Step 2 of 3: the bot's token.",
      "  On the app's page, choose Install App on the left, press Install to (your workspace), and then Allow. If it is installed already, go straight on.",
      "  Then copy the Bot User OAuth Token. It starts with xoxb-.",
      "",
    ].join("\n"));
    const { token: bot, found } = await take(io, "Paste the Bot User OAuth Token (it isn't shown): ", {
      shape: [/^xoxb-[\w-]{10,}$/, "the Bot User OAuth Token, which starts with xoxb-"],
      known: [
        [/^xapp-/, "That is an App-Level Token (xapp-...), which comes in step 3. This is the Bot User OAuth Token, from the Install App page: it starts with xoxb-."],
        [/^xoxp-/, "That is a person's token (xoxp-...). This is the Bot User OAuth Token, from the Install App page: it starts with xoxb-."],
      ],
      check: (v) => slack(v).checkBot().catch((e) => { throw refusal(e, "the Bot User OAuth Token"); }),
    });
    const page = found.app ? `${APPS}/${found.app}/general` : null;
    io.stage?.("socket", { link: page ?? APPS });
    io.out([
      `Good: that is the bot ${found.user} in ${found.team}.`,
      "",
      "Step 3 of 3: the token for its connection.",
      `  Open ${page ?? `the same app, at ${APPS}, and its Basic Information page`}`,
      "  Under App-Level Tokens, press Generate Token and Scopes. Type any name, press Add Scope, choose connections:write, and press Generate.",
      "  Then copy the token. It starts with xapp-.",
      "",
    ].join("\n"));
    const { token: app } = await take(io, "Paste the App-Level Token (it isn't shown): ", {
      shape: [/^xapp-[\w-]{10,}$/, "an App-Level Token, which starts with xapp-"],
      known: [[/^xoxb-/, "That is the bot's token (xoxb-...) again. This is the App-Level Token, from the Basic Information page: it starts with xapp-."]],
      check: (v) => slack(bot, v).checkSocket(found.app).catch((e) => {
        throw e.code === "missing_scope" ? new ChatError("That token lacks the scope connections:write. Generate another one, with that scope.") : refusal(e, "the App-Level Token");
      }),
    });
    return { bot, app };
  },

  // Microsoft's own command line makes the app and signs the person in. It prints the app's secret as
  // JSON, which goes straight into collab's file.
  async teams(io) {
    const cli = `npx -y ${TEAMS_CLI} --yes --disable-auto-update`;
    io.out([
      "Teams, once, about three minutes. It needs a work or school account that may add custom apps to a team.",
      "Microsoft's Teams CLI makes the app (npx downloads it from npm): it opens a browser to sign you in.",
      "The bot uses Teams' socket mode, which Microsoft calls a preview: no public address and no Azure subscription.",
    ].join("\n"));
    // The browser takes the account it is signed in with, without a question. A code asks which one.
    let code = false;
    const signIn = async () => {
      for (let left = 3; ; left--) {
        try {
          return await io.run(`${cli} login${code ? " --device-code" : ""}`, { hear: true });
        } catch (e) {
          if (left <= 0 || !e.brief) throw e;
          io.stage?.("tokens", { trouble: inbox.line1(e.brief, 400) });
          io.out("\nThat sign-in did not go through. What Microsoft says about it is above. A code is good for 15 minutes, and some organizations don't allow codes: then sign in with the browser. The browser may take the account it knows without asking. If that is the wrong one, sign out of it first, at https://account.microsoft.com.");
          code = !/^b/i.test(String(await io.askLine("Press Enter to try with a new code. To sign in with the browser, type b and press Enter: ")).trim());
        }
      }
    };
    let st;
    for (let left = 2; ; left--) {
      await signIn();
      st = json(io.run(`${cli} status --json`, { capture: true }));
      const wrong = wrongAccount(st);
      const no = wrong ? "" : customApps(st?.tdp?.sideloading);
      if (!wrong && !no) break;
      if (!left) fail(EXIT.PRECONDITION, no || `${wrong} Nothing was made. Start this again when you have one.`);
      io.out(`\n${wrong || no}`);
      if (no && !/^a/i.test(String(await io.askLine("\nHave another account that may? Type a and press Enter. To stop here, press Enter alone: ")).trim())) fail(EXIT.PRECONDITION, no);
      io.out('Sign in again: the next step shows a code and a page to enter it on. Choose "Use another account" there.');
      if (wrong) await io.askLine("Press Enter to go on. ");
      io.run(`${cli} logout`);
      code = true;
    }
    const r = json(io.run(`${cli} app create --name collab --teams-managed --messaging-mode socket --json`, { capture: true }));
    const { CLIENT_ID: id, CLIENT_SECRET: secret, TENANT_ID: tenant } = r?.credentials ?? {};
    if (!id || !secret || !tenant || !/^[\w-]{8,64}$/.test(r.teamsAppId ?? "")) failBoth(`the Teams CLI did not make an app collab can use. See what it says with: npx -y ${TEAMS_CLI} app create --name collab --teams-managed --messaging-mode socket`, "Microsoft's Teams CLI did not make an app that collab can use");
    if (r.socketMode === false) failBoth(`the app was made, but Teams did not turn on socket mode for it (${r.socketModeError ?? "no reason given"}). Try: ${cli} app update ${r.teamsAppId} --messaging-mode socket`, `the app was made, but Teams did not turn on socket mode for it (${inbox.line1(String(r.socketModeError ?? "no reason given"), 200)}). The window shows how to try that again`);
    const creds = { id, secret, tenant, appId: r.teamsAppId, installLink: r.installLink ?? null };
    files.saveCreds("teams", creds); // the secret is shown only once: keep it, whatever fails next
    io.run(`${cli} app rsc set ${r.teamsAppId} --permissions ${RSC.join(",")}`);
    return creds;
  },
};

// The Teams CLI in this terminal. The commands are fixed texts, but for the app's id, which was
// checked above. npx is beside the node that runs this, and a window that an agent opened may not have
// that folder on its PATH.
// What a person reads may name a command to try. An agent hears only brief: such a command prints the
// app's secret, and what an agent runs is kept in its conversation.
const failBoth = (message, brief) => { throw Object.assign(new CollabError(EXIT.ENV, message), { brief: tidy(brief) }); };
// Without addresses, and without anything that looks like a key.
const tidy = (s) => s.replace(/[^\s"'<>()]+@[^\s"'<>()]+/g, "(an account)").replace(/[\w~+/=-]{40,}/g, "…");
// hear: for the sign-in, which prints no secret. The person sees all of it as it comes, and what it says
// when it fails is kept for the agent. That one is a promise.
export function runCli(command, { capture = false, hear = false, env = process.env } = {}) {
  const name = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const o = { shell: true, stdio: ["inherit", capture ? "pipe" : "inherit", hear ? "pipe" : "inherit"], windowsHide: true, env: { ...env, [name]: [path.dirname(process.execPath), env[name]].filter(Boolean).join(path.delimiter) } };
  if (hear) return listen(command, o);
  const r = spawnSync(command, { ...o, encoding: "utf8" });
  if (r.status !== 0) {
    // With --json it says there what is wrong, where nobody sees it.
    const e = json(r.stdout)?.error;
    didNotWork(command, typeof e?.message === "string" ? inbox.line1(`${e.message}${typeof e.suggestion === "string" ? ` ${e.suggestion}` : ""}`, 400) : "");
  }
  return r.stdout ?? "";
}
async function listen(command, o) {
  let said = "";
  const status = await new Promise((resolve) => {
    const child = spawn(command, o);
    child.stderr.on("data", (d) => {
      process.stderr.write(d);
      said = (said + d).slice(-8000);
    });
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  if (status !== 0) didNotWork(command, reason(said));
  return "";
}
// The last lines of what a command said, without colors.
export function reason(said) {
  const lines = said.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^npm (warn|notice)/i.test(l));
  return inbox.line1(tidy(lines.slice(-3).join(" ")), 300);
}
function didNotWork(command, why) {
  failBoth(`this did not work: ${command}${why ? `\nMicrosoft's Teams CLI says: ${why}` : ""}`, `Microsoft's Teams CLI failed${why ? `, and says: ${why}` : ""}`);
}
// The JSON in what a command printed, or null.
function json(text) {
  try {
    return JSON.parse(text.slice(text.indexOf("{")));
  } catch {
    return null;
  }
}

// Waits until the app is added to a team: Teams says so once, over the bot's own connection. A bot
// process that runs has that connection, and writes down what it hears.
async function waitForTeam(chat, io, { waitMs }) {
  if (files.hostAlive("teams")) {
    const known = () => new Map(files.places("teams").map((p) => [p.id, p]));
    const before = known();
    for (const end = Date.now() + waitMs; Date.now() < end; await sleep(500)) {
      const now = known();
      for (const id of before.keys()) if (!now.has(id)) before.delete(id); // taken out, to be added again
      const added = [...now.values()].find((p) => !before.has(p.id));
      if (added) return added;
    }
    return null;
  }
  const stop = new AbortController();
  let place = null;
  chat.onPlace = (p) => {
    place = p;
    stop.abort();
  };
  const timer = sleep(waitMs, stop.signal).then(() => stop.abort());
  try {
    await chat.start({ onMessage: () => {}, signal: stop.signal });
  } finally {
    stop.abort();
    await timer;
  }
  return place;
}

// Microsoft takes a new app's secret, and lets it connect, only a while after it was made.
async function verifyNew(chat, io) {
  const end = chat.patientUntil = Date.now() + (io.patientMs ?? 150_000);
  for (;;) {
    try {
      return await chat.verify();
    } catch (e) {
      if (Date.now() >= end) throw new ChatError(`${e.message}. The app is made and its secret is saved: try \`collab bot login teams --wait\` in a few minutes.`);
      await sleep(Math.min(5000, end - Date.now()));
    }
  }
}

// guided: a part of collab bot setup, which goes on with what is left by itself.
export async function login(platform, io, { waitMs = 10 * 60_000, guided = false } = {}) {
  if (!guided && files.creds(platform, io.env)?.from === "collab bot login") io.out(`${CHATS[platform]} is set up on this machine already. New tokens take the place of the old ones. Only to let somebody write to the agents, you don't need this: ${command()} bot pair ${platform}\n`);
  if (betaNote(platform)) io.out(`${betaNote(platform)}\n`);
  const given = await STEPS[platform](io);
  const chat = adapter(platform, given, { env: io.env, log: () => {} });
  const who = await (platform === "teams" ? verifyNew(chat, io) : chat.verify());
  files.saveCreds(platform, given);
  files.dropHost(platform); // one that runs has the old tokens
  if (who.people.length) files.allow(platform, who.people, { again: true });
  io.out(`${CHATS[platform]}: signed in as ${who.account}. The tokens are in ${files.dir(platform)}, for you only.`);
  if (who.note) io.out(who.note);
  if (platform === "teams") {
    io.stage?.("place", { link: given.installLink ?? null });
    io.out(`Now add it to a team: open ${given.installLink ?? "the app in Teams"} and choose Add to a team. Waiting for that (Ctrl+C stops; you can do it later) ...`);
    const place = await waitForTeam(chat, io, { waitMs });
    io.out(place ? `Added to ${place.name ?? "the team"}.` : "Not added to a team yet. Do that, then run collab bot login teams --wait");
  } else if (!guided && platform === "discord" && !(await chat.servers()).length) {
    io.out(`Add the bot to your server: ${await chat.addLink()}`);
  }
  if (guided) return;
  const people = Object.values(files.allowed(platform));
  const repo = `write /collab --${platform} to your agent, or run this in a clone of the repo: ${command()} join --${platform}`;
  if (people.length) {
    io.out(`May write to the agents: ${people.join(", ")}. For someone else: ${command()} bot pair ${platform}`);
    io.out(`Now connect a repo: ${repo}`);
    return;
  }
  io.out([
    "",
    "Two things are left, in this order:",
    `  1. Connect a repo: ${repo}`,
    "     That makes the repo's two channels.",
    `  2. Let yourself in, because nobody may write to the agents yet: ${howToPair(platform, files.newPair(platform), "the new channel that ends in -po")}`,
  ].join("\n"));
}

// Teams, again: only the wait for a team.
export async function awaitTeam(io, { waitMs = 10 * 60_000, guided = false } = {}) {
  const creds = files.creds("teams", io.env);
  if (!creds) fail(EXIT.PRECONDITION, "Teams has no tokens yet: collab bot login teams");
  io.out(`Open ${creds.installLink ?? "the app in Teams"} and choose Add to a team. If it is in the team already, remove it and add it again. Waiting ...`);
  const place = await waitForTeam(adapter("teams", creds, { env: io.env }), io, { waitMs });
  if (!guided) io.out(place ? `Added to ${place.name ?? "the team"}. Now connect a repo: /collab --teams` : "Not added to a team yet.");
}
