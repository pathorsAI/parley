import { describe, expect, it } from "vitest";

import { HOSTED_MAX_PART_SECONDS, HOSTED_MAX_UPLOAD_SECONDS, HOSTED_UPLOAD_LIMIT_BYTES } from "../limits";
import {
  decideImport,
  exceedsHostedUploadLength,
  formatLongDuration,
  partTitle,
  splitPlan,
  wizardGate,
} from "./split";

const H = 3600;

describe("splitPlan", () => {
  it("leaves a recording that fits one upload alone", () => {
    expect(splitPlan(2 * H)).toBeNull();
    expect(splitPlan(6 * H - 11 * 60)).toBeNull();
  });

  it("does not split at exactly 5 h 50 min, and does one second over", () => {
    expect(HOSTED_MAX_PART_SECONDS).toBe(5 * H + 50 * 60);
    expect(splitPlan(HOSTED_MAX_PART_SECONDS)).toBeNull();
    expect(splitPlan(HOSTED_MAX_PART_SECONDS + 1)).toEqual({
      parts: 2,
      partSeconds: (HOSTED_MAX_PART_SECONDS + 1) / 2,
    });
  });

  it("splits into ceil(duration / 5h50m) EQUAL parts", () => {
    expect(splitPlan(6 * H)).toEqual({ parts: 2, partSeconds: 3 * H });
    expect(splitPlan(12 * H)).toEqual({ parts: 3, partSeconds: 4 * H });
    const plan = splitPlan(20 * H + 7)!;
    expect(plan.parts).toBe(4);
    expect(plan.partSeconds * plan.parts).toBeCloseTo(20 * H + 7);
    expect(plan.partSeconds).toBeLessThanOrEqual(HOSTED_MAX_PART_SECONDS);
  });

  it("does nothing for an unknown duration", () => {
    expect(splitPlan(null)).toBeNull();
    expect(splitPlan(undefined)).toBeNull();
    expect(splitPlan(Number.NaN)).toBeNull();
  });
});

describe("decideImport", () => {
  const probe = (durationMs: number | null, compressible = true, bytes = 10_000_000) => ({
    durationMs,
    compressible,
    bytes,
  });

  it("refuses a hosted upload longer than 2.5 hours before anything is sent", () => {
    expect(HOSTED_MAX_UPLOAD_SECONDS).toBe(9000);
    const tooLong = { kind: "refuse", key: "ingest.error.tooLong" };
    expect(decideImport(probe(HOSTED_MAX_UPLOAD_SECONDS * 1000 + 1), true)).toEqual(tooLong);
    // Longer than a split part too: the refusal wins, no split is offered.
    expect(decideImport(probe(7 * H * 1000), true)).toEqual(tooLong);
    // Known to be too long, so this is the message even for an uncompressible file.
    expect(decideImport(probe(3 * H * 1000, false, HOSTED_UPLOAD_LIMIT_BYTES + 1), true)).toEqual(tooLong);
  });

  it("allows exactly 2.5 hours", () => {
    expect(decideImport(probe(HOSTED_MAX_UPLOAD_SECONDS * 1000), true)).toEqual({ kind: "proceed" });
    expect(decideImport(probe(2 * H * 1000), true)).toEqual({ kind: "proceed" });
  });

  it("never refuses or splits for BYOK vendors", () => {
    expect(decideImport(probe(7 * H * 1000), false)).toEqual({ kind: "proceed" });
    expect(decideImport(probe(3 * H * 1000), false)).toEqual({ kind: "proceed" });
  });

  it("proceeds when the duration is unknown or the probe failed", () => {
    expect(decideImport(probe(null), true)).toEqual({ kind: "proceed" });
    expect(decideImport(null, true)).toEqual({ kind: "proceed" });
  });

  it("refuses an uncompressible hosted file over the upload limit up front", () => {
    expect(decideImport(probe(null, false, HOSTED_UPLOAD_LIMIT_BYTES + 1), true)).toEqual({
      kind: "refuse",
      key: "ingest.error.uncompressibleTooLarge",
    });
    expect(decideImport(probe(null, false, HOSTED_UPLOAD_LIMIT_BYTES), true)).toEqual({ kind: "proceed" });
    expect(decideImport(probe(null, false, HOSTED_UPLOAD_LIMIT_BYTES + 1), false)).toEqual({
      kind: "proceed",
    });
  });
});

describe("exceedsHostedUploadLength", () => {
  it("is true only past 9000 s, and false for an unknown length", () => {
    expect(exceedsHostedUploadLength(9_000_000)).toBe(false);
    expect(exceedsHostedUploadLength(9_000_001)).toBe(true);
    expect(exceedsHostedUploadLength(null)).toBe(false);
    expect(exceedsHostedUploadLength(undefined)).toBe(false);
    expect(exceedsHostedUploadLength(Number.NaN)).toBe(false);
  });
});

describe("wizardGate", () => {
  it("waits for the probe, then shows the refusal, the notice, or the form", () => {
    expect(wizardGate(null, false)).toBe("probing");
    expect(wizardGate({ kind: "refuse", key: "ingest.error.uncompressibleTooLarge" }, false)).toBe("refuse");
    expect(wizardGate({ kind: "refuse", key: "ingest.error.tooLong" }, false)).toBe("refuse");
    const split = { kind: "split" as const, durationSeconds: 8 * H, plan: splitPlan(8 * H)! };
    expect(wizardGate(split, false)).toBe("splitNotice");
    expect(wizardGate(split, true)).toBe("ready");
    expect(wizardGate({ kind: "proceed" }, false)).toBe("ready");
  });
});

describe("formatting", () => {
  it("formats long durations in hours and minutes", () => {
    expect(formatLongDuration(7 * H + 12 * 60, "zh-TW")).toBe("7 小時 12 分");
    expect(formatLongDuration(7 * H + 12 * 60, "en")).toBe("7 h 12 min");
    expect(formatLongDuration(3 * H, "zh-TW")).toBe("3 小時");
    expect(formatLongDuration(45 * 60 + 20, "en")).toBe("45 min");
  });

  it("titles each part after the file", () => {
    expect(partTitle("董事會.mp3", 1, 3, "zh-TW")).toBe("董事會.mp3（1/3）");
    expect(partTitle("board.mp3", 2, 3, "en")).toBe("board.mp3 (2/3)");
  });
});
