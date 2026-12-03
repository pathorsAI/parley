import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// shared/gap-backfill/cases.json: the gap-only backfill cases iOS
// (GapBackfillSharedCasesTests) and Android (GapBackfillSharedCasesTest) replay
// too, so the three platforms send the same audio and merge the same lines for
// the same transcript (parley-internal#109).

vi.mock("../store", () => ({ useStore: { getState: () => ({}) }, hasSpokenSegment: () => true }));
vi.mock("../cloud/client", () => ({ cloudToken: () => "t" }));
vi.mock("../tauriEvents", () => ({ isTauri: () => false }));
vi.mock("../log", () => ({ log: { info: vi.fn(), warn: vi.fn() } }));

const {
  coverageReport,
  needsBackfill,
  planBackfill,
  planGapRanges,
  mapSliceSegments,
  mergeGapSegments,
  GAP_MIN_MS,
  GAP_PAD_MS,
  GAP_JOIN_MS,
} = await import("./coverageBackfill");
import type { TranscriptSegment } from "../types";

interface LiveLine {
  id: string;
  startMs: number;
  endMs: number;
  isFinal?: boolean;
}
interface SliceLine {
  text: string;
  startMs: number;
  endMs: number;
  isFinal?: boolean;
}
interface Cases {
  constants: { gapMinMs: number; gapPadMs: number; gapJoinMs: number };
  plans: { name: string; totalMs: number; live: LiveLine[]; needsBackfill: boolean; ranges: [number, number][]; wholeFile: boolean }[];
  merges: {
    name: string;
    totalMs: number;
    live: LiveLine[];
    pieces: { srcStartMs: number; outStartMs: number; durationMs: number }[];
    slice: SliceLine[];
    mapped: { text: string; startMs: number; endMs: number }[];
    merged: string[];
    added: number;
  }[];
}

const cases = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "shared", "gap-backfill", "cases.json"), "utf8"),
) as Cases;

const live = (l: LiveLine): TranscriptSegment => ({
  id: l.id,
  source: "mix",
  speaker: 1,
  text: l.id,
  isFinal: l.isFinal ?? true,
  startMs: l.startMs,
  endMs: l.endMs,
});

describe("shared/gap-backfill/cases.json", () => {
  it("uses the same constants", () => {
    expect({ gapMinMs: GAP_MIN_MS, gapPadMs: GAP_PAD_MS, gapJoinMs: GAP_JOIN_MS }).toEqual(cases.constants);
  });

  describe.each(cases.plans)("plan: $name", (c) => {
    const segments = c.live.map(live);
    const report = coverageReport(segments, c.totalMs);

    it("plans the expected ranges", () => {
      expect(needsBackfill(report)).toBe(c.needsBackfill);
      expect(planGapRanges(report).map((r) => [r.startMs, r.endMs])).toEqual(c.ranges);
    });

    it("takes the expected path", () => {
      const plan = planBackfill({ segments, durationMs: c.totalMs });
      const want = !c.needsBackfill || c.ranges.length === 0 ? "none" : c.wholeFile ? "whole" : "gaps";
      expect(plan.kind).toBe(want);
      if (plan.kind === "gaps") expect(plan.ranges.map((r) => [r.startMs, r.endMs])).toEqual(c.ranges);
    });
  });

  describe.each(cases.merges)("merge: $name", (c) => {
    const liveSegments = c.live.map(live);
    const slice: TranscriptSegment[] = c.slice.map((s, i) => ({
      id: `batch-${i}`,
      source: "mix",
      speaker: 3,
      text: s.text,
      isFinal: s.isFinal ?? true,
      startMs: s.startMs,
      endMs: s.endMs,
    }));
    const mapped = mapSliceSegments(slice, c.pieces, c.totalMs);

    it("maps the slice back onto the recording, speaker unknown", () => {
      expect(mapped.map((s) => ({ text: s.text, startMs: s.startMs, endMs: s.endMs }))).toEqual(c.mapped);
      expect(mapped.every((s) => s.speaker === 0 && s.isFinal)).toBe(true);
      expect(new Set(mapped.map((s) => s.id)).size).toBe(mapped.length);
    });

    it("merges in time order, live lines untouched, no line twice", () => {
      const { segments, added } = mergeGapSegments(liveSegments, mapped);
      expect(segments.map((s) => s.text)).toEqual(c.merged);
      expect(added).toBe(c.added);
      for (const l of liveSegments) expect(segments).toContainEqual(l);
    });
  });
});
