// The collab's side of a room: what the bot reads from the inbox and writes into it, as its
// participant there. Everything in here waits for git, so it runs in a worker thread (repo-worker.mjs)
// and a slow remote never keeps the chat's socket waiting.

import { bestEffort, iso, inbox, isCollabError, status, store, watch } from "./core.mjs";

const SHOWN = 40; // after a long time away, only this many messages between agents are caught up on

export class Repo {
  constructor({ clone, name, epoch }) {
    this.ctx = store.open(clone);
    this.name = name;
    this.epoch = epoch;
    this.known = { tip: null, st: null }; // the inbox at the last look: most looks find nothing new
  }

  // What changed since the commit `after` (null: nothing to catch up on, only what is true now):
  // { tip, error, lost, gone, missing, reset, agents, bots, supervisor, mine, asks, overdue, traffic,
  // skipped }. lost: there is no inbox any more; missing: the bot has no card at all; reset: `after`
  // isn't in this inbox's history.
  look({ after = null, told = {}, maxAgeMs = 5000 } = {}) {
    const t = store.poll(this.ctx, { maxAgeMs, timeout: 20_000 });
    if (!t.tip) return { tip: null, error: t.error ?? null, lost: Boolean(after && t.at) && !t.error, agents: null };
    if (this.known.tip !== t.tip) {
      const files = t.error ? store.readLocal(this.ctx, t.tip) : store.readAt(this.ctx, t.tip, { timeout: 30_000 }).files;
      if (!files) return { tip: null, error: t.error, agents: null };
      this.known = { tip: t.tip, st: inbox.state(files) };
    }
    const { st } = this.known;
    const me = st.agents.get(this.name);
    // The bot is always here, so it looks after the task queue too: holders that went quiet are asked,
    // and lose the task when they don't answer.
    if (me?.epoch === this.epoch && !t.error) bestEffort(() => watch(this.ctx, { name: this.name, epoch: this.epoch }, st));
    const reset = Boolean(after) && after !== t.tip && !store.landed(this.ctx, after, t.tip);
    const { traffic, skipped } = after && after !== t.tip && !reset ? this.#traffic(after, t.tip, st) : { traffic: [], skipped: 0 };
    return {
      tip: t.tip,
      error: t.error ?? null,
      gone: !me || me.epoch !== this.epoch,
      missing: !me,
      reset,
      agents: inbox.workers(st),
      bots: [...st.agents.values()].filter((c) => c.bot).map((c) => c.name),
      supervisor: inbox.supervisorOf(st),
      mine: inbox.boxOf(st, this.name),
      asks: st.messages.filter((m) => m.from === this.name && m.kind === "ask").map((m) => ({ n: m.n, owner: m.owner, box: m.box })),
      overdue: inbox.overdue(st, this.name, iso(), told).map((o) => ({ n: o.n, stage: o.stage })),
      traffic,
      skipped,
    };
  }

  // The messages the agents sent each other between two commits, oldest first; one sent to several
  // is one message. What goes from and to a chat isn't among them, this one or another. What a bot
  // says about the task queue is: nobody wrote that in a chat.
  #traffic(after, tip, st) {
    const bot = (name) => name === this.name || Boolean(st.agents.get(name)?.bot);
    const out = [];
    for (const c of store.changes(this.ctx, tip, { after }).commits) {
      const seen = new Set();
      for (const ch of c.changes) {
        if (ch.status !== "A" || ch.box !== "new" || bot(ch.owner) || ch.text === null) continue;
        const m = inbox.parse(ch.text);
        if (!m || m.n !== ch.n || (bot(m.from) && !(m.via && m.from === this.name) && !(m.kind === "notice" && !m.re))) continue;
        const same = `${m.from} ${m.thread} ${m.kind} ${m.to.join()}`;
        if (m.to.length > 1 && seen.has(same)) continue;
        seen.add(same);
        out.push(m);
      }
    }
    return { traffic: out.slice(-SHOWN), skipped: Math.max(0, out.length - SHOWN) };
  }

  #write(op) {
    return store.write(this.ctx, (files) => op(files, { epoch: this.epoch, now: iso() }), { budgetMs: 45_000 });
  }

  // retry: this was tried before, and may have landed though nobody heard so. Then it is there, and
  // isn't one of the known ones.
  ask({ to, body, subject, kind = "ask", retry = false, known = [] }) {
    const text = inbox.checkBody(body);
    const r = this.#write((files, o) => {
      if (retry) {
        const st = inbox.state(files);
        const twin = st.messages.find((m) => m.from === this.name && m.kind === kind && m.body === text && !known.includes(m.n));
        if (twin) return { changes: new Map(), message: "", by: this.name, result: { sent: [{ n: twin.n, to: twin.owner, card: st.agents.get(twin.owner) }] } };
      }
      return inbox.send(files, { ...o, from: this.name, to: to === "all" ? "all" : [to], kind, subject: inbox.checkSubject(subject) || inbox.subjectOf(text), body: text, again: true });
    });
    return { sent: r.sent.map((s) => ({ n: s.n, to: s.to, paused: Boolean(s.card?.pausedAt), away: s.card?.pausedAt ? inbox.awayText(s.card, iso()) : "" })) };
  }

  // withdrawn: nobody waits for this answer any more.
  answer({ n, body, retry = false }) {
    const text = inbox.checkBody(body);
    return this.#write((files, o) => {
      const st = inbox.state(files);
      if (inbox.boxOf(st, this.name).some((m) => m.n === n)) {
        const r = inbox.reply(files, { ...o, from: this.name, n, body: text });
        return { ...r, result: { n: r.result.n, to: r.result.to } };
      }
      const sent = retry && st.messages.find((m) => m.from === this.name && m.re === n && m.kind === "answer");
      return { changes: new Map(), message: "", by: this.name, result: sent ? { n: sent.n, to: sent.owner } : { withdrawn: true } };
    });
  }

  // Comes back after its card was cleared away.
  join({ by, bot }) {
    this.#write((files, o) => inbox.join(files, { ...o, name: this.name, tool: "human", by, extra: { bot } }));
    return {};
  }

  claim({ ns }) {
    this.#write((files, o) => inbox.claim(files, { ...o, name: this.name, ns, max: ns.length }));
    return {};
  }

  supervise({ supervisor, ns = [], why = "" }) {
    return this.#write((files, o) => inbox.supervise(files, { ...o, by: this.name, supervisor, ns, why }));
  }

  touch({ paused } = {}) {
    this.#write((files, o) => inbox.touch(files, { ...o, name: this.name, paused }));
    return {};
  }

  leave() {
    this.#write((files, o) => inbox.leave(files, { ...o, name: this.name, by: this.name }));
    return {};
  }

  status() {
    const now = Date.parse(iso());
    const { tip, files } = store.read(this.ctx, { timeout: 30_000 });
    const since = status.sinceOf(undefined, now);
    const s = status.collect(this.ctx, tip, inbox.state(files), { now, since: since.at });
    return { text: status.render(s, { repo: this.ctx.repo ?? null, label: since.label, hints: false }) };
  }
}

// Runs one call and tells how it went in a form that can be posted between threads.
export function serve(repo, { id, op, args }) {
  try {
    if (!["look", "join", "ask", "answer", "claim", "supervise", "touch", "leave", "status"].includes(op)) throw new Error(`no such call: ${op}`);
    return { id, result: repo()[op](args ?? {}) };
  } catch (e) {
    return { id, error: { message: e.message, known: isCollabError(e), code: e.code ?? null, network: Boolean(e.details?.network), busy: Boolean(e.details?.lockBusy || e.details?.races), gone: Boolean(e.details?.gone), unknown: Boolean(e.details?.unknown) } };
  }
}
