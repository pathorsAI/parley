import { describe, expect, it, vi } from "vitest";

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
  gapFilledEntry,
  coveredMs,
  BACKFILL_MAX_DURATION_MS,
  textTokens,
  refineGapRanges,
  speechThresholdDbfs,
} = await import("./coverageBackfill");
import type { TranscriptSegment } from "../types";

const seg = (startMs: number, endMs: number, over: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id: `s${startMs}`,
  source: "me",
  speaker: 0,
  text: "x",
  isFinal: true,
  startMs,
  endMs,
  ...over,
});
const MIN = 60_000;

describe("coverageReport", () => {
  it("merges overlapping segments and lists the gaps, ends included", () => {
    const r = coverageReport([seg(1000, 5000), seg(4000, 9000), seg(20_000, 30_000)], 40_000);
    expect(r.covered).toEqual([
      { startMs: 1000, endMs: 9000 },
      { startMs: 20_000, endMs: 30_000 },
    ]);
    expect(r.gaps).toEqual([
      { startMs: 0, endMs: 1000 },
      { startMs: 9000, endMs: 20_000 },
      { startMs: 30_000, endMs: 40_000 },
    ]);
    expect(r.gapMs).toBe(22_000);
    expect(r.longestGapMs).toBe(11_000);
  });

  it("ignores tentative lines and the live tail, and clips to the recording", () => {
    const r = coverageReport(
      [seg(0, 10_000, { isFinal: false }), seg(0, 10_000, { id: "me-tail" }), seg(5000, 99_000)],
      20_000,
    );
    expect(r.covered).toEqual([{ startMs: 5000, endMs: 20_000 }]);
    expect(r.gapMs).toBe(5000);
  });
});

describe("needsBackfill (iOS BackfillPolicy.standard)", () => {
  it("#728: 2.6 min of transcript over an 18.2 min recording needs one", () => {
    const live = [seg(0, 2.6 * MIN)];
    expect(needsBackfill(coverageReport(live, 18.2 * MIN))).toBe(true);
    // Only what the live transcript missed goes out (parley-internal#109).
    expect(planBackfill({ segments: live, durationMs: 18.2 * MIN })).toMatchObject({
      kind: "gaps",
      ranges: [{ startMs: 2.6 * MIN - 1500, endMs: 18.2 * MIN }],
    });
  });

  it("a single gap of 30 s triggers it; 29 s of scattered pauses on a long meeting does not", () => {
    expect(needsBackfill(coverageReport([seg(0, 30 * MIN), seg(30 * MIN + 30_000, 60 * MIN)], 60 * MIN))).toBe(true);
    const pauses = [seg(0, 20 * MIN), seg(20 * MIN + 29_000, 60 * MIN)];
    expect(needsBackfill(coverageReport(pauses, 60 * MIN))).toBe(false);
  });

  it("many short gaps adding up to 10 % trigger it", () => {
    // 10 s of every 100 s uncovered.
    const segs = Array.from({ length: 10 }, (_, i) => seg(i * 100_000, i * 100_000 + 90_000));
    expect(needsBackfill(coverageReport(segs, 1_000_000))).toBe(true);
  });

  it("an empty transcript (a recovered recording) is one whole-file gap; an empty file needs nothing", () => {
    expect(planBackfill({ segments: [], durationMs: 10 * MIN }).kind).toBe("whole");
    expect(planBackfill({ segments: [], durationMs: 0 }).kind).toBe("none");
  });

  it("a recording past the 5 h 50 min batch ceiling is skipped, not sent", () => {
    expect(planBackfill({ segments: [], durationMs: BACKFILL_MAX_DURATION_MS + 1 }).kind).toBe("too-long");
    expect(planBackfill({ segments: [], durationMs: BACKFILL_MAX_DURATION_MS }).kind).toBe("whole");
  });

  it("coveredMs compares a batch result with the live transcript", () => {
    expect(coveredMs([seg(0, 2.6 * MIN)], 18.2 * MIN)).toBe(2.6 * MIN);
    expect(coveredMs([seg(0, 18 * MIN)], 18.2 * MIN)).toBe(18 * MIN);
  });
});

const gaps = (totalMs: number, ...g: [number, number][]) => ({
  totalMs,
  gaps: g.map(([startMs, endMs]) => ({ startMs, endMs })),
});
const span = (startMs: number, endMs: number) => ({ startMs, endMs });

describe("planGapRanges (parley-internal#109)", () => {
  it("ignores pauses under 5 s and pads the rest by 1.5 s", () => {
    expect(planGapRanges(gaps(100_000, [10_000, 14_999], [20_000, 25_000], [50_000, 60_000]))).toEqual([
      span(18_500, 26_500),
      span(48_500, 61_500),
    ]);
  });

  it("joins padded gaps less than 2 s apart, but not 2 s or more", () => {
    // 30 s → 40 s and 43.9 s → 50 s: padded ends 41.5 / 42.4, 0.9 s apart.
    expect(planGapRanges(gaps(100_000, [30_000, 40_000], [43_900, 50_000]))).toEqual([span(28_500, 51_500)]);
    // Padded 41.5 s and 43.5 s: exactly 2 s apart, kept separate.
    expect(planGapRanges(gaps(100_000, [30_000, 40_000], [45_000, 50_000]))).toEqual([
      span(28_500, 41_500),
      span(43_500, 51_500),
    ]);
  });

  it("clamps to the recording", () => {
    expect(planGapRanges(gaps(60_000, [0, 10_000], [55_000, 60_000]))).toEqual([span(0, 11_500), span(53_500, 60_000)]);
  });
});

describe("planBackfill kinds", () => {
  it("only short pauses → nothing to send", () => {
    // 10 % of the recording in 4 s pauses: the trigger fires, the plan is empty.
    const segs = Array.from({ length: 10 }, (_, i) => seg(i * 40_000, i * 40_000 + 36_000));
    expect(needsBackfill(coverageReport(segs, 400_000))).toBe(true);
    expect(planBackfill({ segments: segs, durationMs: 400_000 }).kind).toBe("none");
  });

  it("a gap plan covering the whole file is the whole-file path", () => {
    // A 2 s line in the middle of a 20 s file: padded gaps meet over it.
    expect(planBackfill({ segments: [seg(9_000, 11_000)], durationMs: 20_000 }).kind).toBe("whole");
  });

  it("too-long counts the gaps sent, not the file", () => {
    const total = BACKFILL_MAX_DURATION_MS * 2;
    const half = [seg(0, total / 2)];
    expect(planBackfill({ segments: half, durationMs: total }).kind).toBe("too-long");
    const mostly = [seg(0, total - 60 * MIN)];
    expect(planBackfill({ segments: mostly, durationMs: total }).kind).toBe("gaps");
  });
});

const batch = (startMs: number, endMs: number, text = "hi", over: Partial<TranscriptSegment> = {}) =>
  seg(startMs, endMs, { id: `b${startMs}`, source: "them", speaker: 2, text, ...over });
const pieces = [
  { srcStartMs: 10_000, outStartMs: 0, durationMs: 5_000 },
  { srcStartMs: 60_000, outStartMs: 5_000, durationMs: 8_000 },
];

describe("mapSliceSegments", () => {
  it("moves each line by its piece's offset, speaker 0, stable ids", () => {
    expect(mapSliceSegments([batch(1_000, 2_000), batch(6_000, 7_500)], pieces, 100_000)).toEqual([
      { id: "gapfill-11000-0", source: "them", speaker: 0, text: "hi", isFinal: true, startMs: 11_000, endMs: 12_000 },
      { id: "gapfill-61000-1", source: "them", speaker: 0, text: "hi", isFinal: true, startMs: 61_000, endMs: 62_500 },
    ]);
  });

  it("cuts a line running across a splice at its own piece's end", () => {
    const [m] = mapSliceSegments([batch(4_000, 6_000)], pieces, 100_000);
    expect([m.startMs, m.endMs]).toEqual([14_000, 15_000]);
  });

  it("a start past the last piece belongs to it; clamped to the recording, empty dropped", () => {
    expect(mapSliceSegments([batch(12_000, 14_000)], pieces, 100_000).map((s) => [s.startMs, s.endMs])).toEqual([
      [67_000, 68_000],
    ]);
    expect(mapSliceSegments([batch(14_000, 15_000)], pieces, 100_000)).toEqual([]);
    expect(mapSliceSegments([batch(6_000, 7_000)], pieces, 60_500).map((s) => [s.startMs, s.endMs])).toEqual([]);
    expect(mapSliceSegments([batch(0, 7_000)], pieces, 12_000).map((s) => [s.startMs, s.endMs])).toEqual([
      [10_000, 12_000],
    ]);
  });

  it("skips tentative and empty lines", () => {
    expect(mapSliceSegments([batch(0, 1_000, "  "), batch(1_000, 2_000, "x", { isFinal: false })], pieces, 1e6)).toEqual(
      [],
    );
  });
});

describe("mergeGapSegments", () => {
  const live = [seg(0, 10_000), seg(20_000, 30_000), seg(31_000, 32_000, { id: "me-tail" })];

  it("drops gap lines the live transcript already half covers, keeps the rest, sorted", () => {
    const mapped = [
      batch(8_500, 11_000, "padding"), // 1.5 of 2.5 s covered → dropped
      batch(9_000, 13_000, "edge"), // 1 of 4 s covered → kept
      batch(15_000, 18_000, "gap"),
      batch(30_000, 32_000, "under the tail"), // the tail doesn't count as covered
    ];
    const { segments, added } = mergeGapSegments(live, mapped);
    expect(added).toBe(3);
    expect(segments.map((s) => s.text === "x" ? s.id : s.text)).toEqual([
      "s0",
      "edge",
      "gap",
      "s20000",
      "under the tail",
      "me-tail",
    ]);
  });

  it("an exactly half-covered line is dropped; nothing kept → added 0", () => {
    expect(mergeGapSegments(live, [batch(9_000, 11_000)]).added).toBe(0);
  });

  it("leaves every live segment as it was", () => {
    const before = structuredClone(live);
    const { segments } = mergeGapSegments(live, [batch(12_000, 14_000)]);
    expect(live).toEqual(before);
    for (const l of live) expect(segments).toContain(l);
  });

  it("gapFilledEntry swaps only the segments", () => {
    const meta = { segments: live, durationMs: 40_000, speakerNames: { "them-1": "Ann" }, analyzed: true };
    const next = gapFilledEntry(meta, []);
    expect(next).toEqual({ ...meta, segments: [] });
  });
});

describe("textTokens", () => {
  it("splits CJK per character and Latin per word, folding case, fullwidth and punctuation", () => {
    expect(textTokens("我們下週三開會，OK？")).toEqual(["我", "們", "下", "週", "三", "開", "會", "ok"]);
    expect(textTokens("Let's send the Q4 quote — ＡＢＣ１２３!")).toEqual(["let", "s", "send", "the", "q4", "quote", "abc123"]);
    expect(textTokens("Café ÉCOLE naïve")).toEqual(["café", "école", "naïve"]);
    expect(textTokens("報價v2版本")).toEqual(["報", "價", "v2", "版", "本"]);
    expect(textTokens("こんにちは 안녕 𠀋")).toEqual(["こ", "ん", "に", "ち", "は", "안", "녕", "𠀋"]);
    expect(textTokens(" …, ！ ")).toEqual([]);
  });
});

describe("refineGapRanges", () => {
  const report = { totalMs: 60_000, gaps: [{ startMs: 20_000, endMs: 40_000 }] };
  const ranges = [{ startMs: 18_500, endMs: 41_500 }];

  it("treats non-finite levels as the floor", () => {
    expect(speechThresholdDbfs([[Number.NEGATIVE_INFINITY, Number.NaN, -20]])).toBe(-55);
    expect(speechThresholdDbfs([])).toBeNull();
  });

  it("keeps audio past the last measured frame: unknown is not silence", () => {
    // Only the first 10 s of the 23 s range were measured, all silent.
    const levels = [new Array<number>(500).fill(-100)];
    expect(refineGapRanges(report, ranges, levels)).toEqual([{ startMs: 27_000, endMs: 41_500 }]);
  });
});

