// Slack, in Socket Mode: no public address. It takes two tokens, because Slack has two: the bot's
// (xoxb-) and the app's for the socket (xapp-). https://docs.slack.dev

import { ChatError, api, keepConnected, openSocket, postOnce, request } from "./net.mjs";
import { addressees, split, tag } from "./rules.mjs";

const MAX = 3500; // Slack advises posts of at most 4000 characters
const EMOJI = { sent: "incoming_envelope", seen: "eyes" };
const FATAL = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "app_uninstalled", "not_allowed_token_type"]);
// Errors after which Slack may have done it all the same.
const MAYBE = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
// What Slack never takes, however often it is sent.
const REFUSED = new Set(["no_text", "msg_too_long", "invalid_arguments", "invalid_blocks"]);
// Kinds of message a person writes; every other subtype is Slack's own, or an edit.
const WRITTEN = new Set([undefined, "file_share", "thread_broadcast", "me_message"]);

export const SCOPES = ["channels:manage", "channels:read", "channels:join", "channels:history", "groups:read", "groups:history", "chat:write", "chat:write.customize", "reactions:write", "users:read"];

// The app, ready to be made: opening this link fills in Slack's form.
export const MANIFEST = {
  display_information: { name: "collab", description: "Coding agents that work on a repo together, and a channel for the product owner." },
  features: { bot_user: { display_name: "collab", always_online: true } },
  oauth_config: { scopes: { bot: SCOPES } },
  settings: { event_subscriptions: { bot_events: ["message.channels", "message.groups"] }, socket_mode_enabled: true, org_deploy_enabled: false, token_rotation_enabled: false },
};
export const createLink = () => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(MANIFEST))}`;

// Slack puts addresses it finds in a text into <...> and names its emoji: to compare, without those.
const bare = (s) => String(s ?? "").replace(/:[a-z0-9_+'-]+:|[<>\s\u200d\ufe0f]|\p{Extended_Pictographic}/gu, "");

const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Markdown as agents write it -> Slack's own. Escaping also takes the life out of <!channel> and
// <@somebody>, so nothing an agent writes rings anyone.
export function mrkdwn(text) {
  return text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/).map((part, i) => {
    if (i % 2) return escape(part.replace(/^```[^\s`]+\n/, "```\n"));
    return escape(part)
      .replace(/^&gt; ?/gm, "> ")
      .replace(/!?\[([^\]\n]+)\]\((https?:\/\/[^\s)|]+)\)/g, "<$2|$1>")
      .replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_, t) => `*${t.replaceAll("**", "")}*`)
      .replace(/\*\*([^\n]+?)\*\*/g, "*$1*")
      .replace(/~~([^\n]+?)~~/g, "~$1~")
      .replace(/^(\s*)[-*] /gm, "$1• ");
  }).join("");
}

// The same, with "@Zoe" as a mention where Zoe is one of the people. It is marked before the text is
// converted, which takes the life out of anything that looks like a mention.
function tagged(text, people) {
  const ids = [];
  const marked = tag(text.replace(/[\ue000\ue001]/g, ""), people, (u) => `\ue000${ids.push(u.id) - 1}\ue001`);
  return mrkdwn(marked).replace(/\ue000(\d+)\ue001/g, (_, i) => `<@${ids[i]}>`);
}

export class Slack {
  threaded = true;
  #who = null;
  #names = new Map();
  #sock = null;
  #posted = []; // the last posts' ids

  constructor({ bot, app }, { env = process.env, log = () => {} } = {}) {
    Object.assign(this, { bot, app, env, log });
  }

  async #call(method, form = {}, { token = this.bot, ok = [], once = false, tries, timeoutMs, signal } = {}) {
    const r = await request(`Slack: ${method}`, `${api("https://slack.com/api", "/slack", this.env)}/${method}`, { method: "POST", form, once, tries, timeoutMs, signal, headers: { Authorization: `Bearer ${token}` } });
    if (r.data?.ok || ok.includes(r.data?.error)) return r.data;
    const code = r.data?.error ?? `HTTP ${r.status}`;
    const say = code === "missing_scope" ? `the app lacks a permission (${r.data.needed}). Install it again from its settings page, with the scopes ${SCOPES.join(", ")}` : FATAL.has(code) ? `a token isn't valid (any more): ${code}. Run collab bot login slack` : code;
    throw new ChatError(`Slack: ${method}: ${say}`, { status: r.status, code, fatal: FATAL.has(code), maybe: once && MAYBE.has(code), refused: REFUSED.has(code) });
  }

  async #me() {
    return (this.#who ??= await this.#call("auth.test"));
  }

  // Whose the bot's token is: { user, team, app }. app: its app's id, or null when Slack doesn't say.
  async checkBot() {
    const me = await this.#me();
    const app = me.bot_id ? (await this.#call("bots.info", { bot: me.bot_id }).catch(() => null))?.bot?.app_id ?? null : null;
    return { user: me.user, team: me.team, app };
  }

  // That the app's token opens the socket, and that it is of the bot's app. Slack takes the tokens of
  // two apps: such a bot posts, and never hears a word. The token names its app.
  async checkSocket(its) {
    await this.#call("apps.connections.open", {}, { token: this.app });
    const app = /^xapp-\d+-(A[A-Z0-9]+)-/.exec(this.app)?.[1];
    if (its && app && its !== app) throw new ChatError(`The two tokens are from two different apps: the bot's from ${its}, this one from ${app}. Take this one from the bot's app too: https://api.slack.com/apps/${its}/general`);
  }

  async verify() {
    const { user, team, app } = await this.checkBot();
    await this.checkSocket(app);
    return { account: `${user} in ${team}`, note: "", people: [] };
  }

  async servers() {
    const me = await this.#me();
    return [{ id: me.team_id, name: me.team }];
  }

  async addLink() {
    return createLink();
  }

  async channels() {
    const out = [];
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const r = await this.#call("conversations.list", { types: "public_channel,private_channel", exclude_archived: "true", limit: "1000", ...(cursor ? { cursor } : {}) });
      out.push(...r.channels.map((c) => ({ id: c.id, name: c.name, hidden: Boolean(c.is_private), people: c.num_members ?? null })));
      cursor = r.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    return out;
  }

  // The channel with that id, with the bot in it, or null when it is gone.
  async #open(id) {
    const c = (await this.#call("conversations.info", { channel: id }, { ok: ["channel_not_found"] })).channel;
    if (!c || c.is_archived) return null;
    if (!c.is_member) await this.#call("conversations.join", { channel: id });
    return c;
  }

  async openChannels(server, names, { topics = {}, ids = {} } = {}) {
    const out = {};
    for (const which of ["bots", "po"]) {
      const known = ids[which] ? await this.#open(ids[which]) : null;
      if (known) {
        out[which] = { id: known.id, name: known.name, made: false };
        continue;
      }
      const r = await this.#call("conversations.create", { name: names[which] }, { ok: ["name_taken"] });
      let c = r.channel;
      if (!r.ok) {
        c = await this.#find(names[which]);
        if (!c) throw new ChatError(`Slack: #${names[which]} exists, but the bot can't see it: it is private or archived. Invite the bot to it (/invite), or pick another name with --${which}-channel.`);
        if (!c.is_member) await this.#call("conversations.join", { channel: c.id });
      } else if (topics[which]) {
        await this.#call("conversations.setTopic", { channel: c.id, topic: topics[which] }).catch((e) => this.log(e.message));
      }
      out[which] = { id: c.id, name: c.name, made: Boolean(r.ok) };
    }
    return out;
  }

  // Brings a person into a public channel: Slack shows a channel in the sidebar only to its members.
  // Who is in a private one is for its owner to say. Returns Slack's reason when it won't do that for
  // this person, and throws what may work later: one short try, because the caller comes back.
  async invite(channel, user) {
    const quick = { tries: 1, timeoutMs: 5000 };
    try {
      const { is_private: hidden } = (await this.#call("conversations.info", { channel }, quick)).channel;
      if (!hidden) await this.#call("conversations.invite", { channel, users: user }, { ok: ["already_in_channel"], ...quick });
      return null;
    } catch (e) {
      if (e.status !== 200 || e.fatal || MAYBE.has(e.code)) throw e;
      return e.code;
    }
  }

  async #find(name) {
    let cursor = "";
    for (let i = 0; i < 200; i++) {
      const r = await this.#call("conversations.list", { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) });
      const c = r.channels.find((x) => x.name === name);
      cursor = r.response_metadata?.next_cursor;
      if (c || !cursor) return c ?? null;
    }
    return null;
  }

  channelLink(server, id) {
    return `https://app.slack.com/client/${server.id}/${id}`;
  }

  // --- posting

  // The post, when the answer to it got lost but it is there.
  async #there(channel, thread, text, at) {
    const since = this.cursor((at ?? Date.now()) - 120_000);
    const r = thread ? await this.#call("conversations.replies", { channel, ts: thread, oldest: since, limit: "200" }) : await this.#call("conversations.history", { channel, oldest: since, limit: "200" });
    return r.messages.find((m) => m.bot_id && !this.#posted.includes(m.ts) && bare(m.text) === bare(text));
  }

  async post(channel, { text, as = null, ping = null, people = [], thread = null, sent = [], onPart = () => {}, since = null }) {
    let first = sent[0] ?? null;
    const lead = ping && !addressees(text, people).has(ping.id) ? `<@${ping.id}> ` : "";
    for (const [i, part] of split(text, MAX).entries()) {
      if (i < sent.length) continue;
      const form = {
        channel, text: `${i ? "" : lead}${tagged(part, people)}`, unfurl_links: "false", unfurl_media: "false",
        ...(as ? { username: as, icon_emoji: ":robot_face:" } : {}), ...(thread ? { thread_ts: thread } : {}),
      };
      const r = await postOnce(() => this.#call("chat.postMessage", form, { once: true }), () => this.#there(channel, thread, form.text, since), { look: since !== null && i === sent.length });
      this.#posted = [...this.#posted, r.ts].slice(-100);
      first ??= r.ts;
      onPart(r.ts);
    }
    return { id: first, thread: thread ?? first };
  }

  async edit(channel, id, text) {
    // A workspace may forbid edits, or late ones.
    return (await this.#call("chat.update", { channel, ts: id, text: mrkdwn(split(text, MAX, { parts: 1 })[0]) }, { ok: ["message_not_found", "cant_update_message", "edit_window_closed"] })).ok;
  }

  async react(channel, id, what) {
    await this.#call("reactions.add", { channel, timestamp: id, name: EMOJI[what] }, { ok: ["already_reacted"] });
  }

  // --- reading

  cursor(at = Date.now()) {
    return (at / 1000).toFixed(6);
  }

  // What is written in a thread isn't in a channel's history: the threads to look into are named.
  async history(channel, after, { threads = [] } = {}) {
    const out = [];
    let cursor = "";
    for (let i = 0; i < 5; i++) {
      const r = await this.#call("conversations.history", { channel, oldest: after, limit: "200", ...(cursor ? { cursor } : {}) });
      out.push(...r.messages);
      cursor = r.response_metadata?.next_cursor;
      if (!cursor) break;
    }
    for (const ts of threads) {
      const r = await this.#call("conversations.replies", { channel, ts, oldest: after, limit: "200" }, { ok: ["thread_not_found"] });
      out.push(...(r.messages ?? []).filter((m) => m.ts !== ts && Number(m.ts) > Number(after)));
    }
    const list = await Promise.all(out.map((m) => this.#message({ ...m, channel })));
    return list.filter(Boolean).sort((a, b) => Number(a.id) - Number(b.id));
  }

  async members(channel, max) {
    const r = await this.#call("conversations.members", { channel, limit: "200" });
    const me = (await this.#me()).user_id;
    const out = [];
    for (const id of r.members.filter((x) => x !== me).slice(0, max)) out.push({ id, name: await this.#name(id) });
    return out;
  }

  async #name(id) {
    if (!this.#names.has(id)) {
      const u = await this.#call("users.info", { user: id }).then((r) => r.user, () => null);
      this.#names.set(id, u?.profile?.display_name || u?.real_name || u?.name || id);
    }
    return this.#names.get(id);
  }

  async #message(m) {
    if (!WRITTEN.has(m.subtype) || !m.ts) return null;
    const bot = Boolean(m.bot_id) || !m.user;
    let text = String(m.text ?? "");
    const mentions = [];
    if (!bot) {
      const me = (await this.#me()).user_id;
      for (const id of new Set([...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((x) => x[1]))) {
        if (id !== me) mentions.push({ id, name: await this.#name(id) });
        const name = id === me ? "" : `@${await this.#name(id)}`;
        text = text.replace(new RegExp(`<@${id}(?:\\|[^>]*)?>`, "g"), () => name);
      }
      text = text.replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1").replace(/<!([a-z]+)(?:\|[^>]*)?>/g, "@$1").replace(/<((?:https?|mailto):[^|>]+)\|([^>]*)>/g, (_, u, t) => (u === t || u === `mailto:${t}` || u.endsWith(`//${t}`) ? u.replace(/^mailto:/, "") : `${t} (${u})`)).replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
        .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim();
    }
    const thread = m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null;
    return { id: m.ts, channel: m.channel, user: { id: m.user ?? m.bot_id, name: bot ? "" : await this.#name(m.user) }, bot, text, mentions, replyTo: thread, thread, files: (m.files ?? []).map((f) => f.name ?? "a file"), at: new Date(Number(m.ts) * 1000).toISOString() };
  }

  // Drops the socket, so that a new one is opened: the room missed a message that history had.
  renew() {
    this.#sock?.close(4000);
  }

  // Socket Mode: ask for an address, connect, answer every envelope with its id at once.
  async start({ onMessage, onUp = () => {}, signal }) {
    await this.#me();
    // One at a time and in order, though each may have to look up a name.
    let last = Promise.resolve();
    await keepConnected(async () => {
      const { url } = await this.#call("apps.connections.open", {}, { token: this.app, signal });
      let sock = null;
      const early = [];
      const handle = (text) => {
        const p = JSON.parse(text);
        if (p.envelope_id) sock.send(JSON.stringify({ envelope_id: p.envelope_id }));
        if (p.type === "hello") onUp();
        else if (p.type === "disconnect") {
          if (p.reason === "link_disabled") this.off = true;
          sock.close();
        } else if (p.type === "events_api" && p.payload?.event?.type === "message") {
          const ev = p.payload.event;
          last = last.then(() => this.#message(ev)).then((m) => m && onMessage(m)).catch((e) => this.log(e.message));
        }
      };
      try {
        sock = this.#sock = await openSocket("Slack", url, { signal, onText: (t) => (sock ? handle(t) : early.push(t)) });
        for (const t of early.splice(0)) handle(t);
        const { error } = await sock.closed;
        if (error) throw error;
      } finally {
        sock?.close();
      }
      if (this.off) throw new ChatError("Slack: Socket Mode is turned off for the app. Turn it on in the app's settings (Socket Mode), and run collab join --slack again.", { fatal: true });
    }, { signal, log: this.log });
  }
}
