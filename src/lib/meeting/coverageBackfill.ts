// Coverage backfill for live meetings (#728), the desktop twin of iOS's
// `TranscriptCoverage` + `MeetingUploader` backfill queue (#363) and Android's
// `TranscriptBackfiller`.
//
// A live transcript can come out much shorter than the recording: the relay
// dropped and could not come back, the session was refused, the app was quit
// or crashed mid-meeting (a recovered recording has no transcript at all). The
// recording is still whole on disk, so once a meeting is saved its transcript
// coverage is measured, and when it falls short — one gap of 30 s or more, or
// gaps adding up to 10 % of the recording, iOS's `BackfillPolicy.standard` —
// the stretches the live transcript missed are filled in.
//
// Gap-only (pathorsAI/parley-internal#109): sending the whole file billed a
// recording a second time even when the live transcript had nearly all of it.
// Now only the uncovered ranges (`planGapRanges`) are cut out of the recording
// into one file (`extract_audio_ranges`), sent through the hosted batch lane as
// one job, mapped back to recording time through the cut's piece table and
// merged in next to the live lines, which stay untouched. A recording with no
// live transcript at all is one gap from start to end, and still goes through
// whole and replaces the transcript, as does a recording whose cut fails. The
// replay screen's 重新轉錄 button stays whole-file.
//
// Hosted (Parley Cloud) only: a BYOK user's batch provider bills their own key,
// and that is theirs to start (the re-transcribe button). The hosted batch
// ceiling is six hours; audio to send over 5 h 50 min is skipped with a log line.
//
// The queue lives in localStorage so a backfill owed when Parley quits is run
// on the next launch. Each recording gets a few tries, then is dropped: a
// transcript that stays short is still the user's to fix by hand.

import { log } from "../log";
import { useStore, hasSpokenSegment } from "../store";
import { cloudToken } from "../cloud/client";
import { isTauri } from "../tauriEvents";
import type { TranscriptSegment } from "../types";

/** iOS `TranscriptCoverage.BackfillPolicy.standard`. */
export const BACKFILL_LONGEST_GAP_MS = 30_000;
export const BACKFILL_GAP_FRACTION = 0.1;
/** Hosted batch jobs stop at six hours; leave room for the measuring slack. */
export const BACKFILL_MAX_DURATION_MS = (5 * 60 + 50) * 60_000;
/** Tries per recording before it is left to the re-transcribe button. */
export const BACKFILL_MAX_ATTEMPTS = 3;
/** Gaps shorter than this are ordinary pauses between lines, not missed audio. */
export const GAP_MIN_MS = 5_000;
/** Each kept gap is widened by this on both sides, so a word cut at the edge
 *  of the live transcript is heard whole. */
export const GAP_PAD_MS = 1_500;
/** Padded gaps closer than this are sent as one range. */
export const GAP_JOIN_MS = 2_000;

export interface Span {
  startMs: number;
  endMs: number;
}

export interface CoverageReport {
  totalMs: number;
  covered: Span[];
  gaps: Span[];
  gapMs: number;
  longestGapMs: number;
}

const spanMs = (s: Span) => s.endMs - s.startMs;

/** Overlapping or touching spans folded into one, in order. */
function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans.filter((s) => spanMs(s) > 0).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.startMs <= last.endMs) last.endMs = Math.max(last.endMs, span.endMs);
    else merged.push({ ...span });
  }
  return merged;
}

/** What of [0, totalMs) the merged `covered` spans leave out. */
function complement(covered: Span[], totalMs: number): Span[] {
  const gaps: Span[] = [];
  let cursor = 0;
  for (const span of covered) {
    if (span.startMs > cursor) gaps.push({ startMs: cursor, endMs: span.startMs });
    cursor = Math.max(cursor, span.endMs);
  }
  if (cursor < totalMs) gaps.push({ startMs: cursor, endMs: totalMs });
  return gaps;
}

/**
 * How much of a `totalMs` recording its final segments cover (iOS
 * `TranscriptCoverage.report`): tentative lines and the live tail don't count,
 * and segments are clipped to the recording.
 */
export function coverageReport(segments: readonly TranscriptSegment[], totalMs: number): CoverageReport {
  const total = Math.max(0, totalMs);
  const spans = segments
    .filter((s) => s.isFinal && !s.id.endsWith("-tail"))
    .map((s) => ({ startMs: Math.min(Math.max(0, s.startMs), total), endMs: Math.min(s.endMs, total) }))
    .filter((s) => s.endMs > s.startMs);
  const covered = mergeSpans(spans);
  const gaps = total > 0 ? complement(covered, total) : [];
  const gapMs = gaps.reduce((n, g) => n + spanMs(g), 0);
  const longestGapMs = gaps.reduce((n, g) => Math.max(n, spanMs(g)), 0);
  return { totalMs: total, covered, gaps, gapMs, longestGapMs };
}

/** iOS `Report.needsBackfill(policy: .standard)`. */
export function needsBackfill(report: CoverageReport): boolean {
  if (report.totalMs <= 0) return false;
  if (report.longestGapMs >= BACKFILL_LONGEST_GAP_MS) return true;
  return report.gapMs >= report.totalMs * BACKFILL_GAP_FRACTION;
}

/**
 * The ranges of the recording to re-transcribe (pathorsAI/parley-internal#109):
 * the report's gaps of at least {@link GAP_MIN_MS}, padded by
 * {@link GAP_PAD_MS} and clamped to the recording, with spans closer than
 * {@link GAP_JOIN_MS} joined. Ordered, non-overlapping. Pure.
 */
export function planGapRanges(report: Pick<CoverageReport, "gaps" | "totalMs">): Span[] {
  const total = report.totalMs;
  const padded = report.gaps
    .filter((g) => spanMs(g) >= GAP_MIN_MS)
    .map((g) => ({ startMs: Math.max(0, g.startMs - GAP_PAD_MS), endMs: Math.min(total, g.endMs + GAP_PAD_MS) }))
    .filter((g) => spanMs(g) > 0)
    .sort((a, b) => a.startMs - b.startMs);
  const joined: Span[] = [];
  for (const span of padded) {
    const last = joined[joined.length - 1];
    if (last && span.startMs - last.endMs < GAP_JOIN_MS) last.endMs = Math.max(last.endMs, span.endMs);
    else joined.push({ ...span });
  }
  return joined;
}

export type BackfillPlan =
  | { kind: "none" }
  | { kind: "whole"; report: CoverageReport }
  | { kind: "gaps"; report: CoverageReport; ranges: Span[] }
  | { kind: "too-long"; report: CoverageReport };

/** What to do about one saved recording's transcript. Pure. */
export function planBackfill(entry: { segments: readonly TranscriptSegment[]; durationMs: number }): BackfillPlan {
  const report = coverageReport(entry.segments, entry.durationMs);
  if (!needsBackfill(report)) return { kind: "none" };
  const ranges = planGapRanges(report);
  if (ranges.length === 0) return { kind: "none" };
  // One span over the whole recording: nothing to merge with and nothing to cut.
  if (ranges.length === 1 && ranges[0].startMs <= 0 && ranges[0].endMs >= report.totalMs) {
    return report.totalMs > BACKFILL_MAX_DURATION_MS ? { kind: "too-long", report } : { kind: "whole", report };
  }
  const sendMs = ranges.reduce((n, r) => n + spanMs(r), 0);
  if (sendMs > BACKFILL_MAX_DURATION_MS) return { kind: "too-long", report };
  return { kind: "gaps", report, ranges };
}

/** One run of source audio in a gap slice (`extract_audio_ranges`). */
export interface SlicePiece {
  srcStartMs: number;
  outStartMs: number;
  durationMs: number;
}

/**
 * The batch transcript of a gap slice, moved back to recording time through
 * the slice's `pieces`. A line that runs across a splice is cut at the end of
 * its own piece. Speaker 0 (unknown): the batch diarization numbers voices
 * afresh, and its speaker 1 is not the live transcript's, so putting a live
 * speaker's name on it would be worse than none. Pure.
 */
export function mapSliceSegments(
  segments: readonly TranscriptSegment[],
  pieces: readonly SlicePiece[],
  totalMs: number,
): TranscriptSegment[] {
  if (pieces.length === 0) return [];
  const clamp = (ms: number) => Math.min(Math.max(0, ms), totalMs);
  const out: TranscriptSegment[] = [];
  segments.forEach((seg, index) => {
    if (!seg.isFinal || !seg.text.trim()) return;
    let piece = pieces[0];
    for (const p of pieces) if (p.outStartMs <= seg.startMs) piece = p;
    const startMs = clamp(piece.srcStartMs + (seg.startMs - piece.outStartMs));
    const endMs = clamp(piece.srcStartMs + Math.min(seg.endMs - piece.outStartMs, piece.durationMs));
    if (endMs <= startMs) return;
    out.push({
      id: `gapfill-${Math.round(startMs)}-${index}`,
      source: seg.source,
      speaker: 0,
      text: seg.text,
      isFinal: true,
      startMs,
      endMs,
    });
  });
  return out;
}

/**
 * The live transcript with the gap lines added: every live segment as it was,
 * plus each mapped line less than half of which the live transcript already
 * covers (the padding re-hears the edges of live lines), sorted by start.
 * `added` counts the gap lines that made it. Pure.
 */
export function mergeGapSegments(
  live: readonly TranscriptSegment[],
  mapped: readonly TranscriptSegment[],
): { segments: TranscriptSegment[]; added: number } {
  const covered = mergeSpans(
    live.filter((s) => s.isFinal && !s.id.endsWith("-tail")).map((s) => ({ startMs: s.startMs, endMs: s.endMs })),
  );
  const overlapMs = (s: Span) =>
    covered.reduce((n, c) => n + Math.max(0, Math.min(s.endMs, c.endMs) - Math.max(s.startMs, c.startMs)), 0);
  const kept = mapped.filter((s) => overlapMs(s) * 2 < spanMs(s));
  const segments = [...live, ...kept].sort((a, b) => a.startMs - b.startMs);
  return { segments, added: kept.length };
}

/** Covered milliseconds of a transcript over a `totalMs` recording. */
export function coveredMs(segments: readonly TranscriptSegment[], totalMs: number): number {
  const r = coverageReport(segments, totalMs);
  return r.totalMs - r.gapMs;
}

// ── Queue ───────────────────────────────────────────────────────────────────

const QUEUE_KEY = "parley.coverageBackfill.v1";

type Queue = Record<string, { attempts: number }>;

function readQueue(): Queue {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "{}") as Queue;
  } catch {
    return {};
  }
}

function writeQueue(q: Queue): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  } catch {
    /* storage full / unavailable: the backfill is best-effort */
  }
}

/** Ids waiting for a backfill, oldest first. */
export function pendingBackfills(): string[] {
  return Object.keys(readQueue());
}

function dropFromQueue(id: string): void {
  const q = readQueue();
  delete q[id];
  writeQueue(q);
}

/** Count a failed try; true while the recording has tries left. */
function countAttempt(id: string): boolean {
  const q = readQueue();
  const attempts = (q[id]?.attempts ?? 0) + 1;
  if (attempts >= BACKFILL_MAX_ATTEMPTS) {
    delete q[id];
    writeQueue(q);
    return false;
  }
  q[id] = { attempts };
  writeQueue(q);
  return true;
}

/** Whether a backfill can run now: hosted transcription, signed in. */
function hostedReady(): "ready" | "not-hosted" | "signed-out" {
  if (useStore.getState().settings.transcriptionProvider !== "parley") return "not-hosted";
  return cloudToken() ? "ready" : "signed-out";
}

/** What one try did. */
type Outcome = "done" | "retry" | "wait";

/** Resolve once the post-save speaker correction is no longer rewriting `id`
 *  (it folds labels onto the segments it read, so a backfill landing mid-way
 *  would be overwritten), or after `maxMs`. */
async function afterSpeakerCorrection(id: string, maxMs = 15 * 60_000): Promise<void> {
  const until = Date.now() + maxMs;
  while (useStore.getState().postSaveDiarizingId === id && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Backfill one recording now. */
async function backfillOne(id: string): Promise<Outcome> {
  const gate = hostedReady();
  if (gate === "signed-out") return "wait";
  if (gate === "not-hosted") {
    log.info("backfill: not hosted transcription, leaving the transcript as is", { id });
    return "done";
  }
  const ipc = await import("../ipc/commands");
  const { meta, audioPath } = await ipc.readHistoryEntry({ id });
  const entry = meta as unknown as { segments?: TranscriptSegment[]; durationMs?: number };
  const segments = entry.segments ?? [];
  const plan = planBackfill({ segments, durationMs: entry.durationMs ?? 0 });
  if (plan.kind === "none" || !audioPath) return "done";
  const { totalMs, gapMs, longestGapMs } = plan.report;
  if (plan.kind === "too-long") {
    log.warn("backfill: audio to send is past the batch ceiling, skipped", { id, totalMs, gapMs });
    return "done";
  }
  if (plan.kind === "gaps") {
    const slice = await ipc.extractAudioRanges({ path: audioPath, ranges: plan.ranges.map(toIpcRange) }).catch(
      (e: unknown) => {
        log.warn("backfill: could not cut the gaps out, re-transcribing the whole file", { id, error: String(e) });
        return null;
      },
    );
    if (slice) {
      log.info("backfill: transcript misses parts of the recording, transcribing the gaps", {
        id,
        totalMs,
        gapMs,
        ranges: plan.ranges.length,
        sendMs: slice.pieces.reduce((n, p) => n + p.durationMs, 0),
      });
      return fillGaps(id, slice, totalMs);
    }
  }
  log.info("backfill: transcript covers too little of the recording, re-transcribing", {
    id,
    totalMs,
    gapMs,
    longestGapMs,
  });
  const { transcribeRecording } = await import("../replay/ingest");
  const fresh = await transcribeRecording(useStore.getState().settings, audioPath, { fresh: true });
  const total = Math.max(totalMs, fresh.durationMs || 0);
  if (!hasSpokenSegment(fresh.segments) || coveredMs(fresh.segments, total) <= coveredMs(segments, total)) {
    log.info("backfill: batch transcript is no better, keeping the live one", { id });
    return "done";
  }
  await afterSpeakerCorrection(id);
  await replaceTranscript(id, fresh);
  return "done";
}

/** A planned range as whole milliseconds for the slicer, never narrower. */
const toIpcRange = (r: Span): [number, number] => [Math.floor(r.startMs), Math.ceil(r.endMs)];

/** Transcribe a gap slice and merge what it heard into the saved transcript. */
async function fillGaps(
  id: string,
  slice: { path: string; pieces: SlicePiece[] },
  totalMs: number,
): Promise<Outcome> {
  const ipc = await import("../ipc/commands");
  const { transcribeRecording } = await import("../replay/ingest");
  let fresh: import("../replay/types").ReplaySession;
  try {
    fresh = await transcribeRecording(useStore.getState().settings, slice.path, { fresh: true });
  } finally {
    await ipc.discardUploadParts({ paths: [slice.path] }).catch(() => {});
  }
  // The slice's own length is not the recording's: only the segments are used.
  const mapped = mapSliceSegments(fresh.segments, slice.pieces, totalMs);
  if (mapped.length === 0) {
    log.info("backfill: nothing spoken in the gaps, keeping the live transcript", { id });
    return "done";
  }
  await afterSpeakerCorrection(id);
  const { rewriteEntry } = await import("../history/entryStore");
  let added = 0;
  // Merged into the entry as it is now, read inside its write chain.
  const saved = await rewriteEntry(id, (m) => {
    const merged = mergeGapSegments(m.segments ?? [], mapped);
    added = merged.added;
    return added > 0 ? gapFilledEntry(m, merged.segments) : null;
  });
  if (!saved) {
    log.info("backfill: the gaps added nothing the live transcript lacks", { id });
    return "done";
  }
  log.info("backfill: gaps filled", { id, added, segments: saved.segments.length });
  await afterTranscriptSaved(id);
  return "done";
}

/** The entry with gap lines merged into its transcript; everything else —
 *  duration, speaker names, analysis — stays, since every live line it refers
 *  to is still there. Pure + exported for tests. */
export function gapFilledEntry<E extends { segments: TranscriptSegment[] }>(meta: E, segments: TranscriptSegment[]): E {
  return { ...meta, segments };
}

/** Swap the batch transcript in, the way the re-transcribe button does. */
async function replaceTranscript(id: string, fresh: import("../replay/types").ReplaySession): Promise<void> {
  const { retranscribedEntry } = await import("../replay/retranscribe");
  const { rewriteEntry } = await import("../history/entryStore");
  const saved = await rewriteEntry(id, (m) => retranscribedEntry(m, fresh));
  log.info("backfill: transcript replaced", { id, segments: saved.segments.length, durationMs: saved.durationMs });
  await afterTranscriptSaved(id);
}

/** Tell the app, push the cloud copy and reopen the entry if it is on screen. */
async function afterTranscriptSaved(id: string): Promise<void> {
  const { emitHistoryUpdated } = await import("../history/entryStore");
  const { pushToCloud } = await import("../history/cloudPush");
  await emitHistoryUpdated(id).catch(() => {});
  pushToCloud(id).catch((e) => log.warn("backfill: cloud push failed", { id, error: String(e) }));
  if (useStore.getState().loadedHistoryId === id) {
    const { loadHistoryEntry } = await import("../history/open");
    await loadHistoryEntry(id);
  }
}

/** One try, with its failure counted against the recording's attempts. */
async function tryBackfill(id: string): Promise<void> {
  let outcome: Outcome;
  try {
    outcome = await backfillOne(id);
  } catch (e) {
    log.warn("backfill: failed", { id, error: String(e) });
    outcome = "retry";
  }
  if (outcome === "done") dropFromQueue(id);
  else if (outcome === "retry" && !countAttempt(id)) log.warn("backfill: giving up on this recording", { id });
}

let draining: Promise<void> | null = null;

/** Run every queued backfill, one at a time. Concurrent calls share one run. */
export function drainCoverageBackfills(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  draining ??= (async () => {
    for (const id of pendingBackfills()) await tryBackfill(id);
  })().finally(() => {
    draining = null;
  });
  return draining;
}

/** Queue a just-saved live (or recovered) meeting for a coverage check, then
 *  run the queue in the background. Never throws. */
export function queueCoverageBackfill(id: string): void {
  const q = readQueue();
  if (!q[id]) {
    q[id] = { attempts: 0 };
    writeQueue(q);
  }
  // A drain already running walks the list it read when it started; chain
  // another pass so this id is picked up.
  void (draining ?? Promise.resolve()).then(() => drainCoverageBackfills());
}
