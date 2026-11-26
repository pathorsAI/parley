import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(), listen: vi.fn() }));
vi.mock("../log", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Dict = typeof import("./index");
let d: Dict;

beforeEach(async () => {
  vi.resetModules();
  d = await import("./index");
  // Outside Tauri the dictionary lives in memory.
  await d.initDictionary();
});

describe("noteCorrection", () => {
  it("asks the first time and learns the second", () => {
    expect(d.noteCorrection("拍里", "Parley", 1)).toBe("ask");
    expect(d.noteCorrection("拍里", "Parley", 2)).toBe("learn");
    // The count is spent: a third sighting (after an undo) asks again.
    expect(d.noteCorrection("拍里", "Parley", 3)).toBe("ask");
  });

  it("counts each exact pair on its own", () => {
    expect(d.noteCorrection("拍里", "Parley", 1)).toBe("ask");
    expect(d.noteCorrection("怕里", "Parley", 2)).toBe("ask");
    expect(d.noteCorrection("拍里", "Parlay", 3)).toBe("ask");
  });

  it("keeps asking about a pair the user once declined", () => {
    d.recordIgnore("拍里", "Parley");
    expect(d.noteCorrection("拍里", "Parley", 1)).toBe("ask");
    expect(d.noteCorrection("拍里", "Parley", 2)).toBe("ask");
  });

  it("remembers at most MAX_SEEN_CORRECTIONS pairs, newest kept", () => {
    for (let i = 0; i <= d.MAX_SEEN_CORRECTIONS; i++) d.noteCorrection(`v${i}`, "p", i);
    // The oldest fell off, so its second sighting is a first again.
    expect(d.noteCorrection("v0", "p", 10_000)).toBe("ask");
    expect(d.noteCorrection(`v${d.MAX_SEEN_CORRECTIONS}`, "p", 10_001)).toBe("learn");
  });
});

describe("cosmetic changes are never learned silently", () => {
  it("asks about case-, punctuation- and whitespace-only changes however often they come", () => {
    for (const [from, to] of [
      ["parley", "Parley"],
      ["dont", "don't"],
      ["\"quote\"", "\u201cquote\u201d"],
      ["你好 嗎", "你好嗎"],
      ["好的。", "好的"],
    ]) {
      expect(d.isCosmeticChange(from, to)).toBe(true);
      expect(d.noteCorrection(from, to, 1)).toBe("ask");
      expect(d.noteCorrection(from, to, 2)).toBe("ask");
    }
  });

  it("still learns a real mishearing", () => {
    expect(d.isCosmeticChange("拍里", "Parley")).toBe(false);
  });
});
