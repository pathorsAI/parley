// Per-recording transcript health (HistoryEntry.transcriptHealth).
//
// A long meeting's live transcript can lag and come out with holes, and the
// coverage backfill (coverageBackfill.ts) then quietly swaps in a batch
// transcript. Until now the only trace of any of that was log lines that
// rotate away. This keeps a compact, durable record per recording: how much
// of it the live transcript covered, how often each side reconnected and
// why, how far behind the audio the final lines landed, and whether a batch
// re-transcription replaced it. Numbers only — never transcript text.
//
// During a meeting the frontend feeds a collector keyed by the meeting id
// (tauriEvents.ts: final segments and reconnect reports); the live save takes
// it and folds it into the entry (history.ts), and a re-transcription records
// its batch block on top (replay/retranscribe.ts, coverageBackfill.ts).

import { coverageReport, type CoverageReport } from "./coverage";
import type { BatchTranscriptHealth, TranscriptHealth } from "../history/types";
import type { TranscriptSegment } from "../types";

/** Lag samples kept per meeting; past this the reservoir samples uniformly. */
export const LAG_RESERVOIR_CAP = 20_000;
/** Gaps kept in the record (the largest ones). */
export const HEALTH_MAX_GAPS = 20;

// ── Lag ─────────────────────────────────────────────────────────────────────

/**
 * Bounded lag statistics: an exact count and max, and a uniform reservoir
 * (Algorithm R) for the percentiles, so a ten-hour meeting can't grow it
 * without limit. `random` is injectable for tests.
 */
export class LagReservoir {
  private readonly kept: number[] = [];
  private seen = 0;
  private max = 0;

  constructor(
    private readonly cap = LAG_RESERVOIR_CAP,
    private readonly random: () => number = Math.random,
  ) {}

  /** Add one sample; a negative lag (clock skew) counts as 0. */
  add(lagMs: number): void {
    if (!Number.isFinite(lagMs)) return;
    const v = Math.max(0, Math.round(lagMs));
    this.seen++;
    if (v > this.max) this.max = v;
    if (this.kept.length < this.cap) {
      this.kept.push(v);
      return;
    }
    const slot = Math.floor(this.random() * this.seen);
    if (slot < this.cap) this.kept[slot] = v;
  }

  get samples(): number {
    return this.seen;
  }

  /** p50 / p95 (nearest rank over the reservoir) and the exact max; null
   *  when nothing was sampled. */
  summary(): { samples: number; p50Ms: number; p95Ms: number; maxMs: number } | null {
    if (this.seen === 0) return null;
    const sorted = [...this.kept].sort((a, b) => a - b);
    const rank = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
    return { samples: this.seen, p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: this.max };
  }
}

/** The lag of a final segment: recorded (pause-free) time elapsed when it
 *  reached the transcript, minus where in the audio it ends. Clamped at 0. */
export function segmentLagMs(elapsedMs: number, segmentEndMs: number): number {
  return Math.max(0, elapsedMs - segmentEndMs);
}

// ── Collector ───────────────────────────────────────────────────────────────

/** What one live meeting has reported so far. */
export interface LiveHealthCollector {
  meetingId: string;
  provider: string;
  /** Reconnect episodes per source. */
  reconnects: Record<string, number>;
  /** Dropped legs per short cause. */
  dropReasons: Record<string, number>;
  lag: LagReservoir;
  /** Final segment ids already sampled (a final can be re-sent). */
  finals: Set<string>;
}

/** Collectors by meeting id, most recent last. Bounded: a meeting whose save
 *  never came is dropped once a few newer ones exist. */
const collectors = new Map<string, LiveHealthCollector>();
const MAX_COLLECTORS = 4;

function collectorFor(meetingId: string, provider: string): LiveHealthCollector {
  let c = collectors.get(meetingId);
  if (!c) {
    c = { meetingId, provider, reconnects: {}, dropReasons: {}, lag: new LagReservoir(), finals: new Set() };
    collectors.set(meetingId, c);
    while (collectors.size > MAX_COLLECTORS) collectors.delete(collectors.keys().next().value!);
  }
  return c;
}

/** A final segment reached the live transcript `elapsedMs` of recorded time
 *  into meeting `meetingId`. Each segment id is sampled once. */
export function noteFinalSegment(
  meetingId: string,
  provider: string,
  segmentId: string,
  segmentEndMs: number,
  elapsedMs: number,
): void {
  const c = collectorFor(meetingId, provider);
  if (c.finals.has(segmentId)) return;
  c.finals.add(segmentId);
  c.lag.add(segmentLagMs(elapsedMs, segmentEndMs));
}

/** A `reconnecting` report for `source`. `newEpisode` = the source was live
 *  until now (later redials of the same outage don't count again); `cause` is
 *  the backend's short drop reason, counted on every report. */
export function noteReconnecting(
  meetingId: string,
  provider: string,
  source: string,
  newEpisode: boolean,
  cause?: string | null,
): void {
  const c = collectorFor(meetingId, provider);
  if (newEpisode) c.reconnects[source] = (c.reconnects[source] ?? 0) + 1;
  const key = cause?.trim().slice(0, 48);
  if (key) c.dropReasons[key] = (c.dropReasons[key] ?? 0) + 1;
}

/** Hand over (and forget) meeting `meetingId`'s collector, null if it has none. */
export function takeLiveHealth(meetingId: string): LiveHealthCollector | null {
  const c = collectors.get(meetingId) ?? null;
  collectors.delete(meetingId);
  return c;
}

/** Test hook: forget every collector. */
export function resetLiveHealth(): void {
  collectors.clear();
}

// ── Assembly ────────────────────────────────────────────────────────────────

/** The largest `HEALTH_MAX_GAPS` gaps of a report, in time order. */
export function largestGaps(report: CoverageReport, max = HEALTH_MAX_GAPS): [number, number][] {
  return [...report.gaps]
    .sort((a, b) => b.endMs - b.startMs - (a.endMs - a.startMs) || a.startMs - b.startMs)
    .slice(0, max)
    .sort((a, b) => a.startMs - b.startMs)
    .map((g): [number, number] => [g.startMs, g.endMs]);
}

/**
 * The health record a live save writes: the coverage of the transcript it
 * saves over the recording's `durationMs`, plus what the collector saw (none
 * for a meeting this window never followed — an orphan or a recovery).
 */
export function liveTranscriptHealth(args: {
  provider: string;
  durationMs: number;
  segments: readonly TranscriptSegment[];
  collector: LiveHealthCollector | null;
}): TranscriptHealth {
  const { collector } = args;
  const report = coverageReport(args.segments, args.durationMs);
  const counts = collector?.reconnects ?? {};
  const reconnects: TranscriptHealth["live"]["reconnects"] = { me: counts.me ?? 0, them: counts.them ?? 0 };
  if (counts.mix) reconnects.mix = counts.mix;
  const lag = collector?.lag.summary() ?? null;
  const drops = collector?.dropReasons ?? {};
  return {
    v: 1,
    provider: collector?.provider || args.provider,
    source: "live",
    live: {
      durationMs: report.totalMs,
      coverage: { gapMs: report.gapMs, longestGapMs: report.longestGapMs, gaps: largestGaps(report) },
      reconnects,
      ...(Object.keys(drops).length > 0 ? { dropReasons: { ...drops } } : {}),
      ...(lag ? { lag } : {}),
    },
  };
}

/** The batch block for a batch transcript over a `totalMs` recording. */
export function batchHealthFor(
  segments: readonly TranscriptSegment[],
  totalMs: number,
  replaced: boolean,
  extra: { at?: number; attempts?: number } = {},
): BatchTranscriptHealth {
  const r = coverageReport(segments, totalMs);
  return {
    at: extra.at ?? Date.now(),
    replaced,
    gapMs: r.gapMs,
    longestGapMs: r.longestGapMs,
    ...(extra.attempts == null ? {} : { attempts: extra.attempts }),
  };
}

/** `health` with a batch run recorded on it: a replacing run flips `source`
 *  to "batch"; one that kept the live transcript leaves it. The live block is
 *  never touched. An entry without a record (an upload, an older entry) stays
 *  without one. */
export function withBatchHealth(
  health: TranscriptHealth | undefined,
  batch: BatchTranscriptHealth,
): TranscriptHealth | undefined {
  if (!health) return undefined;
  return { ...health, source: batch.replaced ? "batch" : health.source, batch };
}

// ── Log lines ───────────────────────────────────────────────────────────────

/** The one-line summary a live save logs. */
export function liveHealthLogLine(id: string, h: TranscriptHealth): string {
  const { live } = h;
  const r = live.reconnects;
  const lag = live.lag ? `lag p50=${live.lag.p50Ms} p95=${live.lag.p95Ms} max=${live.lag.maxMs}` : "lag none";
  const dropList = Object.entries(live.dropReasons ?? {})
    .map(([k, n]) => k + ":" + n)
    .join(",");
  const drops = live.dropReasons ? " drops=" + dropList : "";
  const mix = r.mix ? "/mix:" + r.mix : "";
  return (
    `transcript-health: id=${id} provider=${h.provider} durationMs=${live.durationMs} ` +
    `gapMs=${live.coverage.gapMs} longestGapMs=${live.coverage.longestGapMs} ` +
    `reconnects=me:${r.me}/them:${r.them}${mix} ${lag}${drops}`
  );
}

/** The one-line summary a batch run logs. */
export function batchHealthLogLine(id: string, b: BatchTranscriptHealth): string {
  return (
    `transcript-health: id=${id} batch replaced=${b.replaced} gapMs=${b.gapMs} longestGapMs=${b.longestGapMs}` +
    (b.attempts == null ? "" : ` attempts=${b.attempts}`)
  );
}
