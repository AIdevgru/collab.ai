// Picking the channel where people talk with the supervisor, from the ones the bot sees. A channel is
// { id, name, hidden, people }: hidden, when it is private; people, how many are in it, or null.

import { inbox } from "./core.mjs";
import { slug } from "./rules.mjs";

const { line1 } = inbox;
const SHOWN = 25; // more than that is no list to choose from: a name finds the others

const bare = (s) => String(s).trim().replace(/^#/, "").toLowerCase();

// The channels that are called that, with or without #; an id names one of several with one name.
export function named(all, asked) {
  const byId = all.filter((c) => c.id === String(asked).trim());
  return byId.length ? byId : all.filter((c) => bare(c.name) === bare(asked));
}

// The ones with that in their name, else the ones that share a word with it.
export function near(all, asked) {
  const q = bare(asked);
  const has = q ? all.filter((c) => bare(c.name).includes(q)) : [];
  if (has.length) return has;
  const words = q.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2);
  return all.filter((c) => words.some((w) => bare(c.name).includes(w)));
}

// The likeliest first: those with the repo's name in them.
export function sorted(all, base) {
  const mine = (c) => (base && slug(c.name, 80).includes(base) ? 0 : 1);
  return [...all].sort((a, b) => mine(a) - mine(b) || a.name.localeCompare(b.name));
}

export function label(c, all = []) {
  const twin = all.filter((x) => bare(x.name) === bare(c.name)).length > 1;
  const more = [twin ? `id ${c.id}` : "", c.hidden ? "private" : "", c.people ? `${c.people} in it` : ""].filter(Boolean);
  return `#${line1(c.name, 80)}${more.length ? ` (${more.join(", ")})` : ""}`;
}

// The list for an agent, which asks its user: { lines, more }.
export const shown = (all) => ({ lines: all.slice(0, SHOWN).map((c) => label(c, all)), more: Math.max(0, all.length - SHOWN) });

// The list for a person in their terminal. first: what stands above it; usual: what stands in it as
// number 1. Returns a channel, or null for the usual one. A number picks, and anything else is looked
// for in the names.
export async function choose(all, { usual, io, first = "" }) {
  let list = all;
  let say = first;
  for (;;) {
    const { lines, more } = shown(list);
    io.out([
      ...(say ? [say] : []), "", `   1. ${usual}`, ...lines.map((l, i) => `  ${String(i + 2).padStart(2)}. ${l}`),
      ...(more ? [`      and ${more} more: type a part of the name`] : []), "",
    ].join("\n"));
    const a = String(await io.askLine("Which one? A number, or a part of a name [1]: ")).trim();
    if (!a) return null;
    const n = /^\d{1,3}$/.test(a) ? Number(a) : 0;
    if (n === 1) return null;
    if (n > 1 && n - 2 < lines.length) return list[n - 2];
    const hits = named(all, a);
    if (hits.length === 1) return hits[0];
    const found = hits.length ? hits : near(all, a);
    list = found.length ? found : all;
    say = found.length ? `With "${line1(a, 40)}" in the name:` : `The bot sees no channel like "${line1(a, 40)}". These are there:`;
  }
}
