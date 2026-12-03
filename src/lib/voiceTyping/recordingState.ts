//! Two small registries every module that touches dictation recordings shares,
//! kept apart so that the history (which deletes) and the host and
//! audioStore (which record, retry and tidy) can all read them without
//! importing each other.
//!
//! - In flight: recordings a dictation, a delivery or a retry is still
//!   using. Clearing the history skips them, and the housekeeping never takes
//!   them for orphans.
//! - Tombstones: recordings the user deleted. A delete removes the file
//!   before the history line, but a file the OS refused to remove (or a quit
//!   between the two steps) would otherwise read as a dictation the app never
//!   finished, and come back in the history as 「未完成」. The housekeeping
//!   deletes a tombstoned recording instead of recovering it. Kept in
//!   localStorage (same origin as every window), bounded, and pruned once the
//!   file is confirmed gone.

/** Recordings in use right now (this window). */
export const inFlightRecordings = new Set<string>();

const TOMBSTONES_KEY = "parley:voice-audio-tombstones";
/** A tombstone older than this is dropped whether or not it was confirmed. */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** More tombstones than this and the oldest go. */
export const MAX_TOMBSTONES = 1000;

/** The storage tombstones live in, injectable for tests. */
export interface TombstoneStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): TombstoneStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

type Tombstones = Record<string, number>;

function read(s: TombstoneStore | null): Tombstones {
  try {
    const v = JSON.parse(s?.getItem(TOMBSTONES_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Tombstones) : {};
  } catch {
    return {};
  }
}

function write(s: TombstoneStore | null, t: Tombstones, now: number): void {
  const kept = Object.entries(t)
    .filter(([, at]) => typeof at === "number" && now - at < TOMBSTONE_TTL_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TOMBSTONES);
  s?.setItem(TOMBSTONES_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Remember that the user deleted these recordings. */
export function addTombstones(
  ids: readonly string[],
  now: number = Date.now(),
  s: TombstoneStore | null = defaultStore(),
): void {
  if (!ids.length) return;
  const t = read(s);
  for (const id of ids) t[id] = now;
  write(s, t, now);
}

/** The recordings the user deleted (recently enough to remember). */
export function tombstones(
  now: number = Date.now(),
  s: TombstoneStore | null = defaultStore(),
): Set<string> {
  return new Set(
    Object.entries(read(s))
      .filter(([, at]) => now - at < TOMBSTONE_TTL_MS)
      .map(([id]) => id),
  );
}

/** These tombstoned recordings are confirmed gone: forget them. */
export function clearTombstones(
  ids: readonly string[],
  now: number = Date.now(),
  s: TombstoneStore | null = defaultStore(),
): void {
  if (!ids.length) return;
  const t = read(s);
  for (const id of ids) delete t[id];
  write(s, t, now);
}
