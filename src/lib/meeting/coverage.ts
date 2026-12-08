// How much of a recording a transcript covers (iOS `TranscriptCoverage`).
// Pure, so the coverage backfill (coverageBackfill.ts) and the transcript
// health record (transcriptHealth.ts) measure gaps the same way.

import type { TranscriptSegment } from "../types";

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

/** Covered milliseconds of a transcript over a `totalMs` recording. */
export function coveredMs(segments: readonly TranscriptSegment[], totalMs: number): number {
  const r = coverageReport(segments, totalMs);
  return r.totalMs - r.gapMs;
}
