// Microsoft Teams, in socket mode: no public address, no tunnel and no Azure subscription. The app is
// made once with Microsoft's Teams CLI (login.mjs). Its messages come over a SignalR socket in each of
// three regions; what the bot writes goes over HTTPS.
// https://learn.microsoft.com/microsoftteams/platform/agents-in-teams/connect-agent-without-sdk

import { dropPlace, places as savedPlaces, savePlace } from "./files.mjs";
import { ChatError, api, keepConnected, openSocket, postOnce, request, sleep } from "./net.mjs";
import { addressees, split, tag } from "./rules.mjs";

const REGIONS = ["amer", "emea", "apac"];
const MAX = 12_000; // a post may be about 28 KB
const NAME_MAX = 50; // a channel's name
const SERVICE = "https://smba.trafficmanager.net/teams/";
// Where the bot's token may go: the addresses Microsoft documents, by name, because anyone can have a
// name under trafficmanager.net. The address comes with each message, over the authenticated socket;
// this list is there in case that ever breaks.
const TRUSTED = new Set(["smba.trafficmanager.net", "smba.infra.gcc.teams.microsoft.com", "smba.infra.gov.teams.microsoft.us", "smba.infra.dod.teams.microsoft.us"]);
const END = "\x1e"; // ends each record of SignalR's JSON protocol
const READY_MS = 30_000;
const PING_MS = 15_000;
const QUIET_MS = 45_000; // the service pings every 15 s: this long without a word, it is gone
const PAGES = 4; // of 50 threads each, when messages written while the bot was off are looked for
// Permissions in the teams the app is added to: read the channels' messages (without them the bot
// hears only what mentions it), and find and make its two channels.
export const RSC = ["ChannelMessage.Read.Group", "ChannelSettings.Read.Group", "Channel.Create.Group"];

// Frames come in camelCase or PascalCase.
const field = (o, name) => o?.[name] ?? o?.[name[0].toUpperCase() + name.slice(1)];

// Longer texts than a person writes take long to read: what follows is cut.
const READ_MAX = 40_000;
// The letters and digits alone: what is left of a text whichever way Teams keeps it.
const bare = (s) => plain(s).replace(/[^\p{L}\p{N}]/gu, "").slice(0, 80);
// Fenced code and tables need Teams' extended Markdown, which may not know a mention.
const formatOf = (text, ping) => (!ping && /^\s*```|^\s*\|.*\|\s*$/m.test(text) ? "extendedmarkdown" : "markdown");

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));

// Markdown as Teams shows it: outside code, a lone line break needs a blank line, and a "<" would
// begin an HTML tag.
export function teamsText(text) {
  return text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/).map((part, i) => (i % 2 ? part : part.replaceAll("<", "&lt;").replace(/([^\n])\n(?!\n|\s*(?:[-*>|]|\d+\.)\s?|$)/g, "$1\n\n"))).join("");
}

// What a person wrote, as text. Only Teams' own tags go: "Map<String, Foo>" is what somebody wrote.
// at: what a mention reads as, by the name in it and its number.
const TAG = /<\/?(?:p|div|span|b|i|u|s|em|strong|strike|del|a|ul|ol|li|code|codeblock|pre|blockquote|h[1-6]|img|table|thead|tbody|tr|td|th|hr|sub|sup|font|attachment|emoji|customemoji)(?:\s[^>]*)?\/?>/gi;
export const plain = (s, at = (name) => `@${name}`) => String(s ?? "").slice(0, READ_MAX).replace(/<at(?:\s+id="?(\d+)"?)?[^>]*>([\s\S]*?)<\/at>/gi, (_, id, name) => at(name.trim().replace(/^@/, ""), id)).replace(/<(?:custom)?emoji\b[^>]*\balt="([^"]*)"[^>]*>/gi, "$1").replace(/<br\s*\/?>|<\/(?:p|div|li|tr)>/gi, "\n").replace(TAG, "").replaceAll("&nbsp;", " ").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&").replace(/[ \t]+\n/g, "\n").trim();

export class Teams {
  threaded = true;
  // Microsoft wants its message lists read once in a while, not every minute: when the bot connects.
  historyOnConnect = true;
  // Until when a refusal may only mean that the app was made a moment ago (login).
  patientUntil = 0;
  #tokens = new Map();
  #posted = []; // the last posts' ids

  constructor({ id, secret, tenant, installLink }, { env = process.env, log = () => {}, onPlace = () => {} } = {}) {
    Object.assign(this, { id, secret, tenant, installLink, env, log, onPlace });
  }

  async #token(scope) {
    const have = this.#tokens.get(scope);
    if (have && have.until > Date.now()) return have.token;
    const r = await request("Teams: sign in as the app", `${api("https://login.microsoftonline.com", "/login", this.env)}/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`, {
      method: "POST", form: { grant_type: "client_credentials", client_id: this.id, client_secret: this.secret, scope },
    });
    if (r.status !== 200 || !r.data?.access_token) throw new ChatError(`Teams: sign in as the app: ${String(r.data?.error_description ?? r.data?.error ?? `HTTP ${r.status}`).split(/\r?\n/)[0]}`, { status: r.status, code: r.data?.error, fatal: r.status === 400 || r.status === 401 });
    this.#tokens.set(scope, { token: r.data.access_token, until: Date.now() + Math.max(30, (r.data.expires_in ?? 3600) - 300) * 1000 });
    return r.data.access_token;
  }

  #bot() {
    return this.#token("https://api.botframework.com/.default");
  }

  async #graph(what, method, path, json, { once = false } = {}) {
    const token = await this.#token("https://graph.microsoft.com/.default");
    const r = await request(`Teams: ${what}`, `${api("https://graph.microsoft.com", "/graph", this.env)}/v1.0${path}`, { method, json, once, headers: { Authorization: `Bearer ${token}` } });
    if (r.status < 300) return r.data;
    throw new ChatError(`Teams: ${what}: ${r.data?.error?.message || `HTTP ${r.status}`}`, { status: r.status, code: r.data?.error?.code });
  }

  #service(place) {
    if (this.env.COLLAB_BOT_API) return `${api("", "/service", this.env)}/`;
    try {
      const u = new URL(place?.serviceUrl ?? SERVICE);
      if (u.protocol === "https:" && TRUSTED.has(u.hostname)) return u.href.replace(/\/?$/, "/");
    } catch {
      // not an address
    }
    return SERVICE;
  }

  // 412: the service asks to try again, as with 429.
  async #connector(what, method, path, json, place) {
    const r = await request(`Teams: ${what}`, `${this.#service(place)}v3/${path}`, { method, json, once: method === "POST", again: [412], headers: { Authorization: `Bearer ${await this.#bot()}` } });
    if (r.status < 300) return r.data;
    throw new ChatError(`Teams: ${what}: ${r.data?.error?.message || `HTTP ${r.status}`}`, { status: r.status, code: r.data?.error?.code });
  }

  async verify() {
    await this.#bot();
    return { account: "the collab app", note: "", people: [] };
  }

  async servers() {
    return savedPlaces("teams");
  }

  async addLink() {
    return this.installLink ?? null;
  }

  async channels(place) {
    try {
      if (!place.group) throw new ChatError("Teams did not say which group the team is", { status: 403 });
      return (await this.#graph("the team's channels", "GET", `/teams/${encodeURIComponent(place.group)}/channels`)).value.map((c) => ({ id: c.id, name: c.displayName, hidden: (c.membershipType ?? "standard") !== "standard", people: null }));
    } catch (e) {
      if (e.status !== 403) throw e;
      return ((await this.#connector("the team's channels", "GET", `teams/${encodeURIComponent(place.id)}/conversations`, undefined, place)).conversations ?? []).map((c) => ({ id: c.id, name: c.name ?? "General", hidden: false, people: null }));
    }
  }

  async openChannels(place, names, { topics = {}, ids = {} } = {}) {
    const team = `/teams/${encodeURIComponent(place.group ?? "")}/channels`;
    const out = {};
    const have = await this.channels(place);
    for (const which of ["bots", "po"]) {
      const name = names[which].slice(0, NAME_MAX);
      const found = have.find((c) => c.id === ids[which]) ?? have.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (found) {
        out[which] = { id: found.id, name: found.name, made: false };
        continue;
      }
      try {
        const c = await this.#graph(`make the channel ${name}`, "POST", team, { displayName: name, description: topics[which], membershipType: "standard" }, { once: true });
        out[which] = { id: c.id, name, made: true };
      } catch (e) {
        if (e.status !== 403) throw e;
        throw new ChatError(`Teams: the app may not make channels in ${place.name ?? "this team"}. Make the channels ${names.bots.slice(0, NAME_MAX)} and ${names.po.slice(0, NAME_MAX)} there yourself and run this again, or remove the app from the team and add it again, which asks for its permissions: ${this.installLink ?? "collab bot login teams shows the link"}`, { status: 403 });
      }
    }
    // Which address the bot writes to depends on the team, and a post names only the channel.
    savePlace("teams", { id: place.id, channels: [...new Set([...(place.channels ?? []), out.bots.id, out.po.id])] });
    return out;
  }

  channelLink(place, id, name = "channel") {
    return place.group ? `https://teams.microsoft.com/l/channel/${encodeURIComponent(id)}/${encodeURIComponent(name)}?groupId=${place.group}&tenantId=${place.tenant ?? this.tenant}` : null;
  }

  // --- posting

  #placeOf(channel) {
    const all = savedPlaces("teams");
    return all.find((p) => p.channels?.includes(channel)) ?? (all.length === 1 ? all[0] : null);
  }

  async post(channel, { text, as = null, ping = null, people = [], thread = null, sent = [], onPart = () => {}, since = null }) {
    const place = this.#placeOf(channel);
    const at = (u) => `<at>${u.name.replace(/[<>&]/g, "")}</at>`;
    const leads = ping && !addressees(text, people).has(ping.id);
    let first = sent[0] ?? null;
    let root = thread ?? first;
    for (const [i, part] of split(text, MAX).entries()) {
      if (i < sent.length) continue;
      // Marked first, because the conversion takes the life out of every tag.
      const rung = leads && !i ? [ping] : [];
      const marked = tag(part.replace(/[\ue000\ue001]/g, ""), people, (u) => `\ue000${rung.push(u) - 1}\ue001`);
      const body = teamsText(marked).replace(/\ue000(\d+)\ue001/g, (_, n) => at(rung[n]));
      const entities = [...new Map(rung.map((u) => [at(u), { type: "mention", text: at(u), mentioned: { id: u.id, name: u.name } }])).values()];
      const activity = {
        type: "message", textFormat: formatOf(part, rung.length), text: `${as && !i ? `**${as}**\n\n` : ""}${leads && !i ? `${at(ping)} ` : ""}${body}`,
        ...(entities.length ? { entities } : {}),
      };
      const send = async () => {
        if (root) return (await this.#connector("post", "POST", `conversations/${encodeURIComponent(`${channel};messageid=${root}`)}/activities`, activity, place)).id;
        const r = await this.#connector("post", "POST", "conversations", { isGroup: true, tenantId: this.tenant, bot: { id: `28:${this.id}` }, channelData: { channel: { id: channel }, tenant: { id: this.tenant } }, activity }, place);
        return r.activityId ?? /messageid=(\d+)/.exec(r.id ?? "")?.[1];
      };
      // When the answer got lost, the channel says whether the post is there.
      const id = await postOnce(send, async () => (await this.history(channel, this.cursor((since ?? Date.now()) - 120_000), { pages: 1 })).find((m) => m.mine && !this.#posted.includes(m.id) && bare(m.raw) === bare(activity.text))?.id, { look: since !== null && i === sent.length });
      this.#posted = [...this.#posted, id].slice(-100);
      root ??= id;
      first ??= id;
      onPart(id);
    }
    return { id: first, thread: root };
  }

  async edit(channel, id, text) {
    try {
      await this.#connector("edit", "PUT", `conversations/${encodeURIComponent(`${channel};messageid=${id}`)}/activities/${encodeURIComponent(id)}`, { type: "message", id, textFormat: formatOf(text), text: teamsText(split(text, MAX, { parts: 1 })[0]) }, this.#placeOf(channel));
      return true;
    } catch (e) {
      if ([400, 403, 404].includes(e.status)) return false;
      throw e;
    }
  }

  async react() {} // a bot can't put a reaction on a channel message

  // --- reading

  cursor(at = Date.now()) {
    return String(at); // a message's id is the time it was written
  }

  // What was written since: the threads that changed last come first, each with its replies.
  async history(channel, after, { pages = PAGES } = {}) {
    const place = this.#placeOf(channel);
    if (!place?.group) return [];
    const out = [];
    let path = `/teams/${encodeURIComponent(place.group)}/channels/${encodeURIComponent(channel)}/messages?$top=50&$expand=replies`;
    for (let i = 0; path && i < pages; i++) {
      let r;
      try {
        r = await this.#graph("read the channel", "GET", path);
      } catch (e) {
        if (e.status !== 403) throw e;
        this.log(`${e.message}. What is written while the bot is off is not read.`);
        return [];
      }
      const all = r.value.flatMap((m) => [m, ...(m.replies ?? [])]);
      const fresh = all.filter((m) => Number(m.id) > Number(after));
      out.push(...fresh);
      const next = r["@odata.nextLink"];
      path = fresh.length && next ? next.slice(next.indexOf("/v1.0/") + 5) : null;
    }
    return out.filter((m) => m.messageType === "message" && !m.deletedDateTime && m.from).sort((a, b) => Number(a.id) - Number(b.id)).map((m) => {
      const mentioned = new Map((m.mentions ?? []).map((x) => [String(x.id), x.mentioned?.application?.id]));
      return {
        id: m.id, channel, user: { id: m.from.user?.id ?? "", name: m.from.user?.displayName ?? "" }, mentions: (m.mentions ?? []).filter((x) => x.mentioned?.user?.id).map((x) => ({ id: x.mentioned.user.id, name: x.mentioned.user.displayName ?? x.mentionText })),
        bot: !m.from.user, mine: m.from.application?.id === this.id, raw: m.body?.content,
        text: plain(m.body?.content, (name, id) => (mentioned.get(id) === this.id ? "" : `@${name}`)), replyTo: m.replyToId ?? null, thread: m.replyToId ?? m.id,
        files: (m.attachments ?? []).filter((x) => x.contentType === "reference").map((x) => x.name ?? "a file"), at: m.createdDateTime,
      };
    });
  }

  // Is that mention the bot's own?
  #isMe(a, name) {
    if (name === a.recipient?.name) return true;
    return (a.entities ?? []).some((e) => e.type === "mention" && String(e.mentioned?.id ?? "").endsWith(this.id) && [e.mentioned.name, plain(e.text, (n) => n)].includes(name));
  }

  #activity(a, onMessage) {
    const data = a.channelData ?? {};
    if (data.team?.id) {
      const away = a.type === "installationUpdate" && String(a.action).startsWith("remove");
      const place = defined({ id: data.team.id, group: data.team.aadGroupId, name: data.team.name, serviceUrl: a.serviceUrl, tenant: data.tenant?.id });
      if (away) dropPlace("teams", place.id);
      else {
        savePlace("teams", place);
        this.onPlace(place);
      }
    }
    if (a.type !== "message") return;
    const [channel, root] = String(a.conversation?.id ?? "").split(";messageid=");
    const thread = root ?? a.id;
    const html = (a.attachments ?? []).filter((x) => x.contentType !== "text/html");
    onMessage({
      id: a.id, channel: data.channel?.id ?? channel, user: { id: a.from?.aadObjectId ?? a.from?.id ?? "", name: a.from?.name ?? "" }, // the id that history has too
      mentions: (a.entities ?? []).filter((e) => e.type === "mention" && e.mentioned?.aadObjectId).map((e) => ({ id: e.mentioned.aadObjectId, name: e.mentioned.name })), // people alone have that id, not channels
      bot: String(a.from?.id ?? "").startsWith("28:") || a.from?.role === "bot" || a.from?.id === this.id,
      text: plain(a.text, (name) => (this.#isMe(a, name) ? "" : `@${name}`)), replyTo: thread !== a.id ? thread : null, thread, files: html.map((x) => x.name ?? "a file"), at: a.timestamp,
    });
  }

  // One socket in one region: { closed, close, expiresAt, connectionId }, once it is ready.
  async #open(region, { onMessage, replaces, signal }) {
    const r = await request(`Teams (${region}): connect`, `${api(`https://${region}.botapi.skype.com`, `/${region}`, this.env)}/v3/websockets/connect`, {
      method: "POST", signal, headers: { Authorization: `Bearer ${await this.#bot()}`, ...(replaces ? { "x-ms-socket-replaces-connection-id": replaces } : {}) },
    });
    if (r.status !== 200) {
      const why = typeof r.data === "string" ? r.data : r.data?.error?.message ?? r.data?.message ?? "";
      throw new ChatError(`Teams (${region}): connect: HTTP ${r.status} ${String(why).slice(0, 200)}`, { status: r.status, fatal: r.status === 401 || r.status === 403 });
    }
    const until = Date.now() + (field(r.data, "expiresIn") || 3600) * 1000;
    let url = field(r.data, "url");
    let access = field(r.data, "accessToken");
    // SignalR's own negotiation, which gives the socket its id.
    const at = new URL(url);
    at.pathname = `${at.pathname.replace(/\/?$/, "/")}negotiate`;
    at.searchParams.set("negotiateVersion", "1");
    const n = await request(`Teams (${region}): negotiate`, at.href, { method: "POST", signal, headers: { Authorization: `Bearer ${access}` } });
    if (n.status !== 200) throw new ChatError(`Teams (${region}): negotiate: HTTP ${n.status}`, { status: n.status });
    if (n.data?.url) ({ url, accessToken: access = access } = n.data);
    const ws = new URL(url);
    ws.protocol = ws.protocol === "http:" ? "ws:" : "wss:";
    const socketId = n.data?.connectionToken ?? n.data?.connectionId;
    if (socketId) ws.searchParams.set("id", socketId);
    ws.searchParams.set("access_token", access);

    let ready;
    const isReady = new Promise((res) => { ready = res; });
    let sock = null;
    let off = null; // Teams said not to come back, and why
    let shaken = false;
    let heard = Date.now();
    let rest = "";
    const early = [];
    const send = (o) => sock.send(`${JSON.stringify(o)}${END}`);
    const record = (p) => {
      if (!shaken) {
        shaken = true;
        if (p.error) {
          this.log(`Teams (${region}): handshake: ${p.error}`);
          sock.close();
        }
        return;
      }
      if (p.type === 7) return void sock.close();
      if (p.type !== 1) return;
      const [arg] = p.arguments ?? [];
      if (p.target === "SocketReady") ready(field(arg, "connectionId") ?? "");
      else if (p.target === "SocketClosing") {
        if (field(arg, "code") === "Replaced") return; // by the next one, which this program opened: no reason to stay away
        this.log(`Teams (${region}): the service closes the socket: ${field(arg, "code")}`);
        if (field(arg, "code") === "SocketModeDisabled") off = "socket mode is turned off for the app";
        else if (field(arg, "reconnect") === false) off = `the service closed the connection for good (${field(arg, "code")})`;
      } else if (p.target === "Activity") {
        const recvAt = Date.now();
        let status = 200;
        try {
          const a = field(arg, "payload") ?? field(arg, "activity");
          if (a?.type) this.#activity(a, onMessage);
        } catch (e) {
          status = 500;
          this.log(`Teams (${region}): ${e.message}`);
        }
        if (p.invocationId) send({ type: 3, invocationId: p.invocationId, result: { protocolVersion: 1, envelopeId: field(arg, "envelopeId"), status, recvAt, ts: Date.now() } });
      }
    };
    const handle = (text) => {
      heard = Date.now();
      const parts = (rest + text).split(END);
      rest = parts.pop();
      for (const t of parts) if (t) record(JSON.parse(t));
    };
    sock = await openSocket(`Teams (${region})`, ws.href, { signal, onText: (t) => (sock ? handle(t) : early.push(t)) });
    send({ protocol: "json", version: 1 });
    for (const t of early.splice(0)) handle(t);
    const ping = setInterval(() => (Date.now() - heard > QUIET_MS ? sock.close(4000) : send({ type: 6 })), PING_MS);
    const closed = sock.closed.then(({ error }) => {
      clearInterval(ping);
      if (error) this.log(`Teams (${region}): ${error.message}`);
      return { off };
    });
    const connectionId = await Promise.race([isReady, closed.then(() => null), sleep(READY_MS, signal).then(() => null)]);
    if (connectionId === null) {
      sock.close();
      throw new ChatError(off ? `Teams: ${off}` : `Teams (${region}): the socket did not become ready`, { fatal: Boolean(off) });
    }
    return { closed, close: () => sock.close(), expiresAt: until, connectionId };
  }

  // Keeps one region connected. A socket lives as long as its token, an hour: the next one opens a
  // minute before, and the old one stays a moment for what is on its way.
  #region(region, { onMessage, onUp, signal }) {
    return keepConnected(async () => {
      let s = await this.#open(region, { onMessage, signal }).catch((e) => {
        if (Date.now() < this.patientUntil) e.fatal = false;
        throw e;
      });
      onUp();
      for (;;) {
        const gone = new AbortController();
        const due = sleep(Math.max(1000, s.expiresAt - Date.now() - 60_000), AbortSignal.any([signal, gone.signal])).then(() => null);
        const end = await Promise.race([s.closed, due]);
        gone.abort();
        if (end?.off) throw new ChatError(`Teams: ${end.off}`, { fatal: true });
        if (end || signal.aborted) return void s.close();
        const next = await this.#open(region, { onMessage, signal, replaces: s.connectionId }).catch((e) => this.log(e.message));
        if (!next) {
          s.expiresAt = Date.now() + 75_000; // the old one still works: try again in 15 s
          continue;
        }
        const old = s;
        setTimeout(() => old.close(), 5000).unref();
        s = next;
      }
    }, { signal, log: this.log });
  }

  // One region may be refused while the others work, so it takes all three to give up.
  async start({ onMessage, onUp = () => {}, signal }) {
    const errors = [];
    await Promise.all(REGIONS.map((r) => this.#region(r, { onMessage, onUp, signal }).catch((e) => {
      errors.push(e);
      this.log(e.message);
    })));
    if (!signal.aborted) throw errors[0] ?? new ChatError("Teams: the connection ended", { fatal: true });
  }
}
