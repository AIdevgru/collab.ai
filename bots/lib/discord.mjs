// Discord: a bot token is all it takes. The bot turns on the one setting it needs (reading message
// content) itself, makes the two channels, and posts through a webhook in each, so that every agent
// writes under its own name. https://docs.discord.com/developers

import { ChatError, api, keepConnected, openSocket, postOnce, request } from "./net.mjs";
import { addressees, split, tag } from "./rules.mjs";

const CONTENT = 1 << 18; // app flags: may read message content, in a verified app ...
const CONTENT_LIMITED = 1 << 19; // ... and in one that isn't, which the app may set itself
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // guilds, guild messages, message content
const P = { react: 1n << 6n, manageChannels: 1n << 4n, view: 1n << 10n, send: 1n << 11n, history: 1n << 16n, webhooks: 1n << 29n };
const PERMISSIONS = Object.values(P).reduce((a, b) => a | b, 0n);
const SEE = P.view | P.send | P.history;
const MAX = 2000;
const EPOCH = 1420070400000n;
const FATAL = { 4004: "Discord refused the bot token: make a new one and run collab bot login discord", 4010: "invalid shard", 4011: "the bot is in too many servers for one connection", 4012: "this version of Discord's gateway is gone: update collab", 4013: "invalid intents", 4014: "Discord doesn't let the bot read messages: turn on Message Content Intent on the app's Bot page" };
const EMOJI = { sent: "📨", seen: "👀" };

// Discord takes no webhook post under a name with one of these words in it.
export const persona = (name) => (/^(?:here|everyone)$/i.test(name) ? `${name}-agent` : name.replace(/discord|clyde/gi, (w) => `${w.slice(0, 3)}-${w.slice(3)}`));

const reason = (r) => (r.data?.message ? `${r.data.message}${r.data.code ? ` (${r.data.code})` : ""}` : `HTTP ${r.status}`);

export class Discord {
  threaded = false;
  #app = null;
  #hooks = new Map(); // channel -> { id, token }, or null where the bot may not have one
  #posted = []; // the last posts' ids

  constructor({ token }, { env = process.env, log = () => {} } = {}) {
    this.token = token;
    this.env = env;
    this.log = log;
  }

  async #call(what, method, path, { json, ok404 = false, auth = true, once = false, signal } = {}) {
    const r = await request(`Discord: ${what}`, api("https://discord.com/api/v10", "/discord", this.env) + path, { method, json, once, signal, headers: auth ? { Authorization: `Bot ${this.token}` } : {} });
    if (r.status < 300) return r.data;
    if (ok404 && r.status === 404) return null;
    throw new ChatError(`Discord: ${what}: ${r.status === 401 ? "the bot token isn't valid (any more)" : reason(r)}`, { status: r.status, code: r.data?.code ?? null, fatal: r.status === 401 });
  }

  async #me() {
    return (this.#app ??= await this.#call("who the bot is", "GET", "/applications/@me"));
  }

  // look: change nothing.
  async verify({ look = false } = {}) {
    const app = await this.#me();
    let note = "";
    if (!look && !(app.flags & (CONTENT | CONTENT_LIMITED))) {
      try {
        await this.#call("let the bot read messages", "PATCH", "/applications/@me", { json: { flags: (app.flags ?? 0) | CONTENT_LIMITED } });
      } catch (e) {
        note = `Turn on Message Content Intent for the bot: https://discord.com/developers/applications/${app.id}/bot (${e.message})`;
      }
    }
    const people = app.team ? (app.team.members ?? []).filter((m) => m.membership_state === 2).map((m) => m.user) : [app.owner];
    return { account: app.bot?.username ?? app.name, note, people: people.filter((u) => u?.id).map((u) => ({ id: u.id, name: u.global_name ?? u.username ?? u.id })) };
  }

  async servers() {
    return (await this.#call("the bot's servers", "GET", "/users/@me/guilds")).map((g) => ({ id: g.id, name: g.name }));
  }

  async addLink() {
    return `https://discord.com/oauth2/authorize?client_id=${(await this.#me()).id}&scope=bot&permissions=${PERMISSIONS}`;
  }

  async #textChannels(server) {
    return (await this.#call("the server's channels", "GET", `/guilds/${server.id}/channels`)).filter((c) => c.type === 0);
  }

  async channels(server) {
    const shut = (c) => (c.permission_overwrites ?? []).some((o) => o.id === server.id && BigInt(o.deny ?? 0) & P.view);
    return (await this.#textChannels(server)).map((c) => ({ id: c.id, name: c.name, hidden: shut(c), people: null }));
  }

  async openChannels(server, names, { topics = {}, people = [], ids = {} } = {}) {
    const app = await this.#me();
    const have = await this.#textChannels(server);
    const out = {};
    for (const which of ["bots", "po"]) {
      const known = ids[which] && !have.some((c) => c.id === ids[which]) ? { id: ids[which], name: names[which] } : null;
      const found = known && (await this.#isThere(known)) ? known : have.find((c) => c.id === ids[which]) ?? have.find((c) => c.name === names[which]);
      if (found) {
        try {
          await this.#call("look into the channel", "GET", `/channels/${found.id}/messages?limit=1`);
        } catch (e) {
          if (e.status !== 403) throw e;
          throw new ChatError(`Discord: the bot may not read #${found.name}. In that channel's settings, under Permissions, add the bot ${app.bot?.username ?? app.name} and allow View Channel, Send Messages and Read Message History. Then run this again.`, { status: 403 });
        }
        out[which] = { id: found.id, name: found.name, made: false };
        continue;
      }
      // Private: nobody sees it but the server's administrators, the bot and the people who own it.
      const see = [app.bot?.id ?? app.id, ...people.map((u) => u.id)];
      const json = {
        name: names[which], type: 0, topic: topics[which],
        permission_overwrites: [{ id: server.id, type: 0, deny: String(P.view) }, ...[...new Set(see)].map((id) => ({ id, type: 1, allow: String(SEE) }))],
      };
      try {
        const c = await this.#call(`make #${names[which]}`, "POST", `/guilds/${server.id}/channels`, { json, once: true });
        out[which] = { id: c.id, name: c.name, made: true };
      } catch (e) {
        if (e.status !== 403) throw e;
        throw new ChatError(`Discord: the bot may not make a private channel in ${server.name}. Add it again with this link, which asks for what it needs: ${await this.addLink()}   Or make #${names.bots} and #${names.po} yourself, let the bot in, and run this again.`, { status: 403 });
      }
    }
    return out;
  }

  // A channel that the list leaves out: is it only hidden from this bot, or gone?
  async #isThere({ id }) {
    try {
      return Boolean(await this.#call("look for the channel", "GET", `/channels/${id}`, { ok404: true }));
    } catch (e) {
      if (e.status === 403) return true;
      throw e;
    }
  }

  channelLink(server, id) {
    return `https://discord.com/channels/${server.id}/${id}`;
  }

  // --- posting

  async #hook(channel) {
    if (this.#hooks.has(channel)) return this.#hooks.get(channel);
    let hook = null;
    try {
      const app = await this.#me();
      const all = await this.#call("the channel's webhooks", "GET", `/channels/${channel}/webhooks`);
      const mine = all.find((w) => w.application_id === app.id && w.token) ?? (await this.#call("make a webhook", "POST", `/channels/${channel}/webhooks`, { json: { name: "collab" } }));
      hook = { id: mine.id, token: mine.token };
    } catch (e) {
      if (e.status !== 403 && e.status !== 400) throw e; // 400: the channel has all it can have
      this.log("Discord: the bot can't have a webhook here, so the agents' names stand in front of their messages instead");
    }
    this.#hooks.set(channel, hook);
    return hook;
  }

  // One post, once: when the answer got lost, the channel says whether it is there.
  async #send(channel, path, { json, auth = true, since = null }) {
    const m = await postOnce(
      () => this.#call("post", "POST", path, { auth, json, once: true }),
      async () => (await this.#call("read the channel", "GET", `/channels/${channel}/messages?limit=100&after=${this.cursor((since ?? Date.now()) - 120_000)}`)).find((x) => (x.webhook_id || x.author?.bot) && !this.#posted.includes(x.id) && x.content?.trim() === json.content.trim()),
      { look: since !== null },
    );
    this.#posted = [...this.#posted, m.id].slice(-100);
    return m;
  }

  async post(channel, { text: plain, as = null, ping = null, people = [], sent = [], onPart = () => {}, since: at = null }) {
    let hook = as ? await this.#hook(channel) : null;
    const named = addressees(plain, people);
    const text = tag(plain, people, (u) => `<@${u.id}>`);
    const lead = ping && !named.has(ping.id) ? `<@${ping.id}> ` : "";
    const users = [...new Set([...(ping ? [ping.id] : []), ...named])].slice(0, 100);
    const allowed_mentions = { parse: [], ...(users.length ? { users } : {}) };
    let first = sent[0] ?? null;
    for (const [i, part] of split(text, MAX - 120).entries()) {
      if (i < sent.length) continue;
      const since = i === sent.length ? at : null;
      const content = `${i ? "" : lead}${as && !hook && !i ? `**${as}**: ` : ""}${part}`;
      let m;
      if (hook) {
        try {
          m = await this.#send(channel, `/webhooks/${hook.id}/${hook.token}?wait=true`, { since, auth: false, json: { content, username: persona(as), allowed_mentions } });
        } catch (e) {
          if (e.status !== 404) throw e;
          this.#hooks.delete(channel); // somebody deleted the webhook: a new one, once
          hook = await this.#hook(channel);
          if (hook) m = await this.#send(channel, `/webhooks/${hook.id}/${hook.token}?wait=true`, { since, auth: false, json: { content, username: persona(as), allowed_mentions } });
        }
      }
      m ??= await this.#send(channel, `/channels/${channel}/messages`, { since, json: { content, allowed_mentions } });
      first ??= m.id;
      onPart(m.id);
    }
    return { id: first, thread: null };
  }

  async edit(channel, id, text) {
    try {
      return Boolean(await this.#call("edit", "PATCH", `/channels/${channel}/messages/${id}`, { ok404: true, json: { content: split(text, MAX, { parts: 1 })[0], allowed_mentions: { parse: [] } } }));
    } catch (e) {
      if (e.status === 400 || e.status === 403 || e.code === 30046) return false; // 30046: an old post was edited too often
      throw e;
    }
  }

  async react(channel, id, what) {
    await this.#call("react", "PUT", `/channels/${channel}/messages/${id}/reactions/${encodeURIComponent(EMOJI[what])}/@me`);
  }

  // --- reading

  cursor(at = Date.now()) {
    return String((BigInt(at) - EPOCH) << 22n);
  }

  async history(channel, after) {
    const out = [];
    let from = after;
    for (let i = 0; i < 5; i++) {
      const page = await this.#call("read the channel", "GET", `/channels/${channel}/messages?limit=100&after=${from}`);
      page.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      out.push(...page);
      if (page.length < 100) break;
      from = page.at(-1).id;
    }
    return out.map((m) => this.#message(m)).filter(Boolean);
  }

  #message(m) {
    if (!m?.author || ![0, 19].includes(m.type)) return null; // a message, or a reply
    const me = this.#app?.bot?.id ?? this.#app?.id;
    const names = new Map((m.mentions ?? []).map((u) => [u.id, u.global_name ?? u.username]));
    const text = String(m.content ?? "").replace(/<@!?(\d+)>/g, (all, id) => (id === me ? "" : names.has(id) ? `@${names.get(id)}` : all)).trim();
    return {
      id: m.id, channel: m.channel_id, user: { id: m.author.id, name: m.author.global_name ?? m.author.username }, bot: Boolean(m.author.bot || m.webhook_id),
      text, mentions: [...names].filter(([id]) => id !== me).map(([id, name]) => ({ id, name })), replyTo: m.message_reference?.message_id ?? null, thread: null, files: (m.attachments ?? []).map((a) => a.filename), at: m.timestamp,
    };
  }

  // The gateway: hello, identify (or resume), heartbeats, events.
  async start({ onMessage, onUp = () => {}, signal }) {
    await this.#me();
    const kept = { session: null, seq: null, url: null };
    await keepConnected(async () => {
      let url = kept.url;
      if (!url) {
        const g = await this.#call("where to connect", "GET", "/gateway/bot", { signal });
        if (g.session_start_limit?.remaining === 0) throw new ChatError("Discord: the bot has started too often today; it waits", { retryMs: g.session_start_limit.reset_after });
        url = g.url;
      }
      let sock = null;
      let beat = null;
      let answered = true;
      const early = [];
      const send = (op, d) => sock.send(JSON.stringify({ op, d }));
      const beatNow = () => {
        if (!answered) return void sock.close(4000); // nobody there any more: resume on a new one
        answered = false;
        send(1, kept.seq);
      };
      const handle = (text) => {
        const p = JSON.parse(text);
        if (p.s !== null && p.s !== undefined) kept.seq = p.s;
        if (p.op === 10) {
          const every = p.d.heartbeat_interval;
          const loop = () => { beatNow(); beat = setTimeout(loop, every); };
          beat = setTimeout(loop, every * Math.random());
          if (kept.session) send(6, { token: this.token, session_id: kept.session, seq: kept.seq });
          else send(2, { token: this.token, intents: INTENTS, properties: { os: process.platform, browser: "collab", device: "collab" } });
        } else if (p.op === 11) answered = true;
        else if (p.op === 1) send(1, kept.seq);
        else if (p.op === 7) sock.close(4000);
        else if (p.op === 9) {
          if (!p.d) Object.assign(kept, { session: null, seq: null, url: null });
          sock.close(4000);
        } else if (p.op === 0 && p.t === "READY") {
          Object.assign(kept, { session: p.d.session_id, url: p.d.resume_gateway_url });
          onUp();
        } else if (p.op === 0 && p.t === "RESUMED") onUp();
        else if (p.op === 0 && p.t === "MESSAGE_CREATE") {
          const m = this.#message(p.d);
          if (m) onMessage(m);
        }
      };
      try {
        sock = await openSocket("Discord", `${url}/?v=10&encoding=json`, { signal, onText: (t) => (sock ? handle(t) : early.push(t)) });
        for (const t of early.splice(0)) handle(t);
        const { code, error } = await sock.closed;
        if (error) throw error;
        if (FATAL[code]) throw new ChatError(`Discord: ${FATAL[code]}`, { code, fatal: true });
      } catch (e) {
        if (!e.fatal && kept.url) kept.url = kept.session = null; // that address may be gone too
        throw e;
      } finally {
        sock?.close();
        clearTimeout(beat);
      }
    }, { signal, log: this.log });
  }
}
