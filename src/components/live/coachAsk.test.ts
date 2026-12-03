import { describe, expect, it } from "vitest";
import { presetForKey, stepPreset } from "./coachAsk";

describe("presetForKey", () => {
  it("asks the numbered quick question", () => {
    expect(presetForKey("1", -1, 5)).toBe(0);
    expect(presetForKey("5", 2, 5)).toBe(4);
  });

  it("ignores numbers past the list and other keys", () => {
    expect(presetForKey("6", -1, 5)).toBeNull();
    expect(presetForKey("0", -1, 5)).toBeNull();
    expect(presetForKey("a", 1, 5)).toBeNull();
  });

  it("asks the highlighted one on Enter, nothing when none is", () => {
    expect(presetForKey("Enter", 3, 5)).toBe(3);
    expect(presetForKey("Enter", -1, 5)).toBeNull();
  });
});

describe("stepPreset", () => {
  it("starts at the first on ↓ and the last on ↑", () => {
    expect(stepPreset(-1, 1, 5)).toBe(0);
    expect(stepPreset(-1, -1, 5)).toBe(4);
  });

  it("wraps at either end", () => {
    expect(stepPreset(4, 1, 5)).toBe(0);
    expect(stepPreset(0, -1, 5)).toBe(4);
    expect(stepPreset(2, 1, 5)).toBe(3);
  });
});
