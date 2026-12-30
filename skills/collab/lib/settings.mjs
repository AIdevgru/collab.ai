// What holds for a whole collab, on every machine: settings.json in the inbox. It is there once
// something was set; until then, and for whatever isn't in it, the defaults count.
//
//   tasks   { quietHours, answerHours }: when a quiet holder of a task is asked (tasks.mjs)
//   chat    { <platform>: { server, bots, po } }: the channels this repo has there (bots/). server is
//           an id, and bots and po are { id, name }; po has picked: true when it isn't only for this

export const SETTINGS = "settings.json";

// Anyone who can push can write it, so whoever reads a part checks what is in it.
export function readSettings(files) {
  try {
    const all = JSON.parse(files.get(SETTINGS) ?? "{}");
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {}; // whatever it is, it isn't settings
  }
}

// The file with one part set anew. What newer versions of collab keep in it stays.
export const withSetting = (files, name, value) => `${JSON.stringify({ ...readSettings(files), [name]: value }, null, 2)}\n`;
