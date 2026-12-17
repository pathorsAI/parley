// Incremental transcript mirroring between the main window (sender) and the
// meeting window (receiver). Pure functions only; meetingWindow.ts owns the
// events and the stores.
//
// Re-sending the whole transcript on every partial token made each mirror
// cost grow with the meeting's length. Instead the sender remembers the list
// it last sent and sends only what changed since: the segments that were added
// or replaced (by id, compared by object identity — the live store never
// mutates a segment in place) and the ids that disappeared (echo drops, a
// wholesale setSegments). Every message carries a sequence number; a receiver
// that sees a gap asks for a full list instead of applying out of order.
//
// Ordering: a delta's upserts land in place when the id is known and are
// appended otherwise, removals drop out in place. When that would not
// reproduce the sender's order (a re-identified line in the middle, a
// reordering setSegments), the delta also carries the full id order — ids
// only, never the segments themselves.

import type { TranscriptSegment } from "../types";

export type SegmentSync =
  | {
      kind: "full";
      /** Sender instance + meeting: a new one starts a fresh sequence. */
      epoch: string;
      seq: number;
      segments: TranscriptSegment[];
    }
  | {
      kind: "delta";
      epoch: string;
      seq: number;
      /** Added or replaced segments, in the sender's order. */
      upserts: TranscriptSegment[];
      /** Ids no longer in the list. */
      removed: string[];
      /** The complete id order, only when in-place/append would get it wrong. */
      order?: string[];
    };

export interface SegmentSender {
  epoch: string | null;
  /** Sequence number of the last message produced (-1: none yet). */
  seq: number;
  /** The list as of the last message; null forces a full list next time. */
  sent: readonly TranscriptSegment[] | null;
}

export const initialSender = (): SegmentSender => ({ epoch: null, seq: -1, sent: null });

/**
 * The next message for `current`, or null when the receiver already has it.
 * A full list goes out when `forceFull` (the receiver said hello or reported a
 * gap), on a new epoch (a new meeting) or before anything was sent.
 */
export function encodeSegments(
  state: SegmentSender,
  epoch: string,
  current: readonly TranscriptSegment[],
  forceFull = false,
): { state: SegmentSender; message: SegmentSync | null } {
  const seq = state.seq + 1;
  if (forceFull || state.sent === null || state.epoch !== epoch) {
    return {
      state: { epoch, seq, sent: current },
      message: { kind: "full", epoch, seq, segments: current.slice() },
    };
  }
  const prev = state.sent;
  if (prev === current) return { state, message: null };

  const diff = diffSegments(prev, current);
  // Ids are unique in the live store (upsertSegment keys on them); should that
  // ever break, a delta keyed by id could not describe the list.
  if (!diff) return encodeSegments(state, epoch, current, true);
  const { upserts, removed, inOrder } = diff;
  if (upserts.length === 0 && removed.length === 0 && inOrder) {
    return { state: { ...state, sent: current }, message: null };
  }
  const message: SegmentSync = { kind: "delta", epoch, seq, upserts, removed };
  if (!inOrder) message.order = current.map((s) => s.id);
  return { state: { epoch, seq, sent: current }, message };
}

/**
 * What changed from `prev` to `current`: the segments that are new or a
 * different object, the ids that went away, and whether applying those two in
 * place (updates where they are, new ones appended) lands on `current`'s
 * order. Null when `current` has a duplicate id.
 */
function diffSegments(
  prev: readonly TranscriptSegment[],
  current: readonly TranscriptSegment[],
): { upserts: TranscriptSegment[]; removed: string[]; inOrder: boolean } | null {
  const prevById = new Map(prev.map((s) => [s.id, s] as const));
  const currentIds = new Set(current.map((s) => s.id));
  if (currentIds.size !== current.length) return null;
  const upserts = current.filter((s) => prevById.get(s.id) !== s);
  const kept = prev.filter((s) => currentIds.has(s.id)).map((s) => s.id);
  const removed = prev.filter((s) => !currentIds.has(s.id)).map((s) => s.id);
  // The order the receiver would arrive at without help.
  const expected = kept.concat(upserts.filter((s) => !prevById.has(s.id)).map((s) => s.id));
  const inOrder = expected.length === current.length && expected.every((id, i) => current[i].id === id);
  return { upserts, removed, inOrder };
}

/** Where the sender's sequence stands, sent with every push (even one with no
 *  transcript change) so a lost LAST delta is noticed without waiting for the
 *  next line. */
export interface SegmentHead {
  epoch: string;
  seq: number;
}

export const headOf = (state: SegmentSender): SegmentHead | null =>
  state.epoch === null ? null : { epoch: state.epoch, seq: state.seq };

export interface SegmentReceiver {
  epoch: string | null;
  /** Sequence number of the last message applied (-1: none yet). */
  seq: number;
  segments: TranscriptSegment[];
}

export const initialReceiver = (): SegmentReceiver => ({ epoch: null, seq: -1, segments: [] });

/** True when the receiver has not applied everything up to `head`. */
export function isBehind(state: SegmentReceiver, head: SegmentHead): boolean {
  return head.epoch !== state.epoch || head.seq > state.seq;
}

export type ApplyResult =
  | { ok: true; state: SegmentReceiver; changed: boolean }
  /** Out of sequence (or unusable): keep the current list and ask for a full one. */
  | { ok: false; resync: true };

function sameSegment(a: TranscriptSegment, b: TranscriptSegment): boolean {
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.isFinal === b.isFinal &&
    a.source === b.source &&
    a.speaker === b.speaker &&
    a.startMs === b.startMs &&
    a.endMs === b.endMs
  );
}

/** `incoming`, or the object already held for it when nothing differs. */
function keep(existing: TranscriptSegment | undefined, incoming: TranscriptSegment): TranscriptSegment {
  return existing && sameSegment(existing, incoming) ? existing : incoming;
}

/** The receiver after a message that left it holding `segments`. */
function settle(state: SegmentReceiver, message: SegmentSync, segments: TranscriptSegment[]): ApplyResult {
  const changed = segments.length !== state.segments.length || segments.some((s, i) => s !== state.segments[i]);
  return {
    ok: true,
    state: { epoch: message.epoch, seq: message.seq, segments: changed ? segments : state.segments },
    changed,
  };
}

/** `held` with the delta's removals taken out and its upserts put in place or appended. */
function mergeDelta(
  held: readonly TranscriptSegment[],
  upserts: readonly TranscriptSegment[],
  removedIds: readonly string[],
): TranscriptSegment[] {
  const removed = new Set(removedIds);
  const next = held.filter((s) => !removed.has(s.id));
  const index = new Map(next.map((s, i) => [s.id, i] as const));
  for (const s of upserts) {
    const at = index.get(s.id);
    if (at === undefined) {
      index.set(s.id, next.length);
      next.push(s);
    } else {
      next[at] = keep(next[at], s);
    }
  }
  return next;
}

/** `segments` in the order of `order`, or null when the two do not name the same set. */
function reorder(segments: readonly TranscriptSegment[], order: readonly string[]): TranscriptSegment[] | null {
  if (order.length !== segments.length) return null;
  const byId = new Map(segments.map((s) => [s.id, s] as const));
  const ordered: TranscriptSegment[] = [];
  for (const id of order) {
    const s = byId.get(id);
    if (!s) return null;
    ordered.push(s);
  }
  return ordered;
}

/**
 * Apply one message. Unchanged segments keep their object identity, so the
 * transcript only re-renders the lines that changed.
 */
export function applySegmentSync(state: SegmentReceiver, message: SegmentSync): ApplyResult {
  if (message.kind === "full") {
    // A full list from the same sender and meeting older than what we hold
    // arrived late: what we have is newer.
    if (message.epoch === state.epoch && message.seq <= state.seq) return { ok: true, state, changed: false };
    // Live ids repeat across meetings ("mix-0", …): never reuse across epochs.
    if (message.epoch !== state.epoch) return settle(state, message, message.segments.slice());
    const byId = new Map(state.segments.map((s) => [s.id, s] as const));
    return settle(state, message, message.segments.map((s) => keep(byId.get(s.id), s)));
  }

  if (message.epoch !== state.epoch || message.seq !== state.seq + 1) return { ok: false, resync: true };
  const merged = mergeDelta(state.segments, message.upserts, message.removed);
  const segments = message.order ? reorder(merged, message.order) : merged;
  if (!segments) return { ok: false, resync: true };
  return settle(state, message, segments);
}
