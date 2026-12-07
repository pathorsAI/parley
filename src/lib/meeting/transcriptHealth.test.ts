import { beforeEach, describe, expect, it } from "vitest";
import type { TranscriptSegment } from "../types";
import {
  LagReservoir,
  batchHealthFor,
  batchHealthLogLine,
  largestGaps,
  liveHealthLogLine,
  liveTranscriptHealth,
  noteFinalSegment,
  noteReconnecting,
  resetLiveHealth,
  segmentLagMs,
  takeLiveHealth,
  withBatchHealth,
} from "./transcriptHealth";
import { coverageReport } from "./coverage";

const seg = (id: string, startMs: number, endMs: number, isFinal = true): TranscriptSegment => ({
  id,
  source: "them",
  speaker: 1,
  text: "secret words",
  isFinal,
  startMs,
  endMs,
});

describe("LagReservoir", () => {
  it("is empty until sampled", () => {
    expect(new LagReservoir().summary()).toBeNull();
  });

  it("reports nearest-rank p50 / p95 and the exact max, clamping negatives to 0", () => {
    const r = new LagReservoir();
    for (let i = 1; i <= 100; i++) r.add(i * 10);
    r.add(-50);
    expect(r.summary()).toEqual({ samples: 101, p50Ms: 500, p95Ms: 950, maxMs: 1000 });
  });

  it("stays bounded past its cap and still counts every sample and the true max", () => {
    let seed = 1;
    const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const r = new LagReservoir(100, rand);
    for (let i = 0; i < 10_000; i++) r.add(i % 1000);
    r.add(99_999);
    const s = r.summary()!;
    expect(s.samples).toBe(10_001);
    expect(s.maxMs).toBe(99_999);
    expect((r as unknown as { kept: number[] }).kept.length).toBe(100);
    // A uniform sample of 0..999: the median lands near the middle.
    expect(s.p50Ms).toBeGreaterThan(250);
    expect(s.p50Ms).toBeLessThan(750);
  });

  it("segment lag is recorded time minus the audio position, never negative", () => {
    expect(segmentLagMs(12_000, 10_500)).toBe(1500);
    expect(segmentLagMs(10_000, 10_500)).toBe(0);
  });
});

describe("live health assembly", () => {
  beforeEach(() => resetLiveHealth());

  it("folds the collector's reconnects, drops and lag with the transcript's coverage", () => {
    noteFinalSegment("m1", "parley", "them-0", 4_000, 5_000);
    noteFinalSegment("m1", "parley", "them-0", 4_000, 9_000); // re-sent final: sampled once
    noteFinalSegment("m1", "parley", "me-0", 8_000, 11_000);
    noteReconnecting("m1", "parley", "them", true, "send failed");
    noteReconnecting("m1", "parley", "them", false, "connect timed out"); // same outage
    noteReconnecting("m1", "parley", "me", true, "send failed");
    noteReconnecting("m1", "parley", "them", true, "HTTP 429");

    const segments = [seg("a", 0, 10_000), seg("b", 50_000, 60_000), seg("tentative", 10_000, 50_000, false)];
    const h = liveTranscriptHealth({ provider: "soniox", durationMs: 70_000, segments, collector: takeLiveHealth("m1") });
    expect(h).toEqual({
      v: 1,
      provider: "parley",
      source: "live",
      live: {
        durationMs: 70_000,
        coverage: { gapMs: 50_000, longestGapMs: 40_000, gaps: [[10_000, 50_000], [60_000, 70_000]] },
        reconnects: { me: 1, them: 2 },
        dropReasons: { "send failed": 2, "connect timed out": 1, "HTTP 429": 1 },
        lag: { samples: 2, p50Ms: 1000, p95Ms: 3000, maxMs: 3000 },
      },
    });
    // Taken once: the collector is gone.
    expect(takeLiveHealth("m1")).toBeNull();
    // No transcript text anywhere in the record.
    expect(JSON.stringify(h)).not.toContain("secret");
  });

  it("a meeting nobody followed (recovered) is all gap, no lag, zero reconnects", () => {
    const h = liveTranscriptHealth({ provider: "parley", durationMs: 30_000, segments: [], collector: null });
    expect(h.live).toEqual({
      durationMs: 30_000,
      coverage: { gapMs: 30_000, longestGapMs: 30_000, gaps: [[0, 30_000]] },
      reconnects: { me: 0, them: 0 },
    });
  });

  it("keeps only the 20 largest gaps, in time order", () => {
    const segments = Array.from({ length: 30 }, (_, i) => seg(`s${i}`, i * 10_000, i * 10_000 + 9_000 - i * 100));
    const gaps = largestGaps(coverageReport(segments, 300_000));
    expect(gaps).toHaveLength(20);
    expect(gaps.map(([a]) => a)).toEqual([...gaps.map(([a]) => a)].sort((x, y) => x - y));
    // The largest gaps are the later ones (each segment is shorter than the last).
    expect(gaps[0][0]).toBe(10_000 * 10 + 9_000 - 1000);
  });

  it("logs one summary line", () => {
    const h = liveTranscriptHealth({ provider: "parley", durationMs: 30_000, segments: [seg("a", 0, 20_000)], collector: null });
    expect(liveHealthLogLine("m1", h)).toBe(
      "transcript-health: id=m1 provider=parley durationMs=30000 gapMs=10000 longestGapMs=10000 reconnects=me:0/them:0 lag none",
    );
  });
});

describe("batch health", () => {
  const live = liveTranscriptHealth({ provider: "parley", durationMs: 60_000, segments: [seg("a", 0, 10_000)], collector: null });

  it("a replacing run flips the source and keeps the live block untouched", () => {
    const b = batchHealthFor([seg("x", 0, 59_000)], 60_000, true, { at: 5, attempts: 2 });
    expect(b).toEqual({ at: 5, replaced: true, gapMs: 1000, longestGapMs: 1000, attempts: 2 });
    const h = withBatchHealth(live, b)!;
    expect(h.source).toBe("batch");
    expect(h.live).toEqual(live.live);
    expect(batchHealthLogLine("m1", b)).toBe("transcript-health: id=m1 batch replaced=true gapMs=1000 longestGapMs=1000 attempts=2");
  });

  it("a run that kept the live transcript leaves the source live", () => {
    const h = withBatchHealth(live, batchHealthFor([], 60_000, false, { at: 5 }))!;
    expect(h.source).toBe("live");
    expect(h.batch).toEqual({ at: 5, replaced: false, gapMs: 60_000, longestGapMs: 60_000 });
  });

  it("an entry without a record stays without one", () => {
    expect(withBatchHealth(undefined, batchHealthFor([], 1, true))).toBeUndefined();
  });
});
