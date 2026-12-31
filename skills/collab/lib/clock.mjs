// All time goes through here so tests can pin it with COLLAB_NOW (an ISO string).

export function now() {
  const pinned = process.env.COLLAB_NOW;
  return pinned ? new Date(pinned) : new Date();
}

export function iso(d = now()) {
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

export const HOUR_MS = 3_600_000;

// The milliseconds of an ISO date string, NaN when it isn't one.
export const ms = (d) => Date.parse(d);
