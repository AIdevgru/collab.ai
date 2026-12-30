// A room: one repo's collab on one chat platform. It carries messages between two channels and the
// inbox, as the participant po-<platform>:
//
//   the PO channel     what a person writes goes to the supervisor as an ask, and only the
//                      supervisor's mail (and the answers to what was asked there) is posted
//   the bots' channel  every message the agents send each other is shown; a person asks one agent
//                      directly by starting a line with its name
//
// A step looks at the inbox and does what follows from it. Nothing is lost when a step fails halfway
// or the process dies: what a person wrote is saved before it is dealt with, and the inbox's mail is
// taken only after it was posted. Nothing is done twice either: how far a message got is saved before
// the next thing that may fail.

import { CHATS, VERSION, chatCommand, inbox, iso } from "./core.mjs";
import * as files from "./files.mjs";
import * as rules from "./rules.mjs";

const SEEN = 1000; // message ids kept to know a message that arrives twice
const POSTED = 300; // posts remembered, for the replies to them
const WAITING = 20; // what people wrote in a channel and no agent took yet: more isn't kept
const PEOPLE = 200; // so many are remembered by name
const MEMBERS = 60; // and so many of a channel's are looked up
const PAIRS = 5; // tries at a pairing code that wait at one time
const AGAIN_MS = [2000, 5000, 15_000, 30_000, 60_000]; // between tries while the git remote is down
const THREADS = { regular: 3, connect: 10 }; // the latest threads a sweep looks into
const REFRESH_MS = 60 * 60_000; // the bot's card says it is alive this often
const SWEEP_MS = 60_000; // the channels are read again for what the socket missed
const LATE_MS = 15_000; // a message this old that only history had: the socket is dead
const IDLE_MS = 8 * 3_600_000; // no agent seen for this long: the room closes until one joins

// The platform refuses this very post, and would the next time: too long for it, or full of what it
// doesn't let through. Everything else may work later.
const refused = (e) => e.name === "ChatError" && !e.network && (e.refused || e.status === 400 || e.status === 413);
const NO_THREAD = new Set(["thread_not_found", "cannot_reply_to_message", "message_not_found"]);
// Ids grow with time on all three platforms.
const byTime = (a, b) => rules.order(a.id, b.id);

export class Room {
  // config: rooms/<key>.json. repo: { call(op, args) }. chat: an adapter. save: keeps the state.
  constructor({ config, state, chat, repo, save, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { config, chat, repo, log, now });
    this.platform = config.platform;
    this.save = () => save(this.state);
    // What the bot remembers is about these two channels. Whoever connects the repo to others deletes
    // the old state, but the room before this one may have saved it once more.
    const places = `${config.channels.po.id} ${config.channels.bots.id}`;
    if (state?.places && state.places !== places) state = null;
    this.state = { tip: null, seen: [], posted: {}, asks: {}, queue: [], done: [], told: {}, strangers: [], people: [], invited: {}, sweep: {}, full: {}, parts: null, touchedAt: null, supervisor: null, names: null, ...state, places, rev: config.rev, ready: false, error: null, ended: null, version: VERSION };
    // Whom the platform didn't let in: a new start asks again.
    for (const list of Object.values(this.state.invited)) for (const id of Object.keys(list)) if (list[id]) delete list[id];
    this.view = null; // the inbox at the last look
    this.sweptAt = 0;
    this.agentAt = this.now();
    this.troubleAt = 0; // since when the git remote takes nothing
    this.tries = 0;
    this.againAt = 0;
  }

  get channels() {
    return this.config.channels;
  }

  where(which) {
    return `#${this.channels[which].name}`;
  }

  // Is this none of the bot's business? In a channel that is only for the agents, everything is meant
  // for them. In the bots' channel, and in one of the user's own that was picked for the supervisor,
  // people who may not write to the agents talk to each other: that gets no answer.
  idle(which, text) {
    if (which === "po" && !(this.channels.po.picked && !rules.parseCommand(text))) return false;
    const to = rules.addressed(text, this.workers.map((c) => c.name))?.to;
    return !to || to === "all"; // "All, lunch is here" is meant for people
  }

  whichOf(channel) {
    return channel === this.channels.po.id ? "po" : channel === this.channels.bots.id ? "bots" : null;
  }

  async post(which, text, opts = {}) {
    try {
      return await this.chat.post(this.channels[which].id, { text, ...opts });
    } catch (e) {
      if (!opts.thread || !(e.status === 404 || NO_THREAD.has(e.code))) throw e;
      return this.chat.post(this.channels[which].id, { text, ...opts, thread: null }); // somebody deleted what it answers
    }
  }

  // Posts a message of the collab once, whatever happens: a try that failed after its first parts
  // goes on where it stopped (key says which message it is), and one that the platform refuses is
  // replaced by where to read it.
  async show(key, which, text, { n, ...opts }) {
    const { state } = this;
    if (state.parts?.key !== key) state.parts = { key, ids: [], at: null };
    const { parts } = state;
    const { ids } = parts;
    // at: a try began then, and nobody heard how it ended. The next one looks first.
    const since = parts.at;
    parts.at ??= this.now();
    this.save();
    const onPart = (id) => {
      ids.push(id);
      parts.at = this.now();
      this.save();
    };
    try {
      return await this.post(which, text, { ...opts, sent: [...ids], since, onPart });
    } catch (e) {
      if (!e.maybe) parts.at = null;
      if (!refused(e)) throw e;
      this.log(`#${n} was refused: ${e.message}`);
      return this.post(which, `${ids.length ? "The rest of " : ""}#${n} from **${opts.as}** can't be shown here. In the repo: \`collab show ${n}\``, { ping: opts.ping });
    }
  }

  // --- from the chat

  // A message from a channel, live or from its history. True when it is new. It is only saved here;
  // the next step deals with it.
  take(m) {
    const { state } = this;
    const which = this.whichOf(m.channel);
    if (!which || m.bot || !m.user?.id || (!m.text && !m.files?.length)) return false;
    if (state.seen.includes(m.id)) return false;
    state.seen = [...state.seen, m.id].slice(-SEEN);
    this.meet([...(m.mentions ?? []), m.user]);
    const { bot, mine, raw, mentions, ...item } = m;
    if (this.keep(m, which)) state.queue.push({ ...item, which });
    try {
      this.save();
    } catch (e) {
      this.log(`what was written could not be saved yet: ${e.message}`); // the next save has it
    }
    return true;
  }

  // Remembers who wrote here or was mentioned, the latest first: an agent may address them.
  meet(some) {
    const fresh = some.filter((u) => u?.id && u.name).map(({ id, name }) => ({ id, name: inbox.line1(name, 80) }));
    this.state.people = [...fresh.reverse(), ...this.state.people].filter((u, i, all) => all.findIndex((x) => x.id === u.id) === i).slice(0, PEOPLE);
  }

  // The people whose "@name" in an agent's text mentions them. Who may write comes first, so that
  // nobody takes their place by taking their name. Whoever is in the channel and never wrote is looked
  // up when a text addresses somebody unknown.
  async known(which, text) {
    const agents = this.workers.map((c) => ({ name: c.name, agent: true }));
    const allowed = Object.entries(files.allowed(this.platform)).map(([id, name]) => ({ id, name, may: true }));
    const list = () => {
      const here = this.members?.[which];
      const sure = Boolean(here) && here.length < MEMBERS; // that is everybody
      return [...agents, ...allowed, ...[...this.state.people, ...(here ?? [])].map((u) => ({ ...u, sure }))];
    };
    if (this.chat.members && this.now() > (this.lookAt?.[which] ?? 0) && rules.strangeName(text, list())) {
      this.lookAt = { ...this.lookAt, [which]: this.now() + 60_000 };
      try {
        this.members = { ...this.members, [which]: await this.chat.members(this.channels[which].id, MEMBERS) };
      } catch (e) {
        this.log(`who is in ${this.where(which)}: ${e.message}`);
      }
    }
    return list();
  }

  // Whether to keep what was written: nobody can fill the queue, least of all a stranger.
  keep(m, which) {
    const { state } = this;
    const cmd = rules.parseCommand(m.text);
    if (cmd?.cmd === "pair") return state.queue.filter((x) => rules.parseCommand(x.text)?.cmd === "pair").length < PAIRS;
    if (!files.mayWrite(this.platform, m.user.id)) {
      if (this.idle(which, m.text)) return false;
      return !state.strangers.includes(m.user.id) && !state.queue.some((x) => x.user.id === m.user.id) && state.queue.length < 10 * WAITING;
    }
    if (state.queue.filter((x) => x.which === which && !rules.parseCommand(x.text) === !cmd).length < WAITING) return true;
    state.full[which] ??= { id: m.id, which, user: m.user, thread: m.thread ?? null };
    return false;
  }

  // The threads people may be writing in, latest first, where the platform keeps them apart.
  threads(which, max) {
    const { asks, posted } = this.state;
    const all = [...Object.values(posted).filter((p) => p.which === which).map((p) => p.thread), ...Object.values(asks).filter((a) => a.which === which).map((a) => a.item.thread)];
    return [...new Set(all.filter(Boolean).reverse())].slice(0, max);
  }

  // Reads what was written lately, for what the socket missed: while the bot was off, or on a
  // connection that died without a word. It reads from the newest message of the sweep before the
  // last on (from; to is the last one's), because a message can turn up in the history late.
  async sweep() {
    if (!this.chat.history) return;
    const first = !this.sweptAt; // since the connection was made
    let late = false;
    if (first || !this.chat.historyOnConnect) {
      for (const which of ["po", "bots"]) {
        const at = (this.state.sweep[which] ??= { from: this.chat.cursor(), to: null });
        const list = await this.chat.history(this.channels[which].id, at.from, { threads: this.threads(which, first ? THREADS.connect : THREADS.regular) });
        for (const m of list) if (this.take(m) && this.now() - Date.parse(m.at) > LATE_MS) late = true;
        const newest = list.at(-1)?.id;
        if (newest && rules.order(newest, at.to ?? at.from) > 0) this.state.sweep[which] = { from: at.to ?? at.from, to: newest };
      }
    }
    if (late && !first) this.chat.renew?.();
    this.sweptAt = this.now();
    this.save();
  }

  // --- one step

  async step() {
    const look = await this.repo.call("look", { after: this.state.tip, told: this.state.told });
    if (look.error && look.error !== this.lookError) this.log(`the git remote: ${look.error}`);
    this.lookError = look.error;
    if (look.lost) return this.end("lost", "the collab's inbox was deleted");
    if (look.gone) {
      // Its card was cleared away like any other's that wasn't seen for two days (this machine slept),
      // or with the whole inbox: that is no reason to stay away. Taken out by somebody: it is.
      const old = this.state.touchedAt && this.now() - this.state.touchedAt > inbox.GONE_MS;
      if (!look.missing || !(old || look.reset)) return this.end("removed", "the bot was removed from the collab");
      await this.repo.call("join", { by: `${this.where("po")} on ${CHATS[this.platform]}`, bot: this.platform });
      this.touched();
      return;
    }
    if (look.agents) this.view = look;
    if (look.reset) this.startOver();
    if (!this.view) return;
    if (this.now() - this.sweptAt > SWEEP_MS) await this.sweep();
    await this.upkeep();
    await this.deliver();
    if (look.agents) await this.mirror(look);
    await this.drain();
    await this.watch();
    await this.bringIn(); // last: no post waits for it
    if (!this.state.ready) {
      this.state.ready = true;
      this.save();
    }
    const ages = this.workers.map((c) => Date.parse(iso()) - Date.parse(c.seenAt));
    this.agentAt = Math.max(this.agentAt, this.now() - Math.max(0, Math.min(...ages)));
    if (this.now() - this.agentAt > IDLE_MS) await this.end("idle", "no agent has been here for 8 hours");
    else if (this.now() - this.state.touchedAt > REFRESH_MS) {
      await this.repo.call("touch", { paused: false });
      this.touched();
    }
  }

  // The bot's card was written just now.
  touched() {
    this.state.touchedAt = this.now();
    this.save();
  }

  // Somebody deleted the inbox and it began anew: its numbers mean other messages now.
  startOver() {
    const { state } = this;
    for (const n of this.openPoAsks()) this.requeue(n);
    Object.assign(state, { tip: null, posted: {}, asks: {}, told: {}, threads: {}, done: [], parts: null, lastAsk: null });
    this.save();
  }

  // An ask that nobody works on any more waits to be passed on again, in the order it was written.
  requeue(n) {
    const { state } = this;
    const { tried, answers, said, ...item } = state.asks[n].item;
    delete state.asks[n];
    delete state.told[n];
    state.queue = [...state.queue, { ...item, again: true }].sort(byTime);
  }

  // Names the supervisor, and takes along the product owner's asks that nobody picked up.
  async name(supervisor, why) {
    const r = await this.repo.call("supervise", { supervisor, ns: this.openPoAsks(), why });
    for (const n of r.moved) {
      delete this.state.told[n];
      const a = this.view.asks.find((x) => x.n === n);
      if (a) a.owner = supervisor;
    }
    this.view.supervisor = supervisor;
  }

  get workers() {
    return this.view?.agents ?? [];
  }

  // Brings whoever may write to the agents into both channels, where the platform doesn't show a
  // channel to anyone else: the posts would be there, and nobody would see them. Once for each person
  // and channel, so that whoever leaves one stays out. invited: channel id -> person's id -> null, or
  // why the platform won't.
  async bringIn() {
    if (!this.chat.invite || this.now() < (this.inviteAt ?? 0)) return;
    const { invited } = this.state;
    const allowed = files.allowed(this.platform);
    for (const which of ["po", "bots"]) {
      const { id: channel } = this.channels[which];
      const list = (invited[channel] ??= {});
      // Taken off the list and let in again: that is a new start.
      for (const id of Object.keys(list)) if (!Object.hasOwn(allowed, id)) delete list[id];
      for (const id of Object.keys(allowed)) {
        if (Object.hasOwn(list, id) || !files.mayWrite(this.platform, id)) continue;
        try {
          list[id] = await this.chat.invite(channel, id);
        } catch (e) {
          this.log(`${inbox.line1(allowed[id], 40)} could not be added to ${this.where(which)} yet: ${e.message}`);
          this.inviteAt = this.now() + Math.max(60_000, e.retryMs ?? 0);
          if (e.status !== 200 || e.fatal) return; // the others would only meet the same
          continue;
        }
        if (list[id]) this.log(`${inbox.line1(allowed[id], 40)} could not be added to ${this.where(which)}: ${list[id]}`);
        this.save();
      }
    }
  }

  // Who is here and who answers: a supervisor that left is replaced, and both channels are told.
  async upkeep() {
    const { workers, state } = this;
    let boss = this.view.supervisor;
    const before = workers.find((c) => c.name === state.supervisor);
    const next = !boss && rules.recent(before, iso()) ? before.name : rules.elect(workers, iso());
    const card = workers.find((c) => c.name === boss);
    // One that wasn't seen for hours is a closed session, as long as another one is there.
    const dead = card && !rules.recent(card, iso()) && rules.recent(workers.find((c) => c.name === next), iso());
    if (next && (!boss || dead)) {
      const why = dead ? `${boss} was last seen ${inbox.ago(card.seenAt, iso())}` : state.supervisor && !before ? `${state.supervisor} left` : "";
      await this.name(next, why);
      boss = next;
      if (why) this.why = why;
    } else if (boss && boss !== state.supervisor) {
      // Named by an agent, or in another chat: that didn't move what was asked here.
      const mine = this.openPoAsks();
      if (this.view.asks.some((a) => mine.includes(a.n) && a.box === "new" && a.owner !== boss)) await this.name(boss, "");
    }
    const names = workers.map((c) => c.name);
    if (state.names) {
      const came = names.filter((n) => !state.names.includes(n));
      const left = state.names.filter((n) => !names.includes(n));
      const lines = [came.length ? `➕ ${rules.joined(came.map((n) => `**${n}**`))} joined.` : "", left.length ? `➖ ${rules.joined(left.map((n) => `**${n}**`))} left.` : ""].filter(Boolean);
      if (lines.length) await this.post("bots", lines.join("\n"));
    }
    state.names = names;
    this.save();
    if (boss !== state.supervisor) {
      const was = state.supervisor;
      state.supervisor = boss;
      if (was || !boss || state.empty) await this.post("po", boss ? `⭐ **${boss}** is the supervisor now${this.why ? `: ${this.why}` : ""}. It answers here.` : "The last agent left. What you write here waits for the next one that joins.");
      this.why = "";
      state.empty = !boss;
    }
    this.save();
    if (this.now() < (this.rosterAt ?? 0)) return;
    try {
      await this.roster();
    } catch (e) {
      this.log(`the roster: ${e.message}`); // it is worth a try later, but nothing waits for it
      this.rosterAt = this.now() + 60_000;
    }
  }

  // The post that says who is in the PO channel and which of them answers, kept up to date.
  async roster() {
    const bots = this.chat.channelLink?.(this.config.server, this.channels.bots.id, this.channels.bots.name);
    const text = rules.rosterText({
      repo: this.config.repo ?? this.channels.po.name, workers: this.workers, supervisor: this.view.supervisor, now: iso(), isPublic: this.config.public === true,
      botsChannel: bots ? `[#${this.channels.bots.name}](${bots})` : this.where("bots"),
    });
    const at = this.state.roster;
    // "resets in 2 h" would change it all the time: compare without the times.
    const same = text.replace(/ \(resets in [^)]*\)/g, "");
    if (at?.same === same) return;
    if (at?.id && (await this.chat.edit(this.channels.po.id, at.id, text))) this.state.roster = { id: at.id, same };
    else this.state.roster = { id: (await this.post("po", text)).id, same };
    this.save();
  }

  openPoAsks() {
    return Object.entries(this.state.asks).filter(([, a]) => a.which === "po").map(([n]) => Number(n));
  }

  // --- from the inbox to the chat

  // The mail for this room's participant: answers, and what an agent wants to tell or ask people.
  async deliver() {
    const { state } = this;
    const fresh = this.view.mine.filter((m) => m.box === "new");
    if (!fresh.length) return;
    for (const m of fresh) {
      if (state.posted[m.n]) continue;
      const ask = m.re ? state.asks[m.re] : null;
      if (ask?.which === "po" && inbox.isBounce(m)) {
        // Whoever had it left: the question is still the product owner's, so it goes to the next one.
        this.requeue(m.re);
        state.posted[m.n] = { which: "po", id: null };
        this.save();
        await this.post("po", `**${m.from}** left before it answered${this.view.supervisor ? `, so **${this.view.supervisor}** gets the question now` : ". The question waits for the next agent"}.`);
        continue;
      }
      const which = ask?.which ?? state.posted[m.re]?.which ?? (m.from === this.view.supervisor ? "po" : "bots");
      if (which === "bots" && !ask && m.kind !== "ask" && m.to.some((x) => x !== this.config.name && !this.view.bots.includes(x))) {
        state.posted[m.n] = { which, id: null }; // sent to agents too: mirror() shows it
        this.save();
        continue;
      }
      // A mention rings the one who asked, or, when the supervisor asks, who wrote here last.
      const said = ask?.item ?? state.posted[m.re]?.item;
      const ping = m.kind === "note" ? null : said?.user ?? (m.kind === "ask" && which === "po" ? state.lastPo : null);
      const text = rules.mailText(m);
      const p = await this.show(`mail ${m.n}`, which, text, { n: m.n, as: m.from, ping, people: await this.known(which, text), thread: said?.thread ?? null });
      state.posted[m.n] = { which, id: p.id, thread: p.thread, kind: m.kind, subject: m.subject, from: m.from };
      if (which === "po" && m.kind === "ask") state.lastAsk = m.n;
      if (ask && m.kind === "answer") {
        delete state.asks[m.re];
        delete state.told[m.re];
      }
      const all = Object.keys(state.posted);
      for (const n of all.slice(0, Math.max(0, all.length - POSTED))) delete state.posted[n];
      this.save();
    }
    await this.repo.call("claim", { ns: fresh.map((m) => m.n) });
    // An ask to the product owner stays open in the inbox until it is answered.
    for (const m of fresh) m.box = "open";
    this.view.mine = this.view.mine.filter((m) => m.kind === "ask");
    this.touched();
  }

  // What the agents wrote each other, in the bots' channel.
  async mirror(look) {
    const { state } = this;
    if (look.tip === state.tip) return;
    if (look.skipped && !state.done.includes("skipped")) {
      await this.post("bots", `… ${look.skipped} earlier message${look.skipped === 1 ? "" : "s"} not shown. \`collab log\` lists them.`);
      state.done.push("skipped");
      this.save();
    }
    for (const m of look.traffic) {
      const id = `${m.n}:${m.via?.length ?? 0}`;
      if (state.done.includes(id)) continue;
      const root = this.chat.threaded ? state.threads?.[m.thread] ?? null : null;
      const p = await this.show(`traffic ${id}`, "bots", rules.trafficText(m), { n: m.n, as: m.via?.at(-1) ?? m.from, thread: root });
      if (this.chat.threaded && !root) state.threads = Object.fromEntries([...Object.entries(state.threads ?? {}).slice(-POSTED), [m.thread, p.thread]]);
      state.done.push(id);
      this.save();
    }
    state.tip = look.tip;
    state.done = [];
    this.save();
  }

  // --- from the chat to the inbox

  // Deals with what people wrote, in order. What can't be sent yet (no agent, no network) stays, and
  // what was written after it in the same channel waits behind it.
  async drain() {
    const blocked = new Set();
    for (const item of [...this.state.queue]) {
      const cmd = rules.parseCommand(item.text);
      // A stranger's words go to no agent, so they needn't wait.
      if (!cmd && blocked.has(item.which) && files.mayWrite(this.platform, item.user.id)) continue;
      const done = await this.handle(item, cmd);
      if (done) this.drop(item);
      else blocked.add(item.which);
    }
    for (const [which, first] of Object.entries(this.state.full)) {
      if (this.state.queue.filter((x) => x.which === which && !rules.parseCommand(x.text)).length < WAITING) delete this.state.full[which];
      else if (!first.told) {
        first.told = true;
        await this.tell(first, `${WAITING} messages wait already, so I don't keep this one, nor what follows. Write it again when they got through.`);
      } else continue;
      this.save();
    }
  }

  drop(item) {
    this.state.queue = this.state.queue.filter((x) => x !== item);
    this.save();
  }

  tell(item, text) {
    return this.post(item.which, text, { ping: item.user, thread: item.thread ?? null });
  }

  // True when the item is dealt with.
  async handle(item, cmd) {
    if (cmd?.cmd === "pair") {
      await this.tell(item, { ok: "You can write to the agents now. `!help` says how.", wrong: "That isn't the code.", none: `No code is waiting. Whoever runs the bot makes one in their terminal: \`${chatCommand()} bot pair ${this.platform}\`` }[files.pair(this.platform, item.user, cmd.arg)]);
      return true;
    }
    if (!files.mayWrite(this.platform, item.user.id)) return this.stranger(item);
    if (cmd) return this.command(item, cmd);
    return item.which === "po" ? this.fromPo(item) : this.fromBots(item);
  }

  async stranger(item) {
    const { state } = this;
    if (this.idle(item.which, item.text)) return true;
    if (!state.strangers.includes(item.user.id)) {
      state.strangers = [...state.strangers, item.user.id].slice(-100);
      this.save();
      await this.tell(item, `I only pass on what people write whom I know. Whoever runs the bot can let you in: \`${chatCommand()} bot pair ${this.platform}\` in their terminal gives a code, and you send \`!pair CODE\` here.`);
    }
    return true;
  }

  async command(item, { cmd, arg }) {
    const { workers } = this;
    if (cmd === "help") await this.tell(item, rules.HELP(this.view.supervisor));
    else if (cmd === "who") {
      const now = iso();
      await this.tell(item, workers.length ? workers.map((c) => `${c.name === this.view.supervisor ? "⭐ " : ""}**${c.name}**: ${inbox.toolName(c.tool)}${c.by ? `, ${c.by}` : ""}, seen ${inbox.ago(c.seenAt, now)}${c.pausedAt ? `, ${inbox.awayText(c, now)}` : ""}`).join("\n") : "No agent is here now.");
    } else if (cmd === "status") {
      try {
        await this.tell(item, `\`\`\`\n${(await this.repo.call("status")).text.replaceAll("```", "'''")}\n\`\`\``);
      } catch (e) {
        await this.tell(item, `The status can't be read just now: ${e.message}`);
      }
    } else if (cmd === "supervisor") {
      const name = arg.replace(/^@/, "").toLowerCase();
      if (!name) await this.tell(item, this.view.supervisor ? `**${this.view.supervisor}** is the supervisor. Another one: \`!supervisor NAME\`` : "No agent is here now.");
      else if (!workers.some((c) => c.name === name)) await this.tell(item, `No agent is called ${inbox.line1(arg, 40)}. Here: ${workers.map((c) => c.name).join(", ") || "none"}`);
      else if (name === this.view.supervisor) await this.tell(item, `**${name}** is the supervisor already.`);
      else {
        this.why = `${inbox.line1(item.user.name, 40) || "the product owner"} asked for it`;
        try {
          await this.name(name, this.why);
        } catch (e) {
          this.why = "";
          await this.tell(item, `That didn't work: ${e.message}`);
          return true;
        }
        this.drop(item);
        await this.upkeep();
      }
    }
    return true;
  }

  // Sends one item into the inbox. Its result; null when it was refused, and then the writer has
  // heard why; undefined when it is worth trying again. A try that failed may have landed all the
  // same, so the next one is told to look (retry), also after a restart.
  async send(item, op, args) {
    if (this.now() < this.againAt) return undefined;
    const retry = item.tried === true;
    if (!retry) {
      item.tried = true;
      this.save();
    }
    try {
      const r = await this.repo.call(op, { ...args, retry });
      Object.assign(this, { troubleAt: 0, tries: 0, againAt: 0 });
      this.state.touchedAt = this.now();
      return r;
    } catch (e) {
      if (e.gone) throw e;
      if (e.unknown && item.which === "po") return undefined; // the supervisor left just now: the next look knows who follows
      if (!e.later) {
        await this.tell(item, `That was not passed on: ${e.message}`);
        return null;
      }
      this.log(`${op}: ${e.message}`);
      this.againAt = this.now() + AGAIN_MS[Math.min(this.tries++, AGAIN_MS.length - 1)];
      if (!this.troubleAt) this.troubleAt = this.now();
      else if (this.now() - this.troubleAt > 60_000 && !item.said) {
        item.said = true;
        this.save();
        await this.tell(item, "The repo's git remote doesn't answer. I keep what you wrote and pass it on when it does.");
      }
      return undefined;
    }
  }

  // Something nice to know, after the thing itself was done: it may get lost.
  async hint(item, text) {
    try {
      await this.tell(item, text);
    } catch (e) {
      this.log(e.message);
    }
  }

  async mark(item, what) {
    try {
      await this.chat.react(item.channel, item.id, what);
    } catch (e) {
      this.log(e.message); // only a mark
    }
  }

  // The post a chat reply points at, by the post itself or by its thread.
  postedAt(id) {
    if (!id) return null;
    const hits = Object.entries(this.state.posted).filter(([, p]) => p.id === id || p.thread === id);
    const [n, p] = hits.at(-1) ?? [];
    return n ? { n: Number(n), ...p } : null;
  }

  async fromPo(item) {
    const { state } = this;
    state.lastPo = item.user;
    const boss = this.view.supervisor;
    const open = this.view.mine.filter((m) => m.kind === "ask");
    const about = this.postedAt(item.replyTo);
    // The supervisor asked something: this is the answer, when it is a reply to it, or when that was
    // the last thing it asked here, this was written after it, and nothing says otherwise.
    const later = (post) => Boolean(post) && rules.order(item.id, post) > 0;
    const last = () => open.find((m) => m.n === state.lastAsk && m.from === boss && later(state.posted[m.n]?.id));
    const asked = item.again ? null : item.answers ?? (open.find((m) => m.n === about?.n) ?? (about ? null : last()))?.n;
    if (asked) {
      item.answers = asked;
      const from = open.find((m) => m.n === asked)?.from ?? boss;
      const r = await this.send(item, "answer", { n: asked, body: rules.askBody({ text: item.text, files: item.files, user: item.user.name, where: this.where("po"), supervisor: from === boss }) });
      if (r === undefined) return false;
      if (!r) return true;
      this.view.mine = this.view.mine.filter((m) => m.n !== asked);
      if (!r.withdrawn) {
        state.posted[r.n] = { which: "po", id: null, item: { user: item.user, thread: item.thread } }; // what an agent says about it belongs here
        this.drop(item);
        await this.mark(item, "sent");
        return true;
      }
      // Nobody waits for that answer any more: it is for whoever answers here now.
      Object.assign(item, { answers: null, again: true, tried: false });
      this.save();
    }
    if (!boss) return this.waits(item);
    return this.ask(item, boss, about ? { n: about.n, subject: about.subject } : null);
  }

  // Nobody is here to take it.
  async waits(item) {
    if (!item.said) {
      item.said = true;
      this.save();
      if (this.state.queue.find((x) => x.which === "po" && !rules.parseCommand(x.text)) === item) await this.tell(item, "No agent is here now. I pass this on to the next one that joins: `/collab` in Claude Code, Gemini CLI or opencode, `$collab` in Codex.");
    }
    return false;
  }

  async fromBots(item) {
    const names = this.workers.map((c) => c.name);
    const to = rules.addressed(item.text, names);
    if (!to) {
      if (!this.state.hinted) {
        this.state.hinted = true;
        this.save();
        await this.tell(item, `To ask an agent here, start with its name: \`${names[0] ?? "codex-birch"}: ...\`. The product owner's channel is ${this.where("po")}.`);
      }
      return true;
    }
    return this.ask({ ...item, text: to.text, raw: item }, to.to);
  }

  async ask(item, to, about = null) {
    const { raw = item, ...rest } = item;
    const boss = item.which === "po";
    const r = await this.send(raw, "ask", { to, kind: to === "all" ? "note" : "ask", subject: inbox.subjectOf(rest.text || "(files)"), known: Object.keys(this.state.asks).map(Number), body: rules.askBody({ text: rest.text || "(no text)", files: rest.files, user: rest.user.name, where: this.where(item.which), about, supervisor: boss }) });
    if (r === undefined) return false;
    if (!r) return true;
    const s = to === "all" ? null : r.sent[0];
    if (s) {
      const { tried, answers, said, again, ...plain } = rest;
      this.state.asks[s.n] = { which: item.which, to: s.to, at: this.now(), item: plain };
      this.state.posted[s.n] = { which: item.which, id: null };
    }
    this.drop(raw); // in the same save: from here on it is an ask, whatever the chat does next
    if (s?.paused) {
      await this.hint(raw, `**${s.to}** has it, but ${s.away}, so it answers later.${this.others(s.to)}`);
    }
    if (!item.again) await this.mark(raw, "sent");
    return true;
  }

  others(name) {
    const free = this.workers.filter((c) => c.name !== name && !c.pausedAt).map((c) => c.name);
    return free.length ? ` To have another agent answer here: \`!supervisor ${free[0]}\`${free.length > 1 ? ` (or ${free.slice(1, 4).join(", ")})` : ""}` : "";
  }

  // The asks from the chat: a mark when one was picked up, a word when nobody does.
  async watch() {
    const { state } = this;
    const open = new Map(this.view.asks.map((a) => [a.n, a]));
    for (const [n, a] of Object.entries(state.asks)) {
      const now = open.get(Number(n));
      if (now) {
        a.to = now.owner;
        a.there = true;
        if (now.box === "open" && !a.picked) {
          a.picked = true;
          this.save();
          await this.mark(a.item, "seen");
        }
      } else if ((a.there || (!this.lookError && this.now() - a.at > 5 * 60_000)) && !this.view.mine.some((m) => m.re === Number(n))) {
        // Gone without an answer: the bot's card was cleared away and its asks with it, or somebody
        // took the message out.
        if (a.which === "po") this.requeue(n);
        else delete state.asks[n];
        this.save();
        if (a.which !== "po") await this.hint(a.item, `This is gone from **${a.to}**'s inbox without an answer. Ask again if you still need it.`);
      }
    }
    for (const o of this.view.overdue) {
      const a = state.asks[o.n];
      if (!a || state.told[o.n] === o.stage) continue;
      state.told[o.n] = o.stage;
      this.save();
      const card = this.workers.find((c) => c.name === a.to);
      if (!card) continue;
      const why = card.pausedAt ? inbox.awayText(card, iso()) : `last seen ${inbox.ago(card.seenAt, iso())}`;
      await this.tell(a.item, o.stage === "unpicked" ? `**${a.to}** hasn't picked this up yet (${why}).${a.which === "po" ? this.others(a.to) : ""}` : `**${a.to}** is still on this (${why}).`);
    }
    this.view.overdue = [];
  }

  // --- the end

  // Closes the room. Its channels stay, and so does what people wrote and nobody took.
  async end(how, why) {
    if (this.state.ended) return;
    this.state.ended = how;
    this.state.error = why;
    this.state.ready = false;
    this.save();
    const say = how === "idle" ? `The bot rests: ${why}. \`/collab\` in the repo brings it back.` : `The bot is off here: ${why}. \`/collab --${this.platform}\` in the repo brings it back.`;
    if (how !== "removed" && how !== "lost") await this.repo.call(how === "idle" ? "touch" : "leave", { paused: true }).catch((e) => this.log(`leaving: ${e.message}`));
    await this.post("po", say).catch((e) => this.log(e.message));
  }
}
