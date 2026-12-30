// The rules of the chat, as pure functions: what a line in a channel asks for, and how a message of
// the collab reads there. Texts are Markdown; each platform's adapter turns them into its own.

import { inbox } from "./core.mjs";

const { clean, line1 } = inbox;

// ---------------------------------------------------------------------------
// Names

// "acme/Web App" -> "web-app": what a repo's channels start with. Lower case letters, digits and
// dashes are what Discord, Slack and Teams all take.
export const slug = (s, max = 40) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

export function channelNames(repo, top, { bots, po } = {}) {
  const base = slug(String(repo ?? "").split("/").pop() || String(top ?? "").split(/[\\/]/).filter(Boolean).pop() || "") || "collab";
  return { bots: slug(bots ?? `${base}-bots`, 80), po: slug(po ?? `${base}-po`, 80) };
}

export const botName = (platform) => `po-${platform}`;

// Which of two messages came first: below 0, a. Their ids grow with time. Discord's have 19 digits, more
// than a number holds, so as numbers two of the same millisecond would be the same.
export function order(a, b) {
  if (![a, b].every((x) => /^\d+$/.test(x))) return Number(a) - Number(b);
  const d = BigInt(a) - BigInt(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

// ---------------------------------------------------------------------------
// What a person wrote

export const COMMANDS = ["help", "who", "status", "supervisor", "pair"];

// "!supervisor codex-birch" -> { cmd: "supervisor", arg: "codex-birch" }, or null.
export function parseCommand(text) {
  const t = String(text ?? "").trim();
  const m = /^!([a-z]+)(?!\S)/i.exec(t);
  const cmd = m?.[1].toLowerCase();
  return cmd && COMMANDS.includes(cmd) ? { cmd, arg: t.slice(m[0].length).trim() } : null;
}

// In the bots' channel a line is for an agent only when it starts with its name: "codex-birch: ...",
// "@codex-birch ...", "all: ...". { to, text }, or null.
export function addressed(text, names) {
  const m = /^\s*(@)?([a-z][a-z0-9-]{1,30})\b\s*([:,])?\s*([\s\S]*)$/i.exec(text ?? "");
  const to = m?.[2].toLowerCase();
  if (!to || !(m[1] || m[3]) || !m[4].trim()) return null;
  return to === "all" || names.includes(to) ? { to, text: m[4].trim() } : null;
}

// The people an agent addresses: "@Zoe Miller", or "@Zoe" when it is clear who that is. Rather nobody
// than the wrong one: a first name doesn't count before what looks like a surname ("@Zoe Smith"). When
// "Zoe" is all that somebody is called, it does if they may write, or if everybody there is known
// (sure), so that no Zoe Smith is left out.
// people: [{ id, name, may, sure }]. Those who may write to the agents (may) go before all others, also with
// their first names, so that nobody gets their mentions by calling themselves "Zoe". Among them stand
// the agents, { name, agent: true }: "@codex-birch" is nobody else. make(person, doubt) gives what
// stands there instead; doubt: a single word, and the next one could still be a surname ("@kim park").
// Code stays as it is.
const WORD = "\\p{L}\\p{M}\\p{N}_";
const BEFORE = new RegExp(`[${WORD}@/.]$`, "u");
const GOES_ON = new RegExp(`^[-.]?[${WORD}]`, "u");
const NEXT = /^ +\p{L}/u;
const SURNAME = /^ +(?!I\b|\p{Lu}{2,4}(?!\p{L}))[\p{Lu}\p{Lt}\p{Lo}]/u; // not "I", nor "PR"; and in some scripts no letter is a capital
const fold = (s) => s.toLowerCase().replaceAll("\u0307", ""); // the dot that İ leaves behind
export function tag(text, people, make) {
  const book = new Map(); // what somebody is called -> { size, person }, or null: several are, or an agent
  for (const u of people) if (u.agent) book.set(fold(u.name), null);
  for (const may of [true, false]) {
    const firsts = new Map();
    for (const u of people) {
      const name = line1(u.name, 80);
      if (!name || !u.id || Boolean(u.may) !== may) continue;
      if (!book.has(fold(name))) book.set(fold(name), { size: name.length, person: u, clear: name.includes(" ") || Boolean(u.may || u.sure) });
      const [first] = name.split(" ");
      if (first === name) continue;
      const other = firsts.get(fold(first));
      firsts.set(fold(first), other === null || (other && other.person.id !== u.id) ? null : { size: first.length, person: u });
    }
    for (const [name, who] of firsts) if (!book.has(name)) book.set(name, who);
  }
  const byLetter = new Map();
  for (const [name, who] of [...book].filter(([, who]) => who).sort((a, b) => b[1].size - a[1].size)) byLetter.set(name[0], [...(byLetter.get(name[0]) ?? []), { name, ...who }]);
  if (!byLetter.size) return text;
  return outsideCode(text, (s) => {
    let out = "";
    let done = 0;
    for (let i = s.indexOf("@"); i >= 0; i = s.indexOf("@", i + 1)) {
      if (i < done || BEFORE.test(s.slice(Math.max(0, i - 2), i))) continue;
      const after = (size) => s.slice(i + 1 + size, i + 41 + size);
      const hit = byLetter.get(fold(s.slice(i + 1, i + 2))[0])?.find(({ name, size, clear }) => fold(s.slice(i + 1, i + 1 + size)) === name && !GOES_ON.test(after(size)) && (clear || !SURNAME.test(after(size))));
      if (!hit) continue;
      const end = i + 1 + hit.size;
      out += s.slice(done, i) + (make(hit.person, !hit.name.includes(" ") && NEXT.test(after(hit.size))) ?? s.slice(i, end));
      done = end;
    }
    return out + s.slice(done);
  });
}
const outsideCode = (text, fn) => String(text).split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/).map((s, i) => (i % 2 ? s : fn(s))).join("");

// The ids of the people a text addresses.
export function addressees(text, people) {
  const ids = new Set();
  tag(text, people, (u) => { ids.add(u.id); });
  return ids;
}

// Does it address, or could it, somebody who isn't among them?
export function strangeName(text, people) {
  let found = false;
  const agents = people.filter((u) => u.agent).map((u) => u.name);
  const re = new RegExp(`(?<![${WORD}@/.])@([${WORD}][${WORD}-]+)`, "gu");
  const left = tag(text, people, (_, doubt) => {
    found ||= doubt;
    return "";
  });
  outsideCode(left, (s) => {
    for (const m of s.matchAll(re)) if (!agents.includes(m[1].toLowerCase())) found = true;
    return s;
  });
  return found;
}

export const HELP = (supervisor) => [
  supervisor ? `Write here in plain words: **${supervisor}** gets it and answers. It hands parts to the other agents itself.` : "Write here in plain words: the supervisor agent gets it and answers. None is here now, so what you write waits for the next one.",
  "`!who` who is here · `!status` how the work is going · `!supervisor NAME` another agent answers here from now on · `!help`",
  "In the bots' channel, start a line with an agent's name to ask it directly: `codex-birch: what is left on the parser?`",
  "Merging, deploying, secrets and deleting need a word from the agent's own user in its terminal, not from here.",
].join("\n");

// ---------------------------------------------------------------------------
// What the agents hear

// The body of an ask from the chat. It says where it was written and by whom, because an agent
// weighs that; the frame around every message says what no message can authorize.
export function askBody({ text, user, where, files = [], about = null, supervisor = false }) {
  const out = [];
  if (about) out.push(`(About your #${about.n}${about.subject ? `: ${line1(about.subject, 80)}` : ""})`);
  out.push(clean(text).trim());
  if (files.length) out.push(`(${files.length === 1 ? "A file was" : `${files.length} files were`} attached, which you can't see from here: ${files.slice(0, 10).map((f) => line1(f, 80)).join(", ")})`);
  out.push(`--- written by ${line1(user, 40) || "someone"} in ${where} ---${supervisor ? "\nYou are the supervisor there: only you answer the product owner. Your reply is posted as it is, so write it for someone who doesn't read code: what is done, what isn't, and what you need from them. Delegate parts with collab send." : "\nYour reply is posted there."} When you address somebody, write @ and their name (@${line1(user, 40) || "Zoe"}): only that notifies them. Whoever asked is mentioned by itself.`);
  return out.join("\n\n");
}

// ---------------------------------------------------------------------------
// What the chat shows

export const BOTS_MAX = 1500; // a message in the bots' channel is cut here; collab show has the rest
const POST_PARTS = 6; // a message is split into this many posts at most

export function clip(text, max, more = "…") {
  const t = clean(text).trimEnd();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const at = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  let out = cut.slice(0, at > max * 0.7 ? at : max).trimEnd();
  if (((out.match(/^\s*```/gm) ?? []).length) % 2) out += "\n```";
  return `${out}\n${more}`;
}

// Splits a long text into posts of at most max characters, at a paragraph, line or word, and closes
// and opens a code block that a cut runs through.
export function split(text, max, { parts = POST_PARTS, more = "… (cut)" } = {}) {
  let rest = clean(text).trimEnd();
  const out = [];
  let fence = "";
  while (rest) {
    const head = fence ? `${fence}\n` : "";
    const room = max - head.length - 4; // 4: a closing fence
    if (head.length + rest.length <= max) {
      out.push(head + rest);
      break;
    }
    if (out.length === parts - 1) {
      out.push(clip(head + rest, max - more.length - 6, more));
      break;
    }
    const cut = rest.slice(0, room);
    const at = [cut.lastIndexOf("\n\n"), cut.lastIndexOf("\n"), cut.lastIndexOf(" ")].find((i) => i > room * 0.5) ?? room;
    const piece = rest.slice(0, at);
    rest = rest.slice(at).replace(/^ |^\n+/, "");
    let body = head + piece;
    for (const m of piece.matchAll(/^\s*(```[^\s`]*)/gm)) fence = fence ? "" : m[1];
    if (fence) body += "\n```";
    out.push(body);
  }
  return out.filter((p) => p.trim()); // no platform takes an empty post
}

const branchOf = (m) => (m.branch ? `Branch: \`${line1(m.branch, 100).replaceAll("`", "'")}\`${m.head ? ` at ${line1(m.head, 12)}` : ""}` : "");
// The subject, unless it only repeats the start of the body.
function subjectLine(m) {
  const s = line1(m.subject, 100);
  const start = line1(m.body, 200).replace(/^[#>*\-\s]+/, "");
  return !s || s === "(no subject)" || start.startsWith(s.replace(/…$/, "")) ? "" : `**${s}**`;
}

// One agent's message to another, as the bots' channel shows it. The post carries the sender's name.
export function trafficText(m, { command = "collab" } = {}) {
  const to = m.to.length > 1 ? (m.to.length > 3 ? `${m.to.length} agents` : m.to.join(", ")) : m.to[0];
  const last = m.via?.at(-1);
  if (last) {
    const note = m.body.split(/\n--- passed on by [^\n]*---\n/).at(-1);
    return [`↪️ passed #${m.n} on to **${to}**: ${line1(m.subject, 100)}`, clip(note === m.body ? "" : note, BOTS_MAX)].filter(Boolean).join("\n");
  }
  const re = m.re ? ` to #${m.re}` : "";
  const head = {
    ask: `❓ asks **${to}** (#${m.n}${m.re ? `, about #${m.re}` : ""})`,
    answer: `✅ answers **${to}** (#${m.n}${re})`,
    notice: `↩️ tells **${to}** (#${m.n})`,
    note: `💬 tells **${to}** (#${m.n})`,
  }[m.kind];
  return [head, subjectLine(m), clip(m.body, BOTS_MAX, `… (all of it: \`${command} show ${m.n}\`)`), branchOf(m)].filter(Boolean).join("\n");
}

// A message to the product owner, or to whoever asked in the bots' channel.
export function mailText(m, { from = m.from } = {}) {
  const tail = [branchOf(m)];
  if (m.kind === "ask") tail.push(`_${from} waits for your answer: write it here._`);
  return [m.kind === "answer" ? "" : subjectLine(m), clean(m.body).trim(), tail.filter(Boolean).join("\n")].filter(Boolean).join("\n\n");
}

// The post at the top of the PO channel, kept up to date: who is in here, and who of them answers.
export function rosterText({ repo, workers, supervisor, botsChannel, isPublic, now }) {
  const say = (c) => `**${c.name}** (${inbox.toolName(c.tool)}${c.by ? `, ${line1(c.by, 30)}` : ""}${c.pausedAt ? `, ${inbox.awayText(c, now)}` : ""})`;
  const boss = workers.find((c) => c.name === supervisor);
  const rest = workers.filter((c) => c.name !== supervisor);
  return [
    `**${line1(repo, 80)}** · the product owner's channel`,
    boss ? `⭐ ${say(boss)} is the supervisor. Write here, and it answers.` : "No agent is here now. What you write waits for the next one that joins.",
    rest.length ? `Also here, listening; the supervisor gives them their parts: ${rest.map(say).join(", ")}` : "",
    botsChannel ? `The agents' own messages to each other are in ${botsChannel}. \`!help\` says what you can do here.` : "`!help` says what you can do here.",
    isPublic ? "⚠️ This repo is public, and what is written here is kept in its git history: anyone can read it." : "",
  ].filter(Boolean).join("\n");
}

// Seen lately: a session that is there writes its card at least every six hours.
export const recent = (card, now) => Boolean(card) && Date.parse(now) - Date.parse(card.seenAt) <= inbox.RECENT_MS;

// Who answers when the supervisor is gone: the agent that has been here longest of those that are
// there and take work, then of those that are there, then of those that take work.
export const elect = (workers, now) => (workers.find((c) => !c.pausedAt && recent(c, now)) ?? workers.find((c) => recent(c, now)) ?? workers.find((c) => !c.pausedAt) ?? workers[0])?.name ?? null;

export const joined = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
