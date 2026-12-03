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
// replay screen's 重新轉錄 button stays whole-file. Before the cut, the gaps'
// audio level is measured (`measure_audio_levels`) and long silences are left
// out (`refineGapRanges`); gaps that are all silence send nothing at all.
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
  return padAndJoin(
    report.gaps.filter((g) => spanMs(g) >= GAP_MIN_MS),
    report.totalMs,
  );
}

/** `spans` widened by {@link GAP_PAD_MS}, clamped to `[0, totalMs]`, and
 *  joined when closer than {@link GAP_JOIN_MS}. Ordered, non-overlapping. */
function padAndJoin(spans: readonly Span[], totalMs: number): Span[] {
  const padded = spans
    .map((g) => ({ startMs: Math.max(0, g.startMs - GAP_PAD_MS), endMs: Math.min(totalMs, g.endMs + GAP_PAD_MS) }))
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

// ── Silence ─────────────────────────────────────────────────────────────────
//
// A hole in the live transcript is often just a hole in the talking: a break,
// someone reading, a muted call. Sending that to batch STT bills silence. So
// before a planned range is cut out, its audio level is measured (one RMS
// value per ENERGY_FRAME_MS frame of 16 kHz mono, in dBFS, from the platform's
// own decoder) and every run of at least SILENCE_MIN_MS below the speech
// threshold is taken out of the gaps; what is left is padded and joined exactly
// like the gaps were. The rationale and the measured numbers behind every
// constant are in logs/pr782-round2/THRESHOLD.md; in short:
//
// - The threshold follows the recording's own noise floor (its quietest tenth
//   of frames inside the planned ranges, plus SPEECH_MARGIN_DB), so a quiet
//   mic whose speech sits at -50 dBFS over a -80 dBFS floor still counts as
//   speech, and a fan at -45 dBFS does not.
// - It is clamped to [-55, -35] dBFS: never so low that -60 dBFS room tone
//   reads as talk when the floor estimate is digital silence, never so high
//   that ordinary speech (-35…-15 dBFS RMS) could fall under it.
// - Only runs of SILENCE_MIN_MS (= GAP_MIN_MS) count. A pause shorter than a
//   gap worth sending stays, so a quiet syllable or a breath can never cut a
//   sentence; the cost of a wrong "speech" is a few seconds of billed audio,
//   the cost of a wrong "silence" is lost words.
// - A live line's sound runs on past its last token's end (decay, reverb,
//   codec delay), so a silent gap still starts and ends with a sliver of
//   "speech". A sliver under SPEECH_EDGE_MIN_MS at a gap's edge does not keep
//   the gap; otherwise every silent gap would still send ~3.5 s of padding.
//
// Identical in iOS `GapBackfill.refine` and Android `GapBackfill.refine`; the
// cases in shared/gap-backfill/cases.json (`silences`) hold all three to it.

/** One level per this many ms of audio, from the start of its range. */
export const ENERGY_FRAME_MS = 20;
/** Silent runs shorter than this are pauses inside talk and are kept. */
export const SILENCE_MIN_MS = GAP_MIN_MS;
/** What digital silence (and anything quieter) reads as. */
export const ENERGY_FLOOR_DBFS = -100;
/** The noise floor is this percentile of every measured frame. */
export const NOISE_FLOOR_PERCENTILE = 10;
/** Speech is at least this far above the noise floor. */
export const SPEECH_MARGIN_DB = 10;
/** Bounds on the speech threshold, whatever the floor. */
export const SPEECH_THRESHOLD_MIN_DBFS = -55;
export const SPEECH_THRESHOLD_MAX_DBFS = -35;
/** Sound at a gap's edge shorter than this, cut off by a long silence, is the
 *  live line's own tail (decay, reverb, codec delay, the 20 ms grid), not new
 *  speech. Under 500 ms is at most ~2 CJK characters or ~1.5 English words,
 *  which the merge rule would drop as a repeat anyway (< MERGE_NOVEL_MIN_TOKENS). */
export const SPEECH_EDGE_MIN_MS = 500;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const finiteLevel = (db: number) => (Number.isFinite(db) ? Math.max(ENERGY_FLOOR_DBFS, db) : ENERGY_FLOOR_DBFS);

/**
 * The level below which a frame is silence: the {@link NOISE_FLOOR_PERCENTILE}th
 * percentile of every frame in `levels` plus {@link SPEECH_MARGIN_DB}, clamped
 * to [{@link SPEECH_THRESHOLD_MIN_DBFS}, {@link SPEECH_THRESHOLD_MAX_DBFS}].
 * Null when nothing was measured. Pure.
 */
export function speechThresholdDbfs(levels: readonly (readonly number[])[]): number | null {
  const all = levels.flat().map(finiteLevel);
  if (all.length === 0) return null;
  all.sort((a, b) => a - b);
  const floor = all[Math.floor(((all.length - 1) * NOISE_FLOOR_PERCENTILE) / 100)];
  return clamp(floor + SPEECH_MARGIN_DB, SPEECH_THRESHOLD_MIN_DBFS, SPEECH_THRESHOLD_MAX_DBFS);
}

/** The runs of at least {@link SILENCE_MIN_MS} in `range` whose frames are all
 *  below `threshold`. Frame i covers `[start + i·F, start + (i+1)·F)`, cut at
 *  the range's end; audio past the last frame is not known to be silent. */
function longSilences(range: Span, levels: readonly number[], threshold: number): Span[] {
  const out: Span[] = [];
  let runStart = -1;
  const close = (endMs: number) => {
    if (runStart >= 0 && endMs - runStart >= SILENCE_MIN_MS) out.push({ startMs: runStart, endMs });
    runStart = -1;
  };
  levels.forEach((db, i) => {
    const frameStart = range.startMs + i * ENERGY_FRAME_MS;
    if (frameStart >= range.endMs) return;
    if (finiteLevel(db) >= threshold) close(frameStart);
    else if (runStart < 0) runStart = frameStart;
  });
  close(Math.min(range.endMs, range.startMs + levels.length * ENERGY_FRAME_MS));
  return out;
}

/** `span` less every one of the ordered, disjoint `cuts`. */
function subtractSpans(span: Span, cuts: readonly Span[]): Span[] {
  const out: Span[] = [];
  let cursor = span.startMs;
  for (const cut of cuts) {
    if (cut.endMs <= cursor || cut.startMs >= span.endMs) continue;
    if (cut.startMs > cursor) out.push({ startMs: cursor, endMs: cut.startMs });
    cursor = Math.max(cursor, cut.endMs);
  }
  if (cursor < span.endMs) out.push({ startMs: cursor, endMs: span.endMs });
  return out;
}

/** The speech in `gap` once `silences` are out, less a short tail at either
 *  edge ({@link SPEECH_EDGE_MIN_MS}). */
function speechIn(gap: Span, silences: readonly Span[]): Span[] {
  const atEdge = (s: Span) => s.startMs === gap.startMs || s.endMs === gap.endMs;
  return subtractSpans(gap, silences).filter((s) => !(atEdge(s) && spanMs(s) < SPEECH_EDGE_MIN_MS));
}

/**
 * The planned `ranges` with their silence taken out (see the section comment):
 * each gap of at least {@link GAP_MIN_MS} less every long silent run measured
 * in `levels` (one array of dBFS per range, frame 0 at the range's start) and
 * less a sliver at its edges ({@link SPEECH_EDGE_MIN_MS}), then
 * padded and joined like {@link planGapRanges}. Speech in the padding alone —
 * which the live transcript already has — does not keep a range. Empty means
 * the gaps were silent and nothing should be sent. `ranges` unchanged when the
 * levels do not line up with them or are empty: correctness over savings. Pure.
 */
export function refineGapRanges(
  report: Pick<CoverageReport, "gaps" | "totalMs">,
  ranges: readonly Span[],
  levels: readonly (readonly number[])[],
): Span[] {
  const threshold = levels.length === ranges.length ? speechThresholdDbfs(levels) : null;
  if (threshold === null) return ranges.map((r) => ({ ...r }));
  const silences = mergeSpans(ranges.flatMap((r, i) => longSilences(r, levels[i], threshold)));
  const speech = report.gaps
    .filter((g) => spanMs(g) >= GAP_MIN_MS)
    .flatMap((g) => speechIn(g, silences));
  return padAndJoin(speech, report.totalMs);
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

// ── Merge ───────────────────────────────────────────────────────────────────
//
// The padding around a gap re-hears the edges of live lines, so some gap lines
// say again what the live transcript already has. A gap line is dropped as a
// repeat only when BOTH hold:
//
// 1. time: at least MERGE_TIME_COVER of it lies under live speech; and
// 2. text: it brings fewer than MERGE_NOVEL_MIN_TOKENS tokens, or less than
//    MERGE_NOVEL_MIN_RATIO of its tokens, that the live lines around it
//    (overlapping it, widened by MERGE_TEXT_WINDOW_MS) do not already have.
//
// Text is compared as tokens: every CJK character (kana, Hangul and Han,
// including the supplementary planes) is one token, every run of Latin letters
// and digits is one token, fullwidth forms are folded to ASCII and A-Z / À-Þ to
// lower case; everything else separates. Tokens are matched as a multiset, so a
// word live said once does not excuse it twice. The same tokenizer and numbers
// are in iOS / Android `GapBackfill`.
//
// Why these numbers (measured; logs/pr782-round2/THRESHOLD.md has the tables):
// live lines are cut at endpoints AND speaker changes, batch lines only at
// speaker changes (`group_runs`), so a gap line that only repeats live speech
// is a short speaker-turn fragment inside the padding (p50 1.3 s, max 1.8 s in
// the simulation). 3 704 simulated relay drops over the repo's real zh-TW and
// English sample transcripts (public/sample), with the real planner, ±300 ms
// boundary jitter and 10 % independent token errors per pass, gave 12 704 gap
// lines: 96.9 % of pure repeats sit at ≥ 0.4 time cover, but so do 12.9 % of
// lines carrying words live lost — time alone cannot tell them apart. Text can:
// two passes over the same audio disagree on ~10-20 % of tokens, so a repeat
// rarely shows 4+ unmatched tokens, while a line carrying lost words usually
// does (a 1.5 s pad is ~7 CJK characters or ~5 English words). Against the old
// "≥ 50 % covered → drop", this rule keeps about as few repeats (0.0 / 3.8 /
// 11.3 % vs 0.5 / 4.7 / 8.9 % at low / mid / high STT disagreement) and loses
// 60-80 % fewer missed words (0.5 / 0.3 / 0.2 % vs 1.2 / 1.2 / 1.1 %).

/** A gap line at least this share under live speech may be a repeat. */
export const MERGE_TIME_COVER = 0.4;
/** …unless it has at least this many tokens the live lines around it lack… */
export const MERGE_NOVEL_MIN_TOKENS = 4;
/** …making up at least this share of its tokens. */
export const MERGE_NOVEL_MIN_RATIO = 0.25;
/** Live lines this close to a gap line count as "around it". */
export const MERGE_TEXT_WINDOW_MS = 1_000;

/** The dedupe rule's numbers; overridable only so the measurement can sweep them. */
export interface MergeRule {
  timeCover: number;
  novelMinTokens: number;
  novelMinRatio: number;
  textWindowMs: number;
}

export const MERGE_RULE: MergeRule = {
  timeCover: MERGE_TIME_COVER,
  novelMinTokens: MERGE_NOVEL_MIN_TOKENS,
  novelMinRatio: MERGE_NOVEL_MIN_RATIO,
  textWindowMs: MERGE_TEXT_WINDOW_MS,
};

/** Code point ranges that tokenize one character at a time. */
const CJK_RANGES: readonly (readonly [number, number])[] = [
  [0x3040, 0x30ff], // Hiragana, Katakana
  [0x3400, 0x4dbf], // CJK Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xac00, 0xd7af], // Hangul syllables
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0x20000, 0x2ffff], // CJK Extensions B…
];

const isCjk = (cp: number) => CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);

/** Fullwidth ASCII to ASCII, then A-Z and À-Þ (not ×) to lower case. */
function foldCodePoint(cp: number): number {
  const ascii = cp >= 0xff01 && cp <= 0xff5e ? cp - 0xfee0 : cp;
  const upper = (ascii >= 0x41 && ascii <= 0x5a) || (ascii >= 0xc0 && ascii <= 0xde && ascii !== 0xd7);
  return upper ? ascii + 0x20 : ascii;
}

/** A folded code point that belongs to a Latin word: 0-9, a-z, Latin-1 and
 *  Latin Extended-A/B letters (not ÷). */
const isWordCodePoint = (cp: number) =>
  (cp >= 0x30 && cp <= 0x39) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xdf && cp <= 0x24f && cp !== 0xf7);

/** `text` as dedupe tokens (see the section comment). Pure. */
export function textTokens(text: string): string[] {
  const tokens: string[] = [];
  let word = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjk(cp)) {
      if (word) tokens.push(word);
      word = "";
      tokens.push(ch);
      continue;
    }
    const folded = foldCodePoint(cp);
    if (isWordCodePoint(folded)) {
      word += String.fromCodePoint(folded);
    } else if (word) {
      tokens.push(word);
      word = "";
    }
  }
  if (word) tokens.push(word);
  return tokens;
}

/** How many of `tokens` are not in `pool`, taking each pool token once. */
function novelTokenCount(tokens: readonly string[], pool: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const t of pool) counts.set(t, (counts.get(t) ?? 0) + 1);
  let novel = 0;
  for (const t of tokens) {
    const left = counts.get(t) ?? 0;
    if (left > 0) counts.set(t, left - 1);
    else novel++;
  }
  return novel;
}

/** Live lines that count for coverage: final, not the tentative tail. */
const countsAsLive = (s: TranscriptSegment) => s.isFinal && !s.id.endsWith("-tail");

/**
 * Whether a mapped gap line only repeats what the live lines already say (see
 * the section comment). `live` must be the live lines that count, `covered`
 * their merged spans. Pure.
 */
export function isRepeatOfLive(
  line: TranscriptSegment,
  live: readonly TranscriptSegment[],
  covered: readonly Span[],
  rule: MergeRule = MERGE_RULE,
): boolean {
  const duration = spanMs(line);
  if (duration <= 0) return true;
  const overlap = covered.reduce(
    (n, c) => n + Math.max(0, Math.min(line.endMs, c.endMs) - Math.max(line.startMs, c.startMs)),
    0,
  );
  if (overlap < duration * rule.timeCover) return false;
  const from = line.startMs - rule.textWindowMs;
  const to = line.endMs + rule.textWindowMs;
  const pool = live.filter((s) => s.endMs > from && s.startMs < to).flatMap((s) => textTokens(s.text));
  const tokens = textTokens(line.text);
  const novel = novelTokenCount(tokens, pool);
  return novel < rule.novelMinTokens || novel < tokens.length * rule.novelMinRatio;
}

/**
 * The live transcript with the gap lines added: every live segment as it was,
 * plus each mapped line that is not a repeat of live speech
 * ({@link isRepeatOfLive}), sorted by start. `added` counts the gap lines that
 * made it. Pure.
 */
export function mergeGapSegments(
  live: readonly TranscriptSegment[],
  mapped: readonly TranscriptSegment[],
  rule: MergeRule = MERGE_RULE,
): { segments: TranscriptSegment[]; added: number } {
  const counted = live.filter(countsAsLive);
  const covered = mergeSpans(counted.map((s) => ({ startMs: s.startMs, endMs: s.endMs })));
  const kept = mapped.filter((s) => !isRepeatOfLive(s, counted, covered, rule));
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
    const ranges = await withoutSilence(id, audioPath, plan);
    if (ranges.length === 0) {
      log.info("backfill: the gaps are silent, nothing to transcribe", { id, totalMs, gapMs });
      return "done";
    }
    const slice = await ipc.extractAudioRanges({ path: audioPath, ranges: ranges.map(toIpcRange) }).catch(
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
        ranges: ranges.length,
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

/** The plan's ranges with their silence left out ({@link refineGapRanges}).
 *  A recording whose levels cannot be read is sent as planned. */
async function withoutSilence(
  id: string,
  audioPath: string,
  plan: { report: CoverageReport; ranges: Span[] },
): Promise<Span[]> {
  const ipc = await import("../ipc/commands");
  const ipcRanges = plan.ranges.map(toIpcRange);
  const ranges = ipcRanges.map(([startMs, endMs]) => ({ startMs, endMs }));
  try {
    const levels = await ipc.measureAudioLevels({ path: audioPath, ranges: ipcRanges });
    const refined = refineGapRanges(plan.report, ranges, levels);
    log.info("backfill: silence left out of the gaps", {
      id,
      plannedMs: ranges.reduce((n, r) => n + spanMs(r), 0),
      sendMs: refined.reduce((n, r) => n + spanMs(r), 0),
      threshold: speechThresholdDbfs(levels),
    });
    return refined;
  } catch (e) {
    log.warn("backfill: could not measure the gaps' audio level, sending them whole", { id, error: String(e) });
    return plan.ranges;
  }
}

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
