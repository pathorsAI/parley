import { describe, expect, it } from "vitest";
import { lastDeliveredEntry, pasteLastAccelerator } from "./pasteLast";
import type { VoiceEntry } from "./history";

const e = (id: string, ts: number, text: string, outcome?: VoiceEntry["outcome"]): VoiceEntry => ({
  id,
  ts,
  text,
  ...(outcome ? { outcome } : {}),
});

describe("lastDeliveredEntry", () => {
  it("picks the newest line that went out", () => {
    expect(lastDeliveredEntry([e("a", 1, "舊的"), e("b", 3, "新的"), e("c", 2, "中間")])?.id).toBe("b");
  });

  it("skips cancelled, waiting and empty lines", () => {
    const entries = [
      e("ok", 1, "送出去的"),
      e("cancelled", 2, "取消的", "cancelled"),
      e("failed", 3, "一半", "failed"),
      e("unsent", 4, "", "unsent"),
      e("blank", 5, "  "),
    ];
    expect(lastDeliveredEntry(entries)?.id).toBe("ok");
  });

  it("is null when there is nothing to paste", () => {
    expect(lastDeliveredEntry([])).toBeNull();
    expect(lastDeliveredEntry([e("x", 1, "x", "cancelled")])).toBeNull();
  });
});

describe("pasteLastAccelerator", () => {
  it("unwraps a stored combo, and is null when unset", () => {
    expect(pasteLastAccelerator("combo:super+shift+KeyV")).toBe("super+shift+KeyV");
    expect(pasteLastAccelerator("")).toBeNull();
    expect(pasteLastAccelerator(undefined)).toBeNull();
    expect(pasteLastAccelerator("right-option")).toBeNull();
    expect(pasteLastAccelerator("combo:")).toBeNull();
  });
});
