// Text from the ref, made safe to print, and the form its files have: a head of "key: JSON" lines
// between two "---", then the text. Anyone who can push can write these files.

import { normText } from "./git.mjs";

// Control characters (colors, cursor moves, bells) and the invisible ones that reorder or hide text,
// as code point ranges: newline and tab stay.
const HIDDEN = [[0, 8], [0xb, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0xe0000, 0xe007f]];
const CONTROL = new RegExp(`[${HIDDEN.map((r) => r.map((c) => String.raw`\u{` + c.toString(16) + "}").join("-")).join("")}]`, "gu");
export const clean = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(CONTROL, "");
export const line1 = (s, max = 120) => {
  const t = clean(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// Only what collab writes itself. Date.parse takes far more, such as any text in parentheses.
const DATE_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
export const isDate = (v) => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));

export function pack(keys, m) {
  const head = keys.filter((k) => m[k] !== undefined && m[k] !== null).map((k) => `${k}: ${JSON.stringify(m[k])}`);
  return normText(`---\n${head.join("\n")}\n---\n${m.body}`);
}

// { ...the keys that are there, body }, not checked yet, or null when it has another form.
export function unpack(keys, text) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text ?? "");
  if (!m) return null;
  const out = { body: normText(m[2]).slice(0, -1) };
  for (const line of m[1].split("\n")) {
    const at = line.indexOf(": ");
    const key = line.slice(0, at);
    if (at < 0 || !keys.includes(key)) continue;
    try {
      out[key] = JSON.parse(line.slice(at + 2));
    } catch {
      return null;
    }
  }
  return out;
}
