// Stand-ins for Discord, Slack and Teams on this machine, for the chat bots' tests: the parts of
// their HTTP APIs and sockets that the adapters use, with the checks that matter (the right token,
// the intents, the limits). The adapters find them through COLLAB_BOT_API.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const END = "\x1e";

// ---------------------------------------------------------------------------
// A small WebSocket server: text frames, close, ping. One frame per message.

function accept(req, socket) {
  const key = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  const ws = { onText: () => {}, onClose: () => {}, open: true };
  const frame = (op, data) => {
    const b = Buffer.from(data);
    const head = b.length < 126 ? Buffer.from([0x80 | op, b.length]) : b.length < 65536 ? Buffer.from([0x80 | op, 126, b.length >> 8, b.length & 255]) : null;
    if (!head) throw new Error("the test's frame is too long");
    if (!socket.destroyed) socket.write(Buffer.concat([head, b]));
  };
  ws.send = (s) => frame(1, typeof s === "string" ? s : JSON.stringify(s));
  ws.close = (code = 1000) => {
    frame(8, Buffer.from([code >> 8, code & 255]));
    ws.open = false;
    setTimeout(() => socket.destroy(), 50).unref();
  };
  ws.kill = () => socket.destroy();
  let buf = Buffer.alloc(0);
  socket.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 127;
      let at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      const mask = buf[1] & 128 ? buf.subarray(at, at + 4) : null;
      if (mask) at += 4;
      if (buf.length < at + len) return;
      const data = Buffer.from(buf.subarray(at, at + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      const op = buf[0] & 15;
      buf = buf.subarray(at + len);
      if (op === 1) ws.onText(data.toString("utf8"));
      else if (op === 8) { if (ws.open) ws.close(data.length >= 2 ? data.readUInt16BE(0) : 1000); }
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => { ws.open = false; ws.onClose(); });
  return ws;
}

// ---------------------------------------------------------------------------

const EPOCH = 1420070400000n;
let last = 0n;
// Ids that grow with time, like Discord's.
const snowflake = () => {
  let id = (BigInt(Date.now()) - EPOCH) << 22n;
  if (id <= last) id = last + 1n;
  last = id;
  return String(id);
};

class FakeDiscord {
  token = "discordtokendiscordtoken.abcdef.discordtokendiscordtokendiscord";
  guilds = [{ id: "900", name: "Test server" }];
  owner = { id: "42", username: "zoe", global_name: "Zoe" };
  closed = new Set(); // channels the bot may not look into
  hidden = new Set(); // the same, and the list of channels leaves them out
  flags = 0;
  channels = [{ id: "1", guild: "900", type: 0, name: "general" }];
  hooks = [];
  messages = []; // { id, channel, content, author, webhook, reactions }
  sockets = new Set();
  identified = [];
  noWebhooks = false;
  limitOnce = false; // the next post is told to wait
  refuse = null; // posts with this in them are never taken
  noEdits = false; // posts are too old to edit

  constructor(origin) {
    this.origin = origin;
  }

  channel(name) {
    return this.channels.find((c) => c.name === name);
  }

  // The posts in a channel: { id, text, as, users, reactions }.
  posts(name) {
    const c = this.channel(name);
    return this.messages.filter((m) => m.channel_id === c?.id && (m.author.bot || m.webhook_id)).map((m) => ({ id: m.id, text: m.content, as: m.webhook_id ? m.author.username : null, users: m.allowed?.users ?? [], parse: m.allowed?.parse, edited: m.edited }));
  }

  // A person writes. live: false: only history has it, as when the socket is down.
  say(name, text, { user = this.owner, replyTo = null, live = true, files = [] } = {}) {
    const m = {
      id: snowflake(), type: replyTo ? 19 : 0, channel_id: this.channel(name).id, content: text, author: user, timestamp: new Date().toISOString(), mentions: [],
      attachments: files.map((filename) => ({ filename })), reactions: [], ...(replyTo ? { message_reference: { message_id: replyTo } } : {}),
    };
    this.messages.push(m);
    if (live) this.event("MESSAGE_CREATE", m);
    return m;
  }

  event(t, d) {
    for (const ws of this.sockets) if (ws.ready) ws.send({ op: 0, t, s: ++ws.seq, d });
  }

  http(req, path, q, body) {
    const seg = path.split("/").filter(Boolean);
    const hook = seg[0] === "webhooks" && this.hooks.find((h) => h.id === seg[1] && h.token === seg[2]);
    if (!hook && req.headers.authorization !== `Bot ${this.token}`) return [401, { message: "401: Unauthorized", code: 0 }];
    const post = (channel_id, author, extra = {}) => {
      if (this.limitOnce) {
        this.limitOnce = false;
        return [429, { message: "You are being rate limited.", retry_after: 0.05 }];
      }
      if (!body.content?.trim() || body.content.length > 2000 || /^(?:here|everyone)$/i.test(body.username ?? "")) return [400, { message: "Invalid Form Body", code: 50035 }];
      if (this.refuse?.test(body.content)) return [400, { message: "Message was blocked by automatic moderation", code: 200000 }];
      const m = { id: snowflake(), type: 0, channel_id, content: body.content, author, allowed: body.allowed_mentions, timestamp: new Date().toISOString(), reactions: [], ...extra };
      this.messages.push(m);
      this.event("MESSAGE_CREATE", m);
      return [200, m];
    };
    const me = { id: "777", username: "collab-bot", bot: true };
    if (path === "/applications/@me") {
      if (req.method === "PATCH") this.flags = body.flags;
      return [200, { id: "777", name: "collab-bot", flags: this.flags, bot: me, owner: this.owner, team: this.team ?? null }];
    }
    if (path === "/users/@me/guilds") return [200, this.guilds];
    if (path === "/gateway/bot") return [200, { url: this.origin.replace("http", "ws") + "/discord-ws", session_start_limit: { remaining: 999, reset_after: 0 } }];
    if (seg[0] === "guilds" && seg[2] === "channels") {
      if (req.method === "GET") return [200, this.channels.filter((c) => c.guild === seg[1] && !this.hidden.has(c.id))];
      const c = { ...body, id: snowflake(), guild: seg[1] };
      this.channels.push(c);
      return [201, c];
    }
    if (hook) return post(hook.channel, { id: hook.id, username: body.username ?? "collab" }, { webhook_id: hook.id });
    if (seg[0] === "webhooks") return [404, { message: "Unknown Webhook", code: 10015 }];
    if (seg[0] === "channels" && seg[2] === "webhooks") {
      if (this.noWebhooks) return [403, { message: "Missing Permissions", code: 50013 }];
      if (req.method === "GET") return [200, this.hooks.filter((h) => h.channel === seg[1])];
      const h = { id: snowflake(), channel: seg[1], application_id: "777", token: `hook${snowflake()}`, name: body.name };
      this.hooks.push(h);
      return [200, h];
    }
    if (seg[0] === "channels" && seg.length === 2 && req.method === "GET") {
      const c = this.channels.find((x) => x.id === seg[1]);
      return !c ? [404, { message: "Unknown Channel", code: 10003 }] : this.hidden.has(c.id) ? [403, { message: "Missing Access", code: 50001 }] : [200, c];
    }
    if (seg[0] === "channels" && seg[2] === "messages") {
      if (this.closed.has(seg[1]) || this.hidden.has(seg[1])) return [403, { message: "Missing Access", code: 50001 }];
      if (seg.length === 3 && req.method === "POST") return post(seg[1], me);
      if (seg.length === 3) return [200, this.messages.filter((m) => m.channel_id === seg[1] && BigInt(m.id) > BigInt(q.get("after") ?? 0)).slice(0, 100).reverse()];
      const m = this.messages.find((x) => x.id === seg[3]);
      if (!m) return [404, { message: "Unknown Message", code: 10008 }];
      if (seg[4] === "reactions") return m.reactions.push(decodeURIComponent(seg[5])), [204, null];
      if (req.method === "PATCH" && this.noEdits) return [400, { message: "Maximum number of edits to messages older than 1 hour reached", code: 30046 }];
      if (req.method === "PATCH") return (m.content = body.content), (m.edited = (m.edited ?? 0) + 1), [200, m];
    }
    return [404, { message: `the test's Discord has no ${req.method} ${path}` }];
  }

  ws(ws) {
    ws.seq = 0;
    this.sockets.add(ws);
    ws.onClose = () => this.sockets.delete(ws);
    ws.onText = (t) => {
      const p = JSON.parse(t);
      if (p.op === 1) ws.send({ op: 11 });
      if (p.op === 2) {
        this.identified.push(p.d);
        if (p.d.token !== this.token) return ws.close(4004);
        // Without the setting, Discord refuses the intent.
        if (p.d.intents & (1 << 15) && !(this.flags & (3 << 18))) return ws.close(4014);
        ws.ready = true;
        ws.send({ op: 0, t: "READY", s: ++ws.seq, d: { session_id: "s1", resume_gateway_url: this.origin.replace("http", "ws") + "/discord-ws" } });
      }
      if (p.op === 6) {
        this.resumed = (this.resumed ?? 0) + 1;
        ws.ready = true;
        ws.seq = p.d.seq ?? 0;
        ws.send({ op: 0, t: "RESUMED", s: ++ws.seq, d: {} });
      }
    };
    ws.send({ op: 10, d: { heartbeat_interval: 300 } });
  }
}

class FakeSlack {
  bot = "xoxb-test-bot-token-1";
  app = "xapp-test-app-token-1";
  channels = [{ id: "C1", name: "general", is_member: false }];
  users = { U42: { id: "U42", name: "zoe", profile: { display_name: "Zoe" } }, U77: { id: "U77", name: "kim", is_restricted: true, profile: { display_name: "Kim" } } };
  people = {}; // channel id -> the people in it
  inviteSays = null; // an error every invite gets, or a number: an HTTP status
  invites = 0;
  messages = [];
  reactions = [];
  sockets = new Set();
  acked = [];
  noEdits = false; // the workspace forbids late edits
  n = 0;

  constructor(origin) {
    this.origin = origin;
  }

  channel(name) {
    return this.channels.find((c) => c.name === name);
  }

  ts() {
    return ((Date.now() + this.n++ / 1000) / 1000).toFixed(6);
  }

  posts(name) {
    return this.messages.filter((m) => m.channel === this.channel(name)?.id && m.bot_id).map((m) => ({ id: m.ts, text: m.text, as: m.username ?? null, thread: m.thread_ts ?? null, edited: m.edited }));
  }

  say(name, text, { user = "U42", thread = null, live = true, files = [] } = {}) {
    const m = { type: "message", ts: this.ts(), channel: this.channel(name).id, user, text, ...(thread ? { thread_ts: thread } : {}), ...(files.length ? { subtype: "file_share", files: files.map((f) => ({ name: f })) } : {}) };
    this.messages.push(m);
    if (live) this.event(m);
    return { id: m.ts };
  }

  event(ev) {
    const envelope_id = `e${++this.n}`;
    for (const ws of this.sockets) ws.send({ type: "events_api", envelope_id, payload: { event: ev } });
  }

  http(req, path, q, body) {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const method = path.slice(1);
    const ok = (o = {}) => [200, { ok: true, ...o }];
    const no = (error, o = {}) => [200, { ok: false, error, ...o }];
    if (method === "apps.connections.open" && token === "xapp-1-A0ONE-without-the-scope") return no("missing_scope", { needed: "connections:write" });
    if (method === "apps.connections.open") return token === this.app ? ok({ url: `${this.origin.replace("http", "ws")}/slack-ws?ticket=1` }) : no("invalid_auth");
    if (token !== this.bot) return no("invalid_auth");
    if (method === "auth.test") return ok({ team: "Test team", team_id: "T1", user: "collab", user_id: "UBOT", bot_id: "B1" });
    if (method === "bots.info") return ok({ bot: { id: body.bot, name: "collab", app_id: "A0ONE" } });
    if (method === "conversations.create") {
      if (this.channel(body.name)) return no("name_taken");
      const c = { id: `C${this.channels.length + 1}`, name: body.name, is_member: true };
      this.channels.push(c);
      return ok({ channel: c });
    }
    if (method === "conversations.list") return ok({ channels: this.channels });
    if (method === "conversations.join") return (this.channels.find((c) => c.id === body.channel).is_member = true), ok();
    if (method === "conversations.info") {
      const c = this.channels.find((x) => x.id === body.channel);
      return c ? ok({ channel: { is_private: false, is_archived: false, ...c } }) : no("channel_not_found");
    }
    if (method === "conversations.members") return ok({ members: ["UBOT", ...(this.people[body.channel] ?? [])] });
    if (method === "conversations.invite") {
      this.invites++;
      if (typeof this.inviteSays === "number") return [this.inviteSays, {}];
      if (this.inviteSays) return no(this.inviteSays);
      const user = this.users[body.users];
      const all = (this.people[body.channel] ??= []);
      if (!this.channels.find((c) => c.id === body.channel)?.is_member) return no("not_in_channel");
      if (!user) return no("user_not_found");
      if (user.is_restricted) return no("user_is_restricted");
      if (all.includes(user.id)) return no("already_in_channel");
      all.push(user.id);
      return ok({ channel: { id: body.channel } });
    }
    if (method === "conversations.setTopic") return no("missing_scope", { needed: "channels:write.topic" }); // it must not stop anything
    if (method === "conversations.history") return ok({ messages: this.messages.filter((m) => m.channel === body.channel && Number(m.ts) > Number(body.oldest) && !m.thread_ts).reverse() });
    if (method === "conversations.replies") return ok({ messages: this.messages.filter((m) => m.channel === body.channel && (m.ts === body.ts || (m.thread_ts === body.ts && Number(m.ts) > Number(body.oldest)))) });
    if (method === "users.info") return this.users[body.user] ? ok({ user: this.users[body.user] }) : no("user_not_found");
    if (method === "chat.postMessage") {
      // Slack keeps emoji by name.
      const m = { type: "message", ts: this.ts(), channel: body.channel, bot_id: "B1", text: body.text.replace(/\p{Extended_Pictographic}\ufe0f?/gu, ":emoji_name:"), username: body.username, ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}) };
      this.messages.push(m);
      this.event({ ...m, subtype: "bot_message" });
      return ok({ ts: m.ts });
    }
    if (method === "chat.update") {
      const m = this.messages.find((x) => x.ts === body.ts);
      if (!m) return no("message_not_found");
      if (this.noEdits) return no("edit_window_closed");
      m.text = body.text;
      m.edited = (m.edited ?? 0) + 1;
      return ok();
    }
    if (method === "reactions.add") return this.reactions.push({ ts: body.timestamp, name: body.name }), ok();
    return no(`the test's Slack has no ${method}`);
  }

  ws(ws) {
    this.sockets.add(ws);
    ws.onClose = () => this.sockets.delete(ws);
    ws.onText = (t) => this.acked.push(JSON.parse(t).envelope_id);
    ws.send({ type: "hello" });
  }
}

class FakeTeams {
  appId = "11111111-2222-3333-4444-555555555555";
  secret = "teams-test-secret-value";
  tenant = "99999999-8888-7777-6666-555555555555";
  channels = [{ id: "19:general@thread.tacv2", displayName: "General" }];
  messages = [];
  sockets = new Map(); // region -> ws
  replies = []; // the reply frames
  connects = [];
  noGraph = false;
  tooNew = 0; // so many connects are refused, as in the minute after the app was made
  expiresIn = 3600;
  replacing = new Set(); // the regions whose next socket takes the place of another
  breaks = null; // the region whose next socket ends before it is ready, and the one before it too
  n = 1000;

  constructor(origin) {
    this.origin = origin;
  }

  channel(name) {
    return this.channels.find((c) => c.displayName === name);
  }

  posts(name) {
    return this.messages.filter((m) => m.channel === this.channel(name)?.id && m.bot);
  }

  // Ids are times, and grow.
  id() {
    return String((this.n = Math.max(this.n + 1, Date.now())));
  }

  // What the service sends when the app is added to a team, or taken out of it.
  install(away = false) {
    this.activity({ ...(away ? { type: "installationUpdate", action: "remove" } : { type: "conversationUpdate" }), channelData: { eventType: "teamMemberAdded", team: { id: "19:team@thread.tacv2", name: "Test team", aadGroupId: "g-1" }, tenant: { id: this.tenant } } });
  }

  // live: false: only Graph has it, as when the bot is off.
  say(name, text, { user = { id: "29:zoe", aadObjectId: "zoe-entra", name: "Zoe" }, thread = null, region = "emea", live = true, entities = [] } = {}) {
    const id = this.id();
    const channel = this.channel(name).id;
    this.messages.push({ id, channel, thread: thread ?? id, text, user });
    if (live) this.activity({ type: "message", id, text, entities, from: user, recipient: { id: `28:${this.appId}`, name: "collab" }, timestamp: new Date().toISOString(), conversation: { id: `${channel};messageid=${thread ?? id}` }, channelData: { team: { id: "19:team@thread.tacv2" }, channel: { id: channel }, tenant: { id: this.tenant } } }, region);
    return { id };
  }

  activity(payload, region = "emea") {
    const n = ++this.n;
    this.sockets.get(region).record({ type: 1, invocationId: `i${n}`, target: "Activity", arguments: [{ protocolVersion: 1, type: "activity", envelopeId: `env${n}`, ackRequired: true, payload: { serviceUrl: "https://smba.trafficmanager.net/emea/", ...payload } }] });
    return `env${n}`;
  }

  http(req, path, q, body, area) {
    const auth = req.headers.authorization;
    if (area === "login") return body.client_id === this.appId && body.client_secret === this.secret ? [200, { access_token: `tok:${body.scope}`, expires_in: 3600 }] : [401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided.\r\nTrace" }];
    if (["amer", "emea", "apac"].includes(area)) {
      if (path === "/client/negotiate") return auth === `Bearer socket-${area}` ? [200, { connectionId: "c", connectionToken: `ct-${area}`, availableTransports: [] }] : [401, null];
      if (auth !== "Bearer tok:https://api.botframework.com/.default") return [401, null];
      if (this.tooNew > 0) return this.tooNew--, [403, "Socket mode is not enabled for this bot"];
      const replaces = req.headers["x-ms-socket-replaces-connection-id"] ?? null;
      this.connects.push({ region: area, replaces });
      if (replaces) this.replacing.add(area);
      return [200, { url: `${this.origin}/${area}/client/?hub=bothub`, accessToken: `socket-${area}`, expiresIn: this.expiresIn, protocolVersion: 1 }];
    }
    if (area === "graph") {
      if (auth !== "Bearer tok:https://graph.microsoft.com/.default") return [401, null];
      const read = /^\/v1\.0\/teams\/g-1\/channels\/([^/]+)\/messages$/.exec(decodeURIComponent(path));
      if (read && !this.noGraph) {
        const show = (m) => ({
          id: m.id, replyToId: m.thread === m.id ? null : m.thread, messageType: "message", createdDateTime: new Date(Number(m.id)).toISOString(), deletedDateTime: null,
          from: m.bot ? { application: { id: this.appId } } : { user: { id: m.user.aadObjectId, displayName: m.user.name } },
          body: { contentType: "html", content: `<p>${m.text.replaceAll("\n\n", "</p><p>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")}</p>` }, mentions: [], attachments: [],
        });
        const here = this.messages.filter((m) => m.channel === read[1]);
        return [200, { value: here.filter((m) => m.thread === m.id).reverse().map((m) => ({ ...show(m), replies: here.filter((x) => x.thread === m.id && x !== m).map(show) })) }];
      }
      if (this.noGraph || path !== "/v1.0/teams/g-1/channels") return [403, { error: { code: "Forbidden", message: "Missing role permissions" } }];
      if (req.method === "GET") return [200, { value: this.channels }];
      const c = { id: `19:${body.displayName}@thread.tacv2`, displayName: body.displayName };
      this.channels.push(c);
      return [201, c];
    }
    // The connector: messages out.
    if (auth !== "Bearer tok:https://api.botframework.com/.default") return [401, null];
    const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
    if (seg[1] === "teams") return [200, { conversations: this.channels.map((c) => ({ id: c.id, ...(c.displayName === "General" ? {} : { name: c.displayName }) })) }];
    if (seg.length === 2) {
      const id = this.id();
      this.messages.push({ id, channel: body.channelData.channel.id, thread: id, text: body.activity.text, bot: true, entities: body.activity.entities });
      return [201, { id: `${body.channelData.channel.id};messageid=${id}`, activityId: id }];
    }
    const [channel, thread] = seg[2].split(";messageid=");
    if (req.method === "PUT") {
      const m = this.messages.find((x) => x.id === seg[4]);
      if (!m) return [404, { error: { message: "gone" } }];
      m.text = body.text;
      m.edited = (m.edited ?? 0) + 1;
      return [200, { id: m.id }];
    }
    const id = this.id();
    this.messages.push({ id, channel, thread, text: body.text, bot: true, entities: body.entities });
    return [201, { id }];
  }

  ws(ws, q, area) {
    if (q.get("id") !== `ct-${area}` || q.get("access_token") !== `socket-${area}`) return ws.kill();
    ws.record = (o) => ws.send(JSON.stringify(o) + END);
    let shaken = false;
    ws.onText = (t) => {
      for (const s of t.split(END).filter(Boolean)) {
        const p = JSON.parse(s);
        if (!shaken) {
          shaken = true;
          ws.record({});
          const old = this.sockets.get(area);
          this.sockets.set(area, ws);
          if (old && this.replacing.delete(area)) old.record({ type: 1, target: "SocketClosing", arguments: [{ protocolVersion: 1, code: "Replaced", reconnect: false }] });
          if (old && this.breaks === area) {
            this.breaks = null;
            old.close();
            return ws.close();
          }
          ws.record({ type: 1, target: "SocketReady", arguments: [{ protocolVersion: 1, connectionId: `conn-${area}-${this.connects.length}` }] });
        } else if (p.type === 3) this.replies.push(p.result);
      }
    };
  }
}

// Starts them all: { url, discord, slack, teams, env, down, lose, close }. env has the address and the
// tokens. down: nothing works. lose(path, body, method): true loses the answer to that request, once.
export async function chatServer() {
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => { text += d; });
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      const [, area, ...rest] = u.pathname.split("/");
      const path = `/${rest.join("/")}`;
      let body = {};
      try {
        body = !text ? {} : req.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
      } catch {
        // an empty body does
      }
      const who = area === "discord" ? out.discord : area === "slack" ? out.slack : out.teams;
      let status;
      let data;
      try {
        [status, data] = out.down ? [503, null] : who.http(req, path, u.searchParams, body, area);
      } catch (e) {
        [status, data] = [500, { message: e.stack }];
      }
      // The request got through and was done; its answer doesn't come back.
      if (out.lose?.(path, body, req.method)) {
        out.lose = null;
        out.lost += 1;
        return req.socket.destroy();
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(data === null || status === 204 ? "" : JSON.stringify(data));
    });
  });
  const open = new Set();
  server.on("connection", (s) => { open.add(s); s.on("close", () => open.delete(s)); });
  server.on("upgrade", (req, socket) => {
    const u = new URL(req.url, "http://x");
    const area = u.pathname.split("/")[1];
    const ws = accept(req, socket);
    if (area === "discord-ws") out.discord.ws(ws);
    else if (area === "slack-ws") out.slack.ws(ws);
    else out.teams.ws(ws, u.searchParams, area);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const out = { url, down: false, lose: null, lost: 0, discord: new FakeDiscord(url), slack: new FakeSlack(url), teams: new FakeTeams(url) };
  out.env = {
    COLLAB_BOT_API: url, DISCORD_BOT_TOKEN: out.discord.token, SLACK_BOT_TOKEN: out.slack.bot, SLACK_APP_TOKEN: out.slack.app,
    TEAMS_CLIENT_ID: out.teams.appId, TEAMS_CLIENT_SECRET: out.teams.secret, TEAMS_TENANT_ID: out.teams.tenant,
  };
  out.close = () => new Promise((r) => {
    for (const s of open) s.destroy();
    server.close(r);
  });
  return out;
}

// Waits until fn returns something true, and returns that.
export async function until(what, fn, { ms = 30_000, every = 50 } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s in vain for: ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
}
