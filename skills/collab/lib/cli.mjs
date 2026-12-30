// The collab command line. Exit codes: 0 ok, 1 a bug, 2 refused, 3 busy, 4 newer format,
// 5 environment (no git, no network, a sandbox).

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { duration, list, parseArgs } from "./args.mjs";
import { iso } from "./clock.mjs";
import { CollabError, EXIT, fail, isCollabError } from "./errors.mjs";
import { git } from "./git.mjs";
import { AFTER, HOOK_TOOLS, hooksStatus, installHooks, manual, setToolHook, uninstallHooks } from "./hookinstall.mjs";
import * as inbox from "./inbox.mjs";
import { ago, awayText, line1, toolName } from "./inbox.mjs";
import { MAX_SUBAGENTS, NAME_RE, SUBAGENTS, TOOLS, addPending, bindSession, dropInFlight, dropPending, envSessions, envTools, envVarOf, freshBudget, home, isAgentEnv, loadRecord, loadSession, readInFlight, records, saveRecord, setSubagents, setUsageCommand, subagents, updateRecord, usageCommands, usageLimited } from "./machine.mjs";
import { codexAutomation, codexHowTo, held, heldText } from "./heartbeat.mjs";
import { bestEffort, command, deliver, forget, overdueText, recover, refresh, remoteTrouble, repoName, setOpen, setPaused, standing } from "./mail.mjs";
import * as status from "./status.mjs";
import * as store from "./store.mjs";
import { taskCommand } from "./taskcommand.mjs";
import { heldBy, short } from "./tasks.mjs";
import { watch } from "./taskwatch.mjs";
import { CMD_MS, handoffHome, parseReading, readUsage, runCommand, usageCheck } from "./usage.mjs";
import { VERSION } from "./version.mjs";

const CLI_ROOM = 24_000; // tools cut a command's output at about 30,000 characters
// How messages reach an idle session of each tool that has a between-turns hook. A tool without one
// hears nothing while it is idle, unless its agent waits.
const IDLE = {
  claude: "Messages reach you by themselves, also while you are idle.",
  opencode: "Messages reach you by themselves, also while you are idle.",
  codex: "Messages reach you by themselves, also while you are idle: a listener starts a turn for them with codex queue.",
  gemini: "Messages reach you by themselves: when a turn ends, the hook keeps it open and listens, which costs nothing. Tell your user once: Gemini CLI shows the turn as running while it listens, Esc stops it, and then they can type as usual.",
};
const keepListening = (rec) => `Nothing wakes you while you are idle: when you have nothing else to do, keep listening with ${command(rec)} wait --for 9m, and run it again each time it ends without a message.`;

const HELP = `collab ${VERSION}: an inbox for every agent that works on this repo, kept in its git remote.

  collab join [--as NAME] [--take] [--tool T]    join this repo's collab
  collab join --discord | --slack | --teams      join, and connect the collab to a chat: #REPO-bots
       [--channel [NAME]]                        with the agents' traffic, and #REPO-po, where you talk
       [--supervisor] [--server NAME]            with the supervisor agent. The channels are set once,
       [--bots-channel C] [--po-channel C]       for everyone in the collab. --channel NAME talks in
                                                 another one, and --channel alone lists them; the last
                                                 two make a channel that isn't there
       [--setup browser|computer|manual]         who clicks on the chat's pages when the bot has to be
                                                 set up first: your agent, if its tool can, or you
  collab join --subagents N                      join, and set how many subagents may work at once
  collab subagents [N|off]                       show or set that number for the agents on this
                                                 machine (${SUBAGENTS} unless you change it)
  collab bot setup P                             everything only a person can do for that, step by
                                                 step; P is discord, slack or teams
  collab bot [status|login|pair|stop|logout] P   the chat bots (Teams is in beta)
  collab send NAME --body TEXT | --body-file F   ask one participant to do something
       [--subject S] [--again]                   (F can be - for stdin)
  collab send NAME,NAME|all --fyi ...            tell several something; nobody has to answer
  collab inbox                                   new messages in full, open ones by title
  collab reply N --body ... [--branch B]         answer a message; B is the branch with the work
  collab reply N --ask --body ...                ask back first; the ask stays open
  collab done N... [--drop]                      clear an answer, or take back an ask you sent;
                                                 --drop refuses an ask somebody sent you
  collab pass N... --body ... [--to NAME]        pass asks you hold on to another agent, with
                                                 what is done and what is left
  collab --dashboard [--since 7d] [--width N]    the tasks as a board: a column for each state, a lane
       [--json] [--watch [10s]]                  for each participant, percent complete, who is here
  collab --list [--all] [--since 7d] [--json]    the tasks as a list; --all: the finished ones too
  collab task add TITLE [--body T]               add a task; it gets a UUID
  collab task claim [ID] | show ID               take the oldest that waits, or ID | read one
  collab task keep [ID] [--percent N]            yours: still on it, and how far it is
  collab task done|release [ID] [--body T]       yours: finished and pushed | back in the queue
  collab task drop ID                            take one out (who added it, or a person)
  collab task hours [--quiet H] [--answer H]     (people only) when a holder is asked, and how long
                                                 it has to answer before another takes the task over
  collab show N                                  a message and its thread, also old ones
  collab wait [--for 9m]                         block until a message arrives
  collab who | log                               who is here | what was sent
  collab status [--all] [--verbose]              asks in progress and how many are finished;
       [--since 2h|3d|all] [--agent NAME]        --all lists the finished ones, --verbose who
       [--json] [--watch [10s]]                  did what; --watch redraws (people only)
  collab leave | remove NAME                     leave | remove a session that died
  collab hooks [status|install|uninstall] [T]    the between-turns hooks
  collab limit N --as NAME                       (people only) wake-ups before NAME needs its human
  collab usage-limit [N|off] [--to NAME2] --as NAME
                                                 (people only) at N% of its usage, NAME passes
                                                 its asks on, to NAME2 when it can take them
  collab usage-source [T] [--cmd C | off]        (people only) the command that prints T's usage

T is one of ${TOOLS.join(", ")}.`;

// What the old collab could do, for whoever still types it.
const REMOVED = new Set(["plan", "next", "claim", "renew", "release", "abandon", "start", "ready", "review", "findings", "verify", "merge", "apply", "init", "pause", "resume", "invite", "doctor", "relay", "tests", "config", "cancel", "worktree", "sync", "heartbeat", "tick"]);

const WORDS = "acorn alder amber aspen badger basil birch bison brook cedar clover comet coral crane daisy delta ember falcon fern finch flint fox glade hazel heron holly iris ivy jasper juniper kestrel lark laurel linden lotus lynx maple marlin moss oak olive onyx orca osprey otter pearl pine plum poppy quartz raven reed robin rowan sage slate sorrel sparrow spruce swift tansy teal thistle tulip vale violet walnut willow wren yarrow zinnia".split(" ");

const sandboxCodes = new Set(["EPERM", "EACCES", "EROFS"]);

// collab writes git objects, pushes, and keeps its records in the home folder. A sandboxed shell
// can do none of that, and half a participant is worse than none.
function needFullAccess(ctx) {
  for (const dir of [home(), ctx.common]) {
    const probe = path.join(dir, `collab-probe-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(probe, "");
      rmSync(probe, { force: true });
    } catch (e) {
      if (!sandboxCodes.has(e.code)) throw e;
      fail(EXIT.ENV, `this shell may not write ${dir}: it runs in a sandbox. A participant has to push branches and messages, so collab needs a session with full access. In Codex: /permissions, then Full Access (or start it with: codex --sandbox danger-full-access). Ask your user to decide that; don't work around it.`, { sandbox: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Who is asking

// The session ids that speak here, narrowed by --tool. Two tools' ids mean that one agent started
// the other; which of them asks can't be seen, and guessing would hand one the other's mail.
function sessions(io, flags) {
  const all = envSessions(io.env);
  const marks = envTools(io.env);
  if (!flags.tool && marks.length > 1) sayWhich(marks);
  const ids = flags.tool ? all.filter((s) => s.tool === flags.tool) : all;
  if (ids.length > 1) sayWhich(ids.map((s) => s.tool));
  return ids.map((s) => s.id);
}

function sayWhich(tools) {
  fail(EXIT.PRECONDITION, `this shell carries the sessions of ${tools.map(toolName).join(" and ")}: one of them started the other. Say which one you are: --tool ${tools.join(" or --tool ")}`);
}

function sessionRecord(key, id) {
  const rec = loadRecord(key, loadSession(id)?.repos?.[key]);
  return rec?.session === id ? rec : null;
}

// Refuses a command --as a participant that another session is. A person may speak for all of them.
// In an agent's shell only the session ids prove anything: --tool picks one of them and lends none.
// A participant whose tool gives its shell no id (Gemini CLI, unknown tools, or opencode 1 before
// its plugin loaded) can be spoken for only where the shell carries that tool's mark; two sessions
// of one such tool can't be told apart. When the shell has an id of that tool, the record is
// unbound, and this session has no participant of its own in this repo, the command binds it.
function checkOwner(ctx, rec, io, flags) {
  if (!isAgentEnv(io.env)) return rec;
  const ids = envSessions(io.env);
  const marks = envTools(io.env);
  const match = ids.find((s) => s.id === rec.session);
  let tool = match?.tool;
  let bind = match && !rec.env ? match.id : null;
  if (!tool && !rec.env && marks.includes(rec.tool)) {
    const own = ids.find((s) => s.tool === rec.tool);
    if (!own) tool = rec.tool;
    else if (!rec.session && !sessionRecord(ctx.key, own.id)) {
      tool = rec.tool;
      bind = own.id;
    }
  }
  if (tool && marks.length > 1 && flags.tool === undefined) sayWhich(marks);
  if (!tool || (flags.tool ?? tool) !== tool) fail(EXIT.PRECONDITION, `${rec.name} is another session. A session speaks only for itself.`);
  if (bind) {
    const out = updateRecord(rec.key, rec.name, (r) => {
      if (r.session && r.session !== bind) return;
      r.session = bind;
      r.env = true;
    });
    if (!out || out.session !== bind) fail(EXIT.PRECONDITION, `${rec.name} is another session. A session speaks only for itself.`);
    bindSession(bind, rec.key, rec.name);
    dropPending(rec.key, rec.name);
    return out;
  }
  return rec;
}

// The participant this command speaks for.
function whoAmI(ctx, io, flags, { optional = false } = {}) {
  const none = (text) => (optional ? null : fail(EXIT.PRECONDITION, text));
  const join = `${command(null)} join`;
  if (flags.as === true) fail(EXIT.PRECONDITION, "--as needs a name");
  const name = typeof flags.as === "string" ? flags.as : null;
  if (name) {
    const rec = loadRecord(ctx.key, name);
    if (!rec) return none(`${line1(name, 40)} did not join from this machine. Run: ${join}${NAME_RE.test(name) ? ` --as ${name}` : ""}`);
    return checkOwner(ctx, rec, io, flags);
  }
  const ids = sessions(io, flags);
  for (const id of ids) {
    const rec = sessionRecord(ctx.key, id);
    if (rec) return rec;
  }
  if (!ids.length && !isAgentEnv(io.env)) {
    const people = records(ctx.key).filter((r) => r.tool === "human");
    if (people.length === 1) return people[0];
  }
  const here = records(ctx.key).filter((r) => !r.env && envTools(io.env).includes(r.tool)).map((r) => r.name);
  return none(here.length ? `which participant are you? Add --as NAME (joined here: ${here.join(", ")}), or run: ${join}` : `this session hasn't joined this repo's collab. Run: ${join}`);
}

function toolOf(io, flags) {
  const marks = envTools(io.env);
  if (flags.tool !== undefined) {
    if (!TOOLS.includes(flags.tool)) fail(EXIT.PRECONDITION, `--tool is one of: ${TOOLS.join(", ")}`);
    if (marks.length && !marks.includes(flags.tool)) {
      if (flags.tool === "human") fail(EXIT.PRECONDITION, `only a person joins as a person, in a terminal of their own (this shell shows ${marks.map(toolName).join(" and ")}).`);
      const extra = flags.tool === "other" ? " If this is another agent started from inside it, your user can start it in a terminal of its own or give it an AI_AGENT of its own." : "";
      fail(EXIT.PRECONDITION, `this shell shows ${marks.map(toolName).join(" and ")}, not ${toolName(flags.tool)}.${extra}`);
    }
    return flags.tool;
  }
  if (marks.length === 1) return marks[0];
  if (marks.length > 1) fail(EXIT.PRECONDITION, `this shell carries marks of ${marks.join(" and ")}. Say which one you are: --tool ${marks.join(" or --tool ")}`);
  return "human";
}

// A command's own notes that every session should see: hooks that never ran, a remote that doesn't
// answer.
function notes(rec, io) {
  const out = [];
  if (HOOK_TOOLS.includes(rec.tool) && !rec.hookAt && Date.parse(iso()) - Date.parse(rec.joinedAt) > 15 * 60_000) {
    const s = hooksStatus(rec.tool, { env: io.env });
    out.push(`Note: the between-turns hook has not run in this session since you joined ${ago(rec.joinedAt, iso())}. If a turn has ended since, messages don't reach you by themselves: check with ${command(rec)} inbox, and tell your user: ${s.status === "present" ? AFTER[rec.tool] : `${command(null)} hooks install ${rec.tool}`}`);
  }
  const trouble = remoteTrouble(rec);
  if (trouble) out.push(`Note: the last look at the remote failed (${line1(trouble, 200)}).`);
  return out;
}

// ---------------------------------------------------------------------------
// Commands

function readBody(flags, pos, io) {
  if (flags["body-file"] === true) fail(EXIT.PRECONDITION, "--body-file needs a path (or - for stdin)");
  if (typeof flags["body-file"] === "string") {
    if (flags["body-file"] === "-") return io.stdin();
    try {
      return readFileSync(path.resolve(io.cwd, flags["body-file"]), "utf8");
    } catch (e) {
      fail(EXIT.PRECONDITION, `could not read ${flags["body-file"]}: ${e.code ?? e.message}`);
    }
  }
  if (typeof flags.body === "string") return flags.body;
  return pos.join(" ");
}

const gitIn = (io, args) => git(args, { cwd: io.cwd, allowFail: true }).stdout.trim();

// The branch the sender works on, and whether the others can see it.
function whereAmI(ctx, io) {
  const branch = gitIn(io, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const head = gitIn(io, ["rev-parse", "--short=10", "HEAD"]);
  if (!branch || !head) return { stamp: {} };
  const pushed = gitIn(io, ["rev-list", "--count", "--max-count=1", "HEAD", "--not", `--remotes=${ctx.remote}`]) === "0";
  return { stamp: { branch, head }, unpushed: pushed ? null : branch };
}

function takeSend(rec) {
  if (rec.tool === "human") return;
  const b = rec.budget ?? freshBudget(rec.limit);
  if (b.sends <= 0) fail(EXIT.PRECONDITION, `you have sent ${2 * (rec.limit ?? freshBudget().wakes)} messages since your user last wrote to you. Stop here, tell your user where things stand, and go on when they answer.`);
}

const spendSend = (rec) => updateRecord(rec.key, rec.name, (r) => {
  r.budget ??= freshBudget(r.limit);
  r.budget.sends -= 1;
});

const cardNote = (card, now) => {
  if (!card?.pausedAt) return "";
  if (card.pausedWhy === "usage") return ` It ${awayText(card, now)}, so it will not take this until then.`;
  return ` Its human is away (since ${ago(card.pausedAt, now)}), so it will not take this until they are back.`;
};

// The others' view of a participant that takes no work: "its human is away (since 5 min ago)", or
// "reached its usage limit (resets in 2 h)".
const awayNote = (card, now) => (card.pausedWhy === "usage" ? awayText(card, now) : `its human is away (since ${ago(card.pausedAt, now)})`);

// The usage limit, said by a command (an agent without hooks hears it no other way): what a reading
// means, once.
function usageSay(ctx, rec, io, st = null) {
  if (!rec?.usage?.limit) return "";
  const u = usageCheck(rec, { open: () => ctx, env: io.env, st });
  if (u.text) io.out(u.text);
  return u.text;
}

// Its card takes work again, if the usage limit had paused it.
function backFromUsage(ctx, rec) {
  const card = bestEffort(() => inbox.state(store.read(ctx).files).agents.get(rec.name), null);
  if (card?.pausedWhy === "usage") setPaused(ctx, rec, false);
}

// Where a participant's usage comes from, in words.
function usageSource(rec, env) {
  if (env.COLLAB_USAGE_CMD) return "the command in COLLAB_USAGE_CMD";
  const cmd = usageCommands()[rec.tool];
  if (cmd) return `the command ${JSON.stringify(cmd)} (collab usage-source ${rec.tool})`;
  if (rec.tool === "claude") return `usage-handoff's reading (${path.join(handoffHome(env), "usage-cache.json")})`;
  return null;
}

const percent = (n) => `${Math.floor(n)}%`;
const resets = (at) => (at ? `, resets ${at.slice(0, 16).replace("T", " ")} UTC` : "");

function usageNowText(rec, env) {
  const r = readUsage(rec, { env });
  if (!r) return "Now: not known. Until it is, nothing is passed on.";
  return `Now: ${percent(r.pct)}${resets(r.resetsAt)}${r.pct >= rec.usage.limit ? ", over the limit" : ""}.`;
}

// A Codex session id is codex-<thread>; the app's automations name the thread.
const threadOf = (session) => (typeof session === "string" && session.startsWith("codex-") ? session.slice("codex-".length) : null);

// What join says about a Codex thread's heartbeat automation (heartbeat.mjs).
function codexBeat(ctx, rec, id, io) {
  const a = bestEffort(() => codexAutomation(threadOf(id), { env: io.env }), undefined);
  if (a?.status === "ACTIVE") return `Heartbeat: this thread has one (automation ${a.id}), so asks don't sit while it is idle.`;
  if (a) return `Heartbeat: this thread's automation ${a.id} is ${String(a.status).toLowerCase()}, so asks may sit while it is idle. It is turned off: ask your user before you turn it on again.`;
  bestEffort(() => updateRecord(ctx.key, rec.name, (r) => { r.beatToldAt = iso(); }));
  return codexHowTo(rec);
}

// The chat bots (bots/), loaded only when they are wanted. They are beside the skill in the repo, and
// beside its copy in ~/.collab when collab was installed with --copy.
async function chatBots() {
  const dirs = [new URL("../../../bots/", import.meta.url), new URL("../../bots/", import.meta.url), new URL("bots/", `${pathToFileURL(home())}/`)];
  const dir = dirs.find((d) => existsSync(fileURLToPath(new URL("lib/commands.mjs", d))));
  if (!dir) fail(EXIT.ENV, "this install of collab has no chat bots. Run the installer again: node scripts/install.mjs, in the collab.ai folder.");
  return import(new URL("lib/commands.mjs", dir).href);
}

// Is there a chat bot for this repo on this machine? Then a join starts it again if it stopped.
const roomsOf = (key) => Object.keys(inbox.CHATS).filter((p) => existsSync(path.join(home(), "chat", p, "rooms", `${key}.json`)));

const COMMANDS = {
  async join(ctx, { flags }, io) {
    const chats = Object.keys(inbox.CHATS).filter((p) => flags[p] !== undefined);
    // Another channel, for a repo that is in one chat: there is no doubt which chat is meant.
    if (!chats.length && flags.channel !== undefined) {
      const on = roomsOf(ctx.key);
      if (on.length > 1) fail(EXIT.PRECONDITION, `--channel for which chat? This repo is in ${on.map((p) => inbox.CHATS[p]).join(" and ")}. Add ${on.map((p) => `--${p}`).join(" or ")}.`);
      chats.push(...on);
    }
    if (!chats.length) for (const f of ["supervisor", "server", "channel", "bots-channel", "po-channel", "setup"]) if (flags[f] !== undefined) fail(EXIT.PRECONDITION, `--${f} goes with --discord, --slack or --teams`);
    const tool = toolOf(io, flags);
    const helpers = flags.subagents === undefined ? null : subagentCount(flags.subagents);
    needFullAccess(ctx);
    const [id = null] = sessions(io, { tool });
    const mine = sessionRecord(ctx.key, id);
    if (flags.as === true) fail(EXIT.PRECONDITION, "--as needs a name");
    const asked = typeof flags.as === "string" ? flags.as : null;
    if (asked && !NAME_RE.test(asked)) fail(EXIT.PRECONDITION, "a name is 2 to 31 lower-case letters, digits and dashes, and starts with a letter");
    if (asked === "all") fail(EXIT.PRECONDITION, '"all" means everyone; pick another name');
    if (mine && asked && asked !== mine.name) fail(EXIT.PRECONDITION, `this session is ${mine.name} here already. To change its name: ${command(mine)} leave, then join again.`);
    const now = iso();
    const by = line1(ctx.login || ctx.userName, 40);
    // An unbound record of the same tool on this machine can be adopted by a session with no participant here yet.
    const held = asked ? loadRecord(ctx.key, asked) : null;
    const adopt = !mine && held && !held.session && held.tool === tool ? held : null;
    const prev = mine ?? adopt;
    const epoch = prev?.epoch ?? randomBytes(6).toString("hex");
    const rawBase = by.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 18);
    const base = tool === "human" ? (NAME_RE.test(rawBase) ? rawBase : "human") : tool;
    const pick = () => (tool === "human" ? base : `${base}-${WORDS[randomBytes(2).readUInt16BE() % WORDS.length]}`);
    let name = mine?.name ?? asked ?? pick();
    let r;
    for (let i = 0; ; i++) {
      try {
        r = store.write(ctx, (files) => inbox.join(files, { name, tool, by, epoch, now, take: flags.take === true, holding: prev?.epoch ?? null }));
        break;
      } catch (e) {
        if (!isCollabError(e) || !e.details?.taken || mine || asked || i >= 8) throw e;
        name = `${base}-${WORDS[randomBytes(2).readUInt16BE() % WORDS.length]}${i > 3 ? `-${randomBytes(1)[0]}` : ""}`;
      }
    }
    const isPublic = prev?.public ?? store.isPublic(ctx);
    const open = r.inbox.filter((m) => m.box === "open").length;
    let rec = {
      name, key: ctx.key, tool, by, session: id, env: Boolean(id), epoch, clone: ctx.common, top: ctx.top, repo: ctx.repo,
      public: isPublic, joinedAt: prev?.joinedAt ?? now, hookAt: prev?.hookAt ?? null, host: prev?.host ?? null,
      limit: prev?.limit, budget: prev?.budget ?? freshBudget(prev?.limit), told: prev?.told ?? {}, pointed: prev?.pointed ?? [], paused: false, open,
    };
    if (prev) {
      rec = updateRecord(ctx.key, name, (cur) => ({ ...cur, tool, by, session: id, env: Boolean(id), clone: ctx.common, top: ctx.top, repo: ctx.repo, public: isPublic, paused: false, open })) ?? rec;
    } else {
      saveRecord(ctx.key, name, rec);
    }
    if (flags.take === true || !prev) dropInFlight(ctx.key, name);
    const out = [`You are ${name} in ${repoName(rec)}'s collab (${toolName(tool)}).`];
    if (id) {
      bindSession(id, ctx.key, name);
      dropPending(ctx.key, name);
    } else if (tool !== "human") out.push(`Your tool gives its shell no session id, so every collab command you run starts with: ${command(rec)}`);
    if (!id && (HOOK_TOOLS.includes(tool) || envVarOf(tool))) out.push(`(${addPending(ctx.key, name, tool)}: your tool's hook finds this line and knows that this session is ${name}.)`);
    out.push(r.others.length ? `Here: ${r.others.map((c) => `${c.name} (${c.bot ? "chat bot" : toolName(c.tool)}${c.by ? `, ${c.by}` : ""}, seen ${ago(c.seenAt, now)}${c.pausedAt ? `, ${c.pausedWhy === "usage" ? awayText(c, now) : "its human is away"}` : ""})`).join("; ")}` : "Nobody else is here yet.");
    if (r.gone.length) out.push(`Removed, unseen for two days: ${r.gone.join(", ")}`);
    out.push("Others join from a clone of this repo: /collab in Claude Code, Gemini CLI and opencode, $collab in Codex.");
    if (isPublic) out.push("This repo is public: anyone can read the messages. Write nothing in them that isn't for everyone.");
    if (HOOK_TOOLS.includes(tool)) {
      const h = installHooks(tool, { env: io.env, force: true });
      const trust = tool === "codex" && !rec.hookAt ? " Codex runs it only once you have trusted it: if its user hasn't yet, /hooks shows it." : "";
      if (h.status === "present") out.push(`Between-turns hook: in place.${trust} ${IDLE[tool]}`);
      else if (h.status === "installed") out.push(`Between-turns hook: installed in ${h.file}. ${AFTER[tool]} ${IDLE[tool]}`);
      else if (h.status === "updated") out.push(`Between-turns hook: updated in ${h.file}, so that its listener waits for as long as the session lives. ${AFTER[tool]} ${IDLE[tool]}`);
      else out.push(`Between-turns hook: NOT installed (${h.file}: ${h.why}). Tell your user to add this there:\n${manual(tool)}`);
    } else if (tool !== "human") {
      out.push(`There is no between-turns hook for this tool. Check after every turn: ${command(rec)} inbox. ${keepListening(rec)}`);
    }
    if (tool === "codex") out.push(codexBeat(ctx, rec, id, io));
    if (helpers !== null) saveSubagents(helpers);
    if (helpers !== null || tool !== "human") out.push(subagentsLine());
    io.out(out.join("\n"));
    if (r.inbox.length) showInbox(ctx, rec, io);
    if (chats.length) await (await chatBots()).connect(ctx, rec, chats, flags, io);
    else if (roomsOf(ctx.key).length) await (await chatBots()).revive(ctx, io);
  },

  send(ctx, { pos, flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const [target, ...rest] = pos;
    if (!target) fail(EXIT.PRECONDITION, `to whom? ${command(rec)} send NAME --body "..."   (${command(rec)} who lists them)`);
    const to = target === "all" ? "all" : list(target);
    const fyi = flags.fyi === true || to === "all";
    if (!fyi && to.length > 1) fail(EXIT.PRECONDITION, "an ask goes to one participant, or it would be done twice. Send each its own part, or --fyi if nobody has to do anything.");
    const body = inbox.checkBody(readBody(flags, rest, io));
    const subject = inbox.checkSubject(flags.subject) || inbox.subjectOf(body);
    takeSend(rec);
    const where = whereAmI(ctx, io);
    const now = iso();
    const r = store.write(ctx, (files) => inbox.send(files, { from: rec.name, epoch: rec.epoch, now, to, kind: fyi ? "note" : "ask", subject, body, ...where.stamp, again: flags.again === true }));
    spendSend(rec);
    io.out(r.sent.map((s) => `Sent #${s.n} to ${s.to}.${cardNote(s.card, now)}`).join("\n"));
    if (!fyi) io.out(HOOK_TOOLS.includes(rec.tool) ? "The answer comes by itself. Go on with your own part; don't wait for it unless you have nothing else to do." : `Go on with your own part; check for the answer with ${command(rec)} inbox, or wait with ${command(rec)} wait.`);
    if (!fyi && where.unpushed) io.out(`Your branch ${where.unpushed} has commits that aren't pushed: nobody else can see them.`);
    if (rec.public) io.out("(This repo is public: anyone can read this message.)");
    io.out(notes(rec, io).join("\n"));
  },

  reply(ctx, { pos, flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const n = number(pos[0], "reply");
    const body = inbox.checkBody(readBody(flags, pos.slice(1), io));
    takeSend(rec);
    const stamp = {};
    if (flags.branch !== undefined) {
      if (flags.branch === true || flags.branch === "") fail(EXIT.PRECONDITION, "--branch needs a branch name");
      const b = String(flags.branch);
      const head = /^[\w][\w./+-]*$/.test(b) ? store.branchHead(ctx, b) : null;
      if (!head) fail(EXIT.PRECONDITION, `${line1(b, 80)} is not on ${ctx.remote}, so nobody else can see it. Push it first, then reply.`);
      Object.assign(stamp, { branch: b, head: head.slice(0, 10) });
    }
    const now = iso();
    const subject = inbox.checkSubject(flags.subject) || undefined;
    const r = store.write(ctx, (files) => inbox.reply(files, { from: rec.name, epoch: rec.epoch, now, n, body, ask: flags.ask === true, again: flags.again === true, subject, ...stamp }));
    spendSend(rec);
    setOpen(rec, r.open);
    io.out(`Sent #${r.n} to ${r.to}.${r.closed.length ? ` Closed: ${r.closed.map((c) => `#${c}`).join(", ")}.` : ` #${n} stays open until you answer it.`}`);
    io.out(notes(rec, io).join("\n"));
  },

  done(ctx, { pos, flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const ns = pos.map((p) => number(p, "done"));
    if (!ns.length) fail(EXIT.PRECONDITION, `which one? ${command(rec)} done N`);
    const r = store.write(ctx, (files) => inbox.done(files, { from: rec.name, epoch: rec.epoch, now: iso(), ns, drop: flags.drop === true }));
    setOpen(rec, r.open);
    if (r.cleared.length) io.out(`Cleared ${r.cleared.map((n) => `#${n}`).join(", ")}.`);
    for (const w of r.withdrawn) io.out(`Took #${w.n} back from ${w.to}.${w.started ? " It had been picked up, so they are told to stop; look for a branch before you give it to someone else." : ""}`);
  },

  // Passes asks on with a note of where they got to (inbox.pass). It costs no send: it has to work
  // for an agent that is spent, or over its usage limit.
  pass(ctx, { pos, flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const ns = pos.map((p) => number(p, "pass"));
    if (!ns.length) fail(EXIT.PRECONDITION, `which one? ${command(rec)} pass N --body "what is done, what is left, and on which branch"`);
    if (flags.body === undefined && flags["body-file"] === undefined) fail(EXIT.PRECONDITION, `say where it got to, for whoever takes it: ${command(rec)} pass ${ns[0]} --body "what is done, what is left, and on which branch"`);
    const body = inbox.checkBody(readBody(flags, [], io));
    if (flags.to !== undefined && (typeof flags.to !== "string" || !NAME_RE.test(flags.to))) fail(EXIT.PRECONDITION, `--to needs a participant's name (${command(rec)} who lists them)`);
    const where = whereAmI(ctx, io);
    const over = Boolean(rec.usage?.over);
    const r = store.write(ctx, (files) => inbox.pass(files, {
      from: rec.name, epoch: rec.epoch, now: iso(), ns, to: flags.to ?? null, prefer: rec.usage?.to ?? null, body,
      why: over ? "usage" : null, until: over ? rec.usage.resetsAt ?? null : null, ...where.stamp,
    }));
    setOpen(rec, r.open);
    for (const p of r.passed) io.out(`Passed #${p.n} to ${p.to}.${p.skipped.length ? ` Not to ${p.skipped.map((s) => `${s.name} (${s.why})`).join(", ")}.` : ""}`);
    for (const b of r.back) io.out(`Nobody else can take #${b.n} now, so it went back to ${b.to} as not done, with your note.`);
    for (const n of r.kept) io.out(`#${n} stays with you: nobody else can take it, and whoever sent it left the collab. Tell your user.`);
    if (where.unpushed) io.out(`Your branch ${where.unpushed} has commits that aren't pushed: nobody else can see them. Push it now.`);
  },

  // The task queue (tasks.mjs). Adding one costs a message, like a send.
  task(ctx, args, io) {
    const { flags } = args;
    return taskCommand(ctx, args, io, { who: (o) => whoAmI(ctx, io, flags, o), body: (rest) => readBody(flags, rest, io), send: takeSend, spend: spendSend });
  },

  inbox(ctx, { flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const st = showInbox(ctx, rec, io, { always: true });
    usageSay(ctx, rec, io, st);
  },

  show(ctx, { pos }, io) {
    const n = number(pos[0], "show");
    const { tip, files } = store.read(ctx);
    const st = inbox.state(files);
    const m = st.messages.find((x) => x.n === n) ?? fromHistory(ctx, tip, n);
    if (!m) fail(EXIT.PRECONDITION, `there is no message #${n}`);
    io.out(inbox.renderMessage(m, { st }).replace(/ asks you/, ` asks ${m.to.join(", ")}`).replace(/\n {3}(?:When done|Once you've).*$/, ""));
    const thread = store.history(ctx, tip, { trailer: `Collab-Thread: ${m.thread}`, limit: 40 });
    if (thread.length > 1) io.out(`\nThe thread:\n${thread.reverse().map((c) => `  ${c.at.slice(0, 16).replace("T", " ")}  ${line1(c.subject, 110)}`).join("\n")}`);
  },

  async wait(ctx, { flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    const forMs = duration(flags.for, 9 * 60_000);
    const human = rec.tool === "human";
    const b = rec.budget ?? freshBudget(rec.limit);
    if (!human && b.wakes <= 0) fail(EXIT.PRECONDITION, "you have waited and been woken often enough without your user. Stop here and tell them where things stand; messages wait until they write to you.");
    // Over its usage limit, an agent hears that first, and waits for nothing: no message reaches it
    // until the limit resets.
    if (!human && rec.usage?.limit) {
      if (usageSay(ctx, rec, io)) return;
      if (loadRecord(rec.key, rec.name)?.usage?.over) return void io.out(`You are over your usage limit, so no message reaches you until it resets. Pass on any ask you still hold (${command(rec)} pass N --body "..."), tell your user where things stand, and end your turn.`);
    }
    const FAIL_MS = 30_000;
    const LOOK_MIN_MS = 3000;
    const elapsed = (at) => { const d = Date.now() - at; return d < 0 ? Infinity : d; };
    const started = Date.now();
    let quiet = false; // it ended without a message
    const end = Date.now() + forMs;
    const rem = () => Math.max(0, end - Date.now());
    let said = Date.now();
    let looked = false;
    let seen;
    let st = null;
    let retry = false;
    let fetchFailTip = null;
    let fetchFailAt = 0;
    let failAt = null;
    let lastError = null;
    let entriesKey = null;
    let recoverBusy = false;
    let recoverHeld = false;
    try {
      for (;;) {
        const left = rem();
        const entries = readInFlight(rec.key, rec.name);
        const curEntriesKey = entries.length ? JSON.stringify(entries) : "";
        const t = store.poll(ctx, { maxAgeMs: 5000, timeout: looked && left < LOOK_MIN_MS ? 0 : Math.min(20_000, Math.max(LOOK_MIN_MS, left)) });
        looked = true;
        if (t.error) lastError = t.error;
        if (t.tip) {
          const tipChanged = t.tip !== seen;
          let loaded = false;
          if (tipChanged) {
            if (t.error) {
              const files = store.readLocal(ctx, t.tip);
              if (files) { st = inbox.state(files); seen = t.tip; loaded = true; }
            } else if (fetchFailTip !== t.tip || elapsed(fetchFailAt) >= FAIL_MS) {
              try {
                st = inbox.state(store.readAt(ctx, t.tip, { timeout: Math.min(20_000, Math.max(500, rem())) }).files);
                seen = t.tip;
                fetchFailTip = null;
                fetchFailAt = 0;
                failAt = null;
                loaded = true;
                lastError = null;
              } catch (e) {
                if (!isCollabError(e)) throw e;
                fetchFailTip = t.tip;
                fetchFailAt = Date.now();
                lastError = e.message;
              }
            }
          } else if (!t.error && fetchFailTip === null && failAt === null && !retry) {
            lastError = null;
          }
          const backingOff = failAt !== null && elapsed(failAt) < FAIL_MS;
          const entriesChanged = curEntriesKey !== entriesKey;
          const needRecover = entries.length > 0 && (entriesChanged || tipChanged || recoverBusy || recoverHeld);
          if (!entries.length) {
            entriesKey = "";
            recoverBusy = false;
            recoverHeld = false;
          }
          if (st && (loaded || needRecover || (retry && !t.error && !backingOff) || Date.now() - said > 60_000)) {
            retry = false;
            const stood = standing(ctx, rec, st, { timeout: Math.min(20_000, Math.max(500, rem())), offline: Boolean(t.error) });
            if (stood.out) return void io.out(stood.out);
            if (!stood.st) retry = true;
            else {
              st = stood.st;
              if (needRecover) {
                const recov = recover(ctx, rec, seen, st, { only: human ? null : "waking", room: CLI_ROOM, maxRoom: CLI_ROOM, lockWaitMs: Math.min(60_000, Math.max(500, rem())) });
                recoverBusy = recov.lockBusy;
                recoverHeld = recov.held;
                if (recov.lockBusy) {
                  retry = true;
                  lastError = "another session on this machine is writing to the inbox";
                } else {
                  const after = readInFlight(rec.key, rec.name);
                  entriesKey = after.length ? JSON.stringify(after) : "";
                }
                if (recov.text) return void printAndSettle(io, recov);
              }
              const fresh = inbox.boxOf(st, rec.name).filter((m) => m.box === "new");
              const wantMail = human ? fresh.length > 0 : fresh.some(inbox.wakes);
              if (wantMail) {
                if (t.error || backingOff) {
                  retry = true;
                } else {
                  try {
                    const got = deliver(ctx, rec, { room: CLI_ROOM, maxRoom: CLI_ROOM, only: human ? null : "waking", budgetMs: Math.min(60_000, Math.max(500, rem())) });
                    failAt = null;
                    if (got.text) return void printAndSettle(io, got);
                    if (got.tip && readInFlight(rec.key, rec.name).length) {
                      const post = recover(ctx, rec, got.tip, got.st, { only: human ? null : "waking", room: CLI_ROOM, maxRoom: CLI_ROOM, lockWaitMs: Math.min(60_000, Math.max(500, rem())) });
                      if (post.text) return void printAndSettle(io, post);
                    }
                  } catch (e) {
                    if (!isCollabError(e) || e.fatal) throw e;
                    retry = true;
                    if (!e.details?.lockBusy) failAt = Date.now();
                    lastError = e.message;
                  }
                }
              } else if (!t.error) {
                refresh(ctx, rec, st, { budgetMs: Math.min(20_000, Math.max(500, rem())) });
                if (rem() > LOOK_MIN_MS) bestEffort(() => watch(ctx, rec, st, { lookMs: Math.min(12_000, rem() / 2), writeMs: Math.min(15_000, rem() / 2) }));
              }
              const due = overdueText(rec, st);
              if (due) return void io.out(due);
            }
          }
        }
        if (Date.now() >= end) {
          const waiting = st ? inbox.boxOf(st, rec.name).filter((m) => m.box === "new") : [];
          const hasWaiting = human ? waiting.length > 0 : waiting.some(inbox.wakes);
          if (lastError) fail(EXIT.ENV, `could not check the inbox: ${lastError}`);
          if (hasWaiting || recoverBusy) fail(EXIT.ENV, "could not take delivery of waiting messages; run collab inbox");
          // The heartbeat of a tool without a hook: a long wait that ends while the agent holds an ask
          // says so, and costs a wake-up like any other.
          const asks = !human && st && Date.now() - started >= io.quietWaitMs ? held(st, rec.name, loadRecord(rec.key, rec.name) ?? rec) : [];
          if (asks.length) return void io.out(heldText(rec, asks, iso()));
          quiet = true;
          return void io.out(`No message in ${flags.for ?? "9m"}.${human || IDLE[rec.tool] ? "" : `\nTo keep listening, run it again: ${command(rec)} wait --for 9m`}`);
        }
        if (Date.now() - said > io.sayMs) {
          said = Date.now();
          io.out("still waiting"); // Gemini CLI stops a command that prints nothing for 5 minutes
        }
        await new Promise((res) => setTimeout(res, Math.min(1000, Math.max(50, end - Date.now()))));
      }
    } finally {
      // A wake-up is what woke the agent. A long wait that ended quietly woke nobody, so listening for
      // hours costs nothing; a short one still counts, so an agent that polls fast still runs out.
      const free = quiet && Date.now() - started >= io.quietWaitMs;
      if (!human && !free) bestEffort(() => updateRecord(rec.key, rec.name, (r) => { r.budget ??= freshBudget(r.limit); r.budget.wakes -= 1; }));
    }
  },

  who(ctx, { flags }, io) {
    const { files } = store.read(ctx);
    const st = inbox.state(files);
    const rec = whoAmI(ctx, io, flags, { optional: true });
    const now = iso();
    if (!st.agents.size) return io.out(`Nobody is in this repo's collab. Join: ${command(null)} join`);
    const supervisor = inbox.supervisorOf(st);
    for (const c of st.agents.values()) {
      const box = inbox.boxOf(st, c.name);
      const waiting = box.filter((m) => m.box === "new").length;
      const open = box.filter((m) => m.box === "open");
      io.out(`${c.name}${c.name === rec?.name ? " (you)" : ""}: ${c.bot ? "chat bot" : toolName(c.tool)}${c.by ? `, ${c.by}` : ""}${c.name === supervisor ? ", supervisor (answers the product owner)" : ""}, seen ${ago(c.seenAt, now)}${c.pausedAt ? `, ${awayNote(c, now)}` : ""}; ${waiting} waiting, ${open.length} open${open.length ? ` (${open.map((m) => `#${m.n}`).join(", ")})` : ""}${heldBy(st, c.name).map((t) => `; task ${short(t)}: ${t.title}`).join("")}`);
    }
    if (rec) io.out(notes(rec, io).join("\n"));
  },

  log(ctx, { flags }, io) {
    const tip = store.tip(ctx);
    if (!tip) return io.out("Nothing has been sent in this repo's collab yet.");
    store.readAt(ctx, tip);
    const n = Math.min(200, Math.max(1, Number(flags.n ?? 20) || 20));
    for (const c of store.history(ctx, tip, { limit: n }).reverse()) io.out(`${c.at.slice(0, 16).replace("T", " ")}  ${line1(c.subject, 120)}`);
    if (ctx.repo) io.out(`In the browser: https://github.com/${ctx.repo}/tree/${tip}`);
  },

  async status(ctx, { flags }, io) {
    if (!status.sinceOf(flags.since, Date.parse(iso()))) fail(EXIT.PRECONDITION, "--since takes a time like 45m, 2h, 3d or 1w, a date like 2026-12-01, or all");
    if (flags.agent !== undefined && (typeof flags.agent !== "string" || !NAME_RE.test(flags.agent))) fail(EXIT.PRECONDITION, "--agent needs a participant's name, as in: collab status --agent codex-birch");
    await redraw(io, flags, "collab status", (o) => statusOnce(ctx, flags, o));
  },

  // The tasks as a board (scripts/dashboard.mjs) and as a list (scripts/list.mjs). No participant is
  // needed to look.
  async dashboard(ctx, { flags }, io) {
    const { dashboard } = await import("../scripts/dashboard.mjs");
    const rec = bestEffort(() => whoAmI(ctx, io, flags, { optional: true }), null);
    await redraw(io, flags, "collab --dashboard", (o) => dashboard(ctx, flags, io, { rec, ...o }));
  },

  async list(ctx, { flags }, io) {
    (await import("../scripts/list.mjs")).list(ctx, flags, io, { rec: bestEffort(() => whoAmI(ctx, io, flags, { optional: true }), null) });
  },

  leave(ctx, { flags }, io) {
    const rec = whoAmI(ctx, io, flags);
    let tasks = [];
    const r = store.write(ctx, (files) => {
      tasks = heldBy(inbox.state(files), rec.name);
      return inbox.leave(files, { name: rec.name, by: rec.name, now: iso(), epoch: rec.epoch });
    }, {
      onPushDone: (_sha, outcome) => { if (outcome === "ok") forget(rec); },
    });
    forget(rec);
    io.out(`${rec.name} left.${r.bounced.length ? ` Unanswered asks went back to ${[...new Set(r.bounced)].join(", ")}.` : ""}${tasks.length ? ` In the queue again: ${tasks.map((t) => `${short(t)} (${t.title})`).join(", ")}.` : ""}`);
    const beat = rec.tool === "codex" ? bestEffort(() => codexAutomation(threadOf(rec.session), { env: io.env }), null) : null;
    if (beat) io.out(`Delete this thread's collab heartbeat (automation ${beat.id}) now with your automation tool (automation_update): it has nothing to do any more.`);
  },

  remove(ctx, { pos, flags }, io) {
    const name = pos[0] ?? "";
    const agent = isAgentEnv(io.env);
    const rec = whoAmI(ctx, io, flags, { optional: !agent });
    if (rec?.name === name) fail(EXIT.PRECONDITION, `that is you: ${command(rec)} leave`);
    const r = store.write(ctx, (files) => {
      const card = inbox.state(files).agents.get(name);
      if (agent && card && Date.parse(iso()) - Date.parse(card.seenAt) < 60 * 60_000) fail(EXIT.PRECONDITION, `${name} was seen ${ago(card.seenAt, iso())}, so it may be alive. Your user can remove it, in a terminal of their own: ${command(null)} remove ${name}`);
      return inbox.leave(files, { name, by: rec?.name ?? "human", now: iso(), epoch: rec?.epoch });
    });
    io.out(`Removed ${name}.${r.bounced.length ? ` Unanswered asks went back to ${[...new Set(r.bounced)].join(", ")}.` : ""}`);
  },

  limit(ctx, { pos, flags }, io) {
    if (isAgentEnv(io.env)) fail(EXIT.PRECONDITION, "only a person sets this limit, in a terminal of their own: it is what stops agents from talking to each other all night.");
    const n = number(pos[0], "limit");
    const rec = whoAmI(ctx, io, flags);
    updateRecord(rec.key, rec.name, (r) => { r.limit = n; r.budget = freshBudget(n); });
    io.out(`${rec.name} may be woken ${n} times and send ${2 * n} messages before it needs a word from its human.`);
  },

  // The usage limit (usage.mjs): at N% of its usage, an agent passes its asks on.
  "usage-limit"(ctx, { pos, flags }, io) {
    if (isAgentEnv(io.env)) fail(EXIT.PRECONDITION, "only a person sets a usage limit, in a terminal of their own: it decides when an agent hands its work to others.");
    const rec = whoAmI(ctx, io, flags);
    if (rec.tool === "human") fail(EXIT.PRECONDITION, `${rec.name} is a person; a usage limit is for an agent: collab usage-limit 80 --as NAME`);
    const [arg] = pos;
    if (arg === undefined) {
      if (!rec.usage?.limit) return void io.out(`${rec.name} has no usage limit. To set one: ${command(null)} usage-limit 80 --as ${rec.name}`);
      const from = usageSource(rec, io.env);
      io.out(`${rec.name} passes its asks on at ${rec.usage.limit}% of its usage${rec.usage.to ? `, to ${rec.usage.to} when it can take them` : ""}. Its usage comes from ${from ?? "nowhere yet"}.`);
      return void io.out(from ? usageNowText(rec, io.env) : `Tell collab how to read it: ${command(null)} usage-source ${rec.tool} --cmd "..."`);
    }
    if (arg === "off") {
      const had = Boolean(rec.usage);
      const r = updateRecord(rec.key, rec.name, (x) => { delete x.usage; }) ?? rec;
      backFromUsage(ctx, r);
      const tool = rec.tool === "claude" && !usageLimited("claude") ? setToolHook(false, { env: io.env }) : null;
      io.out(had ? `${rec.name} has no usage limit now.` : `${rec.name} had no usage limit.`);
      if (tool?.status === "removed") io.out(`No Claude Code participant on this machine has one, so the check after each tool call is out of ${tool.file} again.`);
      return;
    }
    const n = /^(\d{1,2})%?$/.exec(String(arg))?.[1];
    if (!n || !(Number(n) >= 1 && Number(n) <= 99)) fail(EXIT.PRECONDITION, `a usage limit is a percentage from 1 to 99, as in: collab usage-limit 80 --as ${rec.name}`);
    let to = null;
    if (flags.to !== undefined) {
      if (typeof flags.to !== "string" || !NAME_RE.test(flags.to)) fail(EXIT.PRECONDITION, "--to needs a participant's name, as in: --to codex-birch");
      if (flags.to === rec.name) fail(EXIT.PRECONDITION, "--to names who takes the asks: another agent");
      to = flags.to;
    }
    const r = updateRecord(rec.key, rec.name, (x) => { x.usage = { limit: Number(n), ...(to ? { to } : {}) }; }) ?? rec;
    // A new setting starts afresh (the line above dropped the old readings' marks): the next reading
    // decides, and pauses the card again if the agent is still over.
    backFromUsage(ctx, r);
    io.out(`${rec.name} passes its asks on at ${n}% of its usage, to ${to ? `${to} when it can take them, else to another agent` : "another agent"}. To turn it off: ${command(null)} usage-limit off --as ${rec.name}`);
    const from = usageSource(r, io.env);
    io.out(from ? `Its usage comes from ${from}. ${usageNowText(r, io.env)}` : `collab can't read ${toolName(rec.tool)}'s usage yet, so nothing happens until you tell it how: ${command(null)} usage-source ${rec.tool} --cmd "<a command that prints the percentage used>"`);
    if (rec.tool === "claude") {
      const h = setToolHook(true, { env: io.env });
      if (h.status === "installed") io.out(`Claude Code now runs a check after each tool call (in ${h.file}), so a long turn stops at the limit. ${AFTER.claude}`);
      else if (h.status === "unreadable") io.out(`Could not put the check after each tool call into ${h.file} (${h.why}), so the limit is checked only between turns.`);
    }
  },
};

// How many subagents: a whole number, or off.
function subagentCount(v) {
  const n = v === "off" ? 0 : /^\d{1,2}$/.test(String(v)) ? Number(v) : NaN;
  if (!(n <= MAX_SUBAGENTS)) fail(EXIT.PRECONDITION, `how many subagents may work at the same time: a number from 0 to ${MAX_SUBAGENTS}, or off. As in: collab subagents 3`);
  return n;
}

function saveSubagents(n) {
  if (!setSubagents(n)) fail(EXIT.CONTENTION, "another collab is changing it; run the command again");
}

const subagentsLine = () => {
  const n = subagents();
  return `Subagents: ${n ? `at most ${n} at the same time, for all your work here together` : "none, your user turned them off"}. To change it: ${command(null)} subagents N`;
};

// collab subagents [N|off]: a setting of this machine's. Needs no repo.
function subagentsCommand({ pos }, io) {
  if (pos.length) saveSubagents(subagentCount(pos[0]));
  io.out(subagentsLine());
}

// collab usage-source [TOOL] [--cmd "C" | off]: how this machine reads a tool's usage. Needs no repo.
function usageSourceCommand({ pos, flags }, io) {
  if (isAgentEnv(io.env)) fail(EXIT.PRECONDITION, "only a person sets where an agent's usage comes from, in a terminal of their own.");
  const tools = TOOLS.filter((t) => t !== "human");
  const [tool, what] = pos;
  const show = (t) => {
    const cmd = usageCommands()[t];
    return `${toolName(t)}: ${cmd ? `the command ${JSON.stringify(cmd)}` : t === "claude" ? `usage-handoff's reading (${path.join(handoffHome(io.env), "usage-cache.json")})` : "none"}`;
  };
  if (tool === undefined) return void io.out(tools.map(show).join("\n"));
  if (!tools.includes(tool)) fail(EXIT.PRECONDITION, `collab usage-source takes one of: ${tools.join(", ")}`);
  if (what === "off" || flags.cmd === "off") {
    if (!setUsageCommand(tool, null)) fail(EXIT.CONTENTION, "another collab is changing it; run the command again");
    return void io.out(`${show(tool)}${tool === "claude" ? "" : ". collab can't read its usage now, so a usage limit does nothing for it."}`);
  }
  if (flags.cmd === undefined) return void io.out(show(tool));
  if (typeof flags.cmd !== "string" || !flags.cmd.trim()) fail(EXIT.PRECONDITION, `--cmd needs a command that prints the percentage used, as a number or JSON {"pct": 82, "resetsAt": "<time>"}`);
  if (!setUsageCommand(tool, flags.cmd.trim())) fail(EXIT.CONTENTION, "another collab is changing it; run the command again");
  const r = parseReading(runCommand(flags.cmd.trim(), CMD_MS));
  io.out(`${toolName(tool)}'s usage now comes from ${JSON.stringify(flags.cmd.trim())}. ${r ? `It printed ${percent(r.pct)}${resets(r.resetsAt)}.` : `It printed nothing collab can read just now (a number, or JSON {"pct": 82, "resetsAt": "<time>"}), so it counts as not known: nothing is passed on while it is.`}`);
}

function number(v, what) {
  const n = /^#?([1-9]\d{0,15})$/.exec(String(v ?? ""))?.[1];
  if (!n || !Number.isSafeInteger(Number(n))) fail(EXIT.PRECONDITION, `collab ${what} needs a number, as in: collab ${what} 12`);
  return Number(n);
}

function printAndSettle(io, res) {
  try {
    io.out(res.text);
  } catch (e) {
    res.release?.();
    throw e;
  }
  res.settle?.();
}

function showInbox(ctx, rec, io, { always = false } = {}) {
  let st = null;
  let before = [];
  let printed = false;
  const shown = new Set();
  if (readInFlight(rec.key, rec.name).length) {
    const at = store.read(ctx);
    st = inbox.state(at.files);
    const recov = recover(ctx, rec, at.tip, st, { room: CLI_ROOM, maxRoom: CLI_ROOM, lockWaitMs: 60_000 });
    if (recov.lockBusy) fail(EXIT.CONTENTION, "another session on this machine is writing to the inbox; run the command again");
    if (recov.text) {
      printAndSettle(io, recov);
      printed = true;
      for (const m of recov.got) shown.add(m.n);
    }
    before = recov.before;
  }
  if (!printed && (!st || inbox.boxOf(st, rec.name).some((m) => m.box === "new"))) {
    const r = deliver(ctx, rec, { room: CLI_ROOM, maxRoom: CLI_ROOM, fresh: readInFlight(rec.key, rec.name).length > 0 });
    st = r.st;
    before = r.before.filter((m) => !shown.has(m.n));
    if (r.text) {
      printAndSettle(io, r);
      printed = true;
    } else if (r.tip && readInFlight(rec.key, rec.name).length) {
      const post = recover(ctx, rec, r.tip, st, { room: CLI_ROOM, maxRoom: CLI_ROOM, lockWaitMs: 60_000 });
      if (post.text) {
        printAndSettle(io, post);
        printed = true;
        for (const m of post.got) shown.add(m.n);
        before = post.before.filter((m) => !shown.has(m.n));
      }
    }
  }
  const extra = [];
  if (!printed && always) extra.push("Nothing new.");
  const line = bestEffort(() => inbox.openLine(before, iso()), "");
  if (line) extra.push(`${line}. To read one again: ${command(rec)} show N`);
  const due = st ? overdueText(rec, st) : "";
  if (due) extra.push(due);
  if (always) extra.push(...bestEffort(() => notes(rec, io), []));
  if (extra.length) io.out(`${printed ? "\n" : ""}${extra.join("\n\n")}`);
  return st;
}

// Prints what look() gives, once, or with --watch again and again until Ctrl+C.
async function redraw(io, flags, what, look) {
  if (flags.watch === undefined) return void io.out(look());
  if (isAgentEnv(io.env)) fail(EXIT.PRECONDITION, `--watch is for a terminal of your own: it never ends. An agent runs ${what} without it.`);
  const every = duration(flags.watch === true ? "10s" : /^\d+(?:\.\d+)?$/.test(String(flags.watch)) ? `${flags.watch}s` : flags.watch, NaN);
  if (!(every >= 2000)) fail(EXIT.PRECONDITION, `--watch takes how often to redraw, 2s or more, as in: ${what} --watch 10s`);
  for (let i = 1; ; i++) {
    const text = look({ maxAgeMs: every });
    const at = iso().slice(11, 19);
    io.out(`${io.tty ? "\x1b[H\x1b[2J" : i > 1 ? "\n" : ""}${text}\n\n${at} UTC, every ${every / 1000} s. Ctrl+C stops.`);
    if (io.watchTimes && i >= io.watchTimes) return;
    await new Promise((res) => setTimeout(res, every));
  }
}

// One look at the asks, as text or JSON, for collab status. It needs no participant: anyone with a
// clone may look. When the remote doesn't answer, it shows what this machine saw last.
function statusOnce(ctx, flags, { maxAgeMs = 0 } = {}) {
  const now = Date.parse(iso());
  const since = status.sinceOf(flags.since, now);
  const agent = flags.agent === undefined ? null : String(flags.agent);
  const { offline, ...found } = store.latest(ctx, { maxAgeMs });
  const at = found.tip ? found : null;
  const st = inbox.state(at?.files ?? new Map());
  const s = at ? status.collect(ctx, at.tip, st, { now, since: since.at, agent }) : status.summarize(new Map(), { now, since: since.at, agent });
  if (at && flags.since === undefined && !agent) bestEffort(() => status.keep(ctx.key, at.tip, s));
  if (flags.json === true) return JSON.stringify(status.toJson(s, { repo: ctx.repo ?? null, tip: at?.tip ?? null, offline }), null, 2);
  if (!at) return "Nothing has been sent in this repo's collab yet.";
  const text = status.render(s, { repo: ctx.repo ?? null, label: since.label, all: flags.all === true, verbose: flags.verbose === true });
  return offline ? `${text}\n\nNote: the remote didn't answer (${line1(offline, 200)}), so this is the inbox as this machine last saw it.` : text;
}

// A message that is not in anyone's inbox any more, as it was sent.
function fromHistory(ctx, tip, n) {
  const re = new RegExp(`^inbox/[^/]+/new/${n}\\.md$`);
  for (const c of store.history(ctx, tip, { trailer: `Collab-Message: ${n}`, limit: 5 })) {
    for (const [p, text] of store.readAt(ctx, c.sha).files) {
      if (!re.test(p)) continue;
      const m = inbox.parse(text);
      if (m?.n === n) return m;
    }
  }
  return null;
}

function hooksCommand({ pos, flags }, io) {
  const [what = "status", which = "all"] = pos;
  const tools = which === "all" ? HOOK_TOOLS : HOOK_TOOLS.filter((t) => t === which);
  if (!tools.length || !["status", "install", "uninstall"].includes(what)) fail(EXIT.PRECONDITION, `collab hooks [status|install|uninstall] [${HOOK_TOOLS.join("|")}]`);
  let bad = 0;
  for (const tool of tools) {
    const r = what === "status" ? hooksStatus(tool, { env: io.env }) : what === "install" ? installHooks(tool, { env: io.env, force: which !== "all" }) : uninstallHooks(tool, { env: io.env });
    const text = { present: "in place", installed: `installed. ${AFTER[tool]}`, updated: `updated: its listener now waits for as long as the session lives. ${AFTER[tool]}`, missing: "not installed", outdated: `in place, but its listener stops too soon: ${command(null)} hooks install ${tool}`, removed: "removed", "no tool": "not used on this machine", unreadable: `left alone (${r.why})` }[r.status];
    io.out(`${toolName(tool)}: ${text}${r.file && r.status !== "no tool" ? `   ${r.file}` : ""}`);
    if (r.status === "unreadable") {
      bad = EXIT.ENV;
      if (what === "install") io.out(`To add it by hand:\n${manual(tool)}`);
    }
  }
  return bad;
}

// ---------------------------------------------------------------------------

export async function main(argv, over = {}) {
  const io = {
    cwd: process.cwd(),
    env: process.env,
    stdin: () => readFileSync(0, "utf8"),
    sayMs: 60_000, // how often wait says that it is still waiting
    quietWaitMs: 5 * 60_000, // a wait at least this long that ends without a message costs no wake-up
    tty: Boolean(process.stdout.isTTY), // --watch clears the screen only in a terminal
    columns: process.stdout.columns, // how wide the dashboard may be, in a terminal
    out: (s) => { if (s) process.stdout.write(`${s}\n`); },
    err: (s) => process.stderr.write(`${s}\n`),
    ...over,
  };
  const args = parseArgs(argv);
  const { flags } = args;
  // /collab --dashboard and /collab --list have no command in front.
  const cmd = args.cmd ?? (flags.dashboard ? "dashboard" : flags.list ? "list" : null);
  try {
    if (flags.version === true || cmd === "version") return io.out(`collab ${VERSION}`), 0;
    if (!cmd || flags.help || cmd === "help") return io.out(HELP), 0;
    if (cmd === "hooks") return hooksCommand(args, io);
    if (cmd === "usage-source") return usageSourceCommand(args, io), 0;
    if (cmd === "subagents") return subagentsCommand(args, io), 0;
    if (cmd === "bot") return (await (await chatBots()).bot(args, io)) ?? 0;
    if (!Object.hasOwn(COMMANDS, cmd)) {
      fail(EXIT.PRECONDITION, REMOVED.has(cmd) ? `collab is an inbox for the whole repo now, so there is no "${cmd}" any more. Join with: ${command(null)} join   (collab help lists the commands)` : `unknown command "${line1(cmd, 40)}". collab help lists the commands.`);
    }
    if (flags.cwd) io.cwd = path.resolve(io.cwd, String(flags.cwd));
    const ctx = store.open(io.cwd);
    await COMMANDS[cmd](ctx, args, io);
    return 0;
  } catch (e) {
    if (e instanceof CollabError || isCollabError(e)) {
      io.err(`collab: ${e.message}`);
      return e.code;
    }
    if (sandboxCodes.has(e?.code) && e.path) {
      io.err(`collab: may not write ${e.path} (${e.code}). If this shell runs in a sandbox, collab needs a session with full access.`);
      return EXIT.ENV;
    }
    io.err(`collab: unexpected error: ${e?.stack ?? e}`);
    return EXIT.BUG;
  }
}
