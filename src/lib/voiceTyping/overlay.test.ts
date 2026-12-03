import { describe, expect, it } from "vitest";
import {
  bottomCenterPhysical,
  doneMessage,
  donePill,
  monitorContaining,
  recoveredMessage,
  type MonitorGeometry,
} from "./overlay";

// Mirrors the module's own constants (the overlay is 460x180 logical px and
// clears the Dock by 64).
const WIDTH = 460;
const HEIGHT = 180;
const BOTTOM_MARGIN = 64;

function monitor(over: Partial<MonitorGeometry> = {}): MonitorGeometry {
  return {
    position: { x: 0, y: 0 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
    ...over,
  };
}

describe("bottomCenterPhysical", () => {
  it("centres horizontally and clears the bottom by the margin (1x)", () => {
    const { x, y } = bottomCenterPhysical(monitor());
    expect(x).toBe((1920 - WIDTH) / 2);
    expect(y).toBe(1080 - HEIGHT - BOTTOM_MARGIN);
  });

  it("scales the overlay's logical size on a Retina display", () => {
    // 2x display: 3024x1964 physical = 1512x982 logical.
    const { x, y } = bottomCenterPhysical(
      monitor({ size: { width: 3024, height: 1964 }, scaleFactor: 2 }),
    );
    expect(x).toBe((3024 - WIDTH * 2) / 2);
    expect(y).toBe(1964 - (HEIGHT + BOTTOM_MARGIN) * 2);
  });

  it("offsets by the monitor's origin, including displays left of primary", () => {
    const { x, y } = bottomCenterPhysical(
      monitor({ position: { x: -2560, y: -200 }, size: { width: 2560, height: 1440 } }),
    );
    expect(x).toBe(-2560 + (2560 - WIDTH) / 2);
    expect(y).toBe(-200 + 1440 - HEIGHT - BOTTOM_MARGIN);
  });

  it("stays inside a small external display", () => {
    const mon = monitor({ position: { x: 1920, y: 0 }, size: { width: 1280, height: 720 } });
    const { x, y } = bottomCenterPhysical(mon);
    expect(x).toBeGreaterThanOrEqual(mon.position.x);
    expect(x + WIDTH).toBeLessThanOrEqual(mon.position.x + mon.size.width);
    expect(y).toBeGreaterThanOrEqual(mon.position.y);
    expect(y + HEIGHT).toBeLessThanOrEqual(mon.position.y + mon.size.height);
  });

  it("treats a missing scale factor as 1x rather than collapsing to the corner", () => {
    const { x, y } = bottomCenterPhysical(monitor({ scaleFactor: 0 }));
    expect(x).toBe((1920 - WIDTH) / 2);
    expect(y).toBe(1080 - HEIGHT - BOTTOM_MARGIN);
  });

  it("returns integer physical pixels", () => {
    const { x, y } = bottomCenterPhysical(
      monitor({ size: { width: 1707, height: 1067 }, scaleFactor: 1.5 }),
    );
    expect(Number.isInteger(x)).toBe(true);
    expect(Number.isInteger(y)).toBe(true);
  });

  // The pill used to be placed against the whole display, which clears a default
  // Windows taskbar and nothing larger — a tall or vertically-stacked one covered
  // it. The work area is the display minus that furniture, so it is what the
  // margin has to be measured from.
  it("sits above a taskbar by measuring from the work area, not the display", () => {
    const { x, y } = bottomCenterPhysical(
      monitor({
        workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 940 } },
      }),
    );
    expect(x).toBe((1920 - WIDTH) / 2);
    expect(y).toBe(940 - HEIGHT - BOTTOM_MARGIN);
  });

  it("honours a work area that is inset on the left, as a side-docked taskbar is", () => {
    const { x, y } = bottomCenterPhysical(
      monitor({
        workArea: { position: { x: 120, y: 0 }, size: { width: 1800, height: 1080 } },
      }),
    );
    expect(x).toBe(120 + (1800 - WIDTH) / 2);
    expect(y).toBe(1080 - HEIGHT - BOTTOM_MARGIN);
  });

  it("falls back to the full display when the platform reports no work area", () => {
    // Older API versions omit it; the overlay must still land somewhere sane
    // rather than at the origin.
    const { x, y } = bottomCenterPhysical(monitor({ workArea: undefined }));
    expect(x).toBe((1920 - WIDTH) / 2);
    expect(y).toBe(1080 - HEIGHT - BOTTOM_MARGIN);
  });
});

describe("monitorContaining", () => {
  // A Retina laptop (2x) with a 1x display to its right — the setup where the
  // physical/logical mix-up used to send the overlay to the wrong screen.
  const laptop = monitor({
    position: { x: 0, y: 0 },
    size: { width: 3456, height: 2234 },
    scaleFactor: 2,
  });
  const external = monitor({
    position: { x: 3456, y: 0 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
  });

  it("hit-tests in PHYSICAL space — a cursor low on a Retina screen still matches", () => {
    // y=1860 physical is only y=930 logical: the old logical-space lookup found
    // nothing here (the display is 1117 logical px tall) and fell back.
    expect(monitorContaining([laptop, external], 1214, 1860)).toBe(laptop);
  });

  it("picks the display the point actually falls in, not the first one", () => {
    expect(monitorContaining([laptop, external], 4000, 500)).toBe(external);
  });

  it("treats the origin as inside and the far edge as outside", () => {
    expect(monitorContaining([external], 3456, 0)).toBe(external);
    expect(monitorContaining([external], 3456 + 1920, 0)).toBeNull();
  });

  it("handles displays positioned left of / above the primary", () => {
    const left = monitor({ position: { x: -2560, y: -200 }, size: { width: 2560, height: 1440 } });
    expect(monitorContaining([laptop, left], -100, -100)).toBe(left);
  });

  it("returns null when the point is off every display", () => {
    expect(monitorContaining([laptop, external], 9999, 9999)).toBeNull();
    expect(monitorContaining([], 0, 0)).toBeNull();
  });
});

/**
 * The closing note of a dictation. Only a polish that was attempted and broke
 * (timed out, failed) gets "copied as dictated"; one that never ran or was
 * refused by the guard is not news, and a refused paste outranks everything.
 */
describe("doneMessage", () => {
  it("says nothing was inserted when nothing was said", () => {
    expect(doneMessage({ text: "", pasted: true, copied: true, outcome: "off" })).toBe("empty");
    expect(doneMessage({ text: "", pasted: false, copied: true, outcome: "failed" })).toBe(
      "empty",
    );
  });

  it("names the paste key when the paste was refused, whatever polish did", () => {
    for (const outcome of ["polished", "failed", "timedOut", "off"] as const) {
      expect(doneMessage({ text: "hi", pasted: false, copied: true, outcome })).toBe(
        "clipboard-only",
      );
    }
  });

  it("flags a polish that timed out or failed", () => {
    for (const outcome of ["timedOut", "failed"] as const) {
      expect(doneMessage({ text: "hi", pasted: true, copied: true, outcome })).toBe(
        "ok-copied-unpolished",
      );
      expect(doneMessage({ text: "hi", pasted: true, copied: false, outcome })).toBe(
        "ok-unpolished",
      );
    }
  });

  it("stays quiet when polish worked, never ran, or was refused by the guard", () => {
    for (const outcome of [
      "polished",
      "off",
      "tooShort",
      "rejectedLength",
      "rejectedScript",
    ] as const) {
      expect(doneMessage({ text: "hi", pasted: true, copied: true, outcome })).toBe("ok-copied");
      expect(doneMessage({ text: "hi", pasted: true, copied: false, outcome })).toBe("ok");
    }
  });
});

/**
 * The closing note of an Undo. It copies, never pastes, but it can run the
 * polish the Esc abandoned — and a "polishing…" that broke is news here too.
 */
describe("recoveredMessage", () => {
  it("says there is nothing to recover when the cancelled dictation heard nothing", () => {
    expect(recoveredMessage({ text: "", outcome: "off" })).toBe("nothing");
    expect(recoveredMessage({ text: "", outcome: "failed" })).toBe("nothing");
  });

  it("flags a recovery whose polish timed out or failed", () => {
    expect(recoveredMessage({ text: "hi", outcome: "timedOut" })).toBe("recovered-unpolished");
    expect(recoveredMessage({ text: "hi", outcome: "failed" })).toBe("recovered-unpolished");
  });

  it("stays quiet when the polish worked, never ran, or was refused by the guard", () => {
    for (const outcome of [
      "polished",
      "off",
      "tooShort",
      "rejectedLength",
      "rejectedScript",
    ] as const) {
      expect(recoveredMessage({ text: "hi", outcome })).toBe("recovered");
    }
  });
});

/**
 * The confirmation the overlay shows for each verdict. An insert whose
 * clipboard is being handed back must never say "copied" — that sends the
 * user to ⌘V for text that is no longer there.
 */
describe("donePill", () => {
  it("says inserted and copied when the text went into the field and stayed on the clipboard", () => {
    expect(donePill("ok-copied")).toEqual({ note: "voiceTyping.insertedCopied", tone: "success" });
    expect(donePill("ok-copied-unpolished")).toEqual({
      note: "voiceTyping.insertedCopiedUnpolished",
      tone: "success",
    });
  });

  it("says only inserted when the clipboard is being put back", () => {
    expect(donePill("ok")).toEqual({ note: "voiceTyping.inserted", tone: "success" });
    expect(donePill("ok-unpolished")).toEqual({
      note: "voiceTyping.insertedUnpolished",
      tone: "success",
    });
  });

  it("names the paste key when the text was left on the clipboard", () => {
    expect(donePill("clipboard-only")).toEqual({
      note: "voiceTyping.pasteBlocked",
      tone: "warning",
    });
  });

  it("says copied when an Undo put the text on the clipboard", () => {
    expect(donePill("recovered")).toEqual({ note: "voiceTyping.copied", tone: "success" });
    expect(donePill("recovered-unpolished")).toEqual({
      note: "voiceTyping.copiedUnpolished",
      tone: "success",
    });
  });

  it("has no pill for the verdicts with their own note, or before there is one", () => {
    for (const verdict of ["empty", "nothing", "copied", null, "unknown"]) {
      expect(donePill(verdict)).toBeNull();
    }
  });

  it("has a pill for every delivery that put text somewhere", () => {
    for (const outcome of ["polished", "off", "failed", "timedOut"] as const) {
      for (const pasted of [true, false]) {
        for (const copied of [true, false]) {
          expect(donePill(doneMessage({ text: "hi", pasted, copied, outcome }))).not.toBeNull();
        }
      }
      expect(donePill(recoveredMessage({ text: "hi", outcome }))).not.toBeNull();
    }
  });
});

describe("formatCountdown", () => {
  it("counts the last minute down in m:ss, rounding up", async () => {
    const { formatCountdown } = await import("./overlay");
    expect(formatCountdown(60_000)).toBe("1:00");
    expect(formatCountdown(59_001)).toBe("1:00");
    expect(formatCountdown(42_000)).toBe("0:42");
    expect(formatCountdown(100)).toBe("0:01");
    expect(formatCountdown(-5)).toBe("0:00");
  });
});
