import { describe, expect, it } from "vitest";
import { CANCEL_UNDO_MAX_MS, CANCEL_UNDO_MS, CancelLedger, undoWindowMs } from "./cancel";

describe("CancelLedger", () => {
  it("holds a cancelled dictation's settled text instead of delivering it", () => {
    const l = new CancelLedger();
    expect(l.cancel(1)).toBe(true);
    expect(l.settle(1, "取消的話", false)).toBe("hold");
    expect(l.isCancelled(1)).toBe(true);
  });

  it("recovers the moment it settles when Undo came first", () => {
    const l = new CancelLedger();
    l.cancel(1);
    expect(l.undo()).toEqual({ kind: "wait", gen: 1 });
    expect(l.settle(1, "還沒好", false)).toBe("recover");
  });

  it("hands back settled text once, then has nothing more to undo", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.settle(1, "好了", true);
    expect(l.undo()).toEqual({
      kind: "now",
      gen: 1,
      text: "好了",
      polished: true,
      gateText: "好了",
    });
    expect(l.undo()).toEqual({ kind: "none" });
  });

  /** The polish gate measures the transcript before softening; Undo must
   *  hand back that measure, not re-measure the softened text. */
  it("hands back the polish gate's text with the held text", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.settle(1, "我們明天見個面", false, "我們明天見個面。");
    expect(l.undo()).toMatchObject({ kind: "now", text: "我們明天見個面", gateText: "我們明天見個面。" });
  });

  it("drops it when the offer runs out, and a late settle still never delivers", () => {
    const l = new CancelLedger();
    l.cancel(1);
    // Nothing had settled, so the drop carries no text: the host records this
    // one off the late settle's "discard" instead (see host.keepDiscarded).
    expect(l.expire()).toEqual({ gen: 1, text: "", settled: false });
    expect(l.isCancelled(1)).toBe(true);
    expect(l.undo()).toEqual({ kind: "none" });
    expect(l.settle(1, "太晚了", false)).toBe("discard");
  });

  /** #640: the drop hands the text back so the history can keep it. */
  it("hands back the settled text it drops when the offer runs out", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.settle(1, "整段六分鐘的聽寫", false);
    expect(l.expire()).toEqual({ gen: 1, text: "整段六分鐘的聽寫", settled: true });
  });

  it("drops an un-recovered cancel on a new press, which still never delivers", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.settle(1, "舊的", false);
    expect(l.supersede()).toEqual({ gen: 1, text: "舊的", settled: true });
    expect(l.isCancelled(1)).toBe(true);
    expect(l.undo()).toEqual({ kind: "none" });
  });

  it("keeps an Undo already asked through a new press and the offer running out", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.undo();
    expect(l.supersede()).toBeNull();
    expect(l.expire()).toBeNull();
    expect(l.settle(1, "要回來", false)).toBe("recover");
  });

  it("keeps an Undo already asked when a later dictation is cancelled too", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.undo();
    l.cancel(2);
    expect(l.settle(1, "第一句", false)).toBe("recover");
    expect(l.settle(2, "第二句", false)).toBe("hold");
  });

  it("a later cancel replaces the earlier offer", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.cancel(2);
    expect(l.settle(1, "第一句", false)).toBe("discard");
    expect(l.settle(2, "第二句", false)).toBe("hold");
  });

  it("a second Escape on the same dictation is a no-op", () => {
    const l = new CancelLedger();
    expect(l.cancel(1)).toBe(true);
    expect(l.cancel(1)).toBe(false);
  });

  it("forgets a dictation whose start failed", () => {
    const l = new CancelLedger();
    l.cancel(1);
    l.forget(1);
    expect(l.isCancelled(1)).toBe(false);
    expect(l.undo()).toEqual({ kind: "none" });
    expect(l.expire()).toBeNull();
  });

  it("an uncancelled dictation is not cancelled, and has nothing to settle", () => {
    const l = new CancelLedger();
    expect(l.isCancelled(2)).toBe(false);
    expect(l.settle(2, "照常", false)).toBe("discard");
    expect(l.expire()).toBeNull();
    expect(l.supersede()).toBeNull();
  });

  it("only remembers the most recent cancels", () => {
    const l = new CancelLedger();
    for (let g = 1; g <= 20; g++) l.cancel(g);
    expect(l.isCancelled(1)).toBe(false);
    expect(l.isCancelled(20)).toBe(true);
  });
});

describe("undoWindowMs", () => {
  it("gives back half the time spent talking", () => {
    expect(undoWindowMs(40_000)).toBe(20_000);
    expect(undoWindowMs(21_000)).toBe(10_500);
  });

  it("never goes under the floor or over the ceiling", () => {
    expect(undoWindowMs(1)).toBe(CANCEL_UNDO_MS);
    expect(undoWindowMs(10_000)).toBe(CANCEL_UNDO_MS);
    expect(undoWindowMs(60_000)).toBe(CANCEL_UNDO_MAX_MS);
    expect(undoWindowMs(3_600_000)).toBe(CANCEL_UNDO_MAX_MS);
  });

  /** A dictation whose start time was never recorded, and a clock that went
   *  backwards: the floor, never a window of zero. */
  it("falls back to the floor for a length it cannot trust", () => {
    expect(undoWindowMs(0)).toBe(CANCEL_UNDO_MS);
    expect(undoWindowMs(-5000)).toBe(CANCEL_UNDO_MS);
    expect(undoWindowMs(Number.NaN)).toBe(CANCEL_UNDO_MS);
    expect(undoWindowMs(Number.POSITIVE_INFINITY)).toBe(CANCEL_UNDO_MS);
  });
});
