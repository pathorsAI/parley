import { describe, expect, it } from "vitest";
import { MAIN_MIN, MIN_VIEWPORT, sizeLimits } from "./limits";
import conf from "../../../src-tauri/tauri.conf.json";

const LAPTOP = { width: 1512, height: 982 };

describe("sizeLimits", () => {
  it("is the configured minimum up to the screen at normal zoom", () => {
    expect(sizeLimits(1, LAPTOP)).toEqual({ min: MAIN_MIN, max: LAPTOP });
  });

  it("matches the minimum the window is created with", () => {
    const [main] = conf.app.windows;
    expect(MAIN_MIN).toEqual({ width: main.minWidth, height: main.minHeight });
  });

  it("keeps the page at least MIN_VIEWPORT at every zoom step", () => {
    for (let z = 0.6; z <= 1.81; z += 0.1) {
      const { min } = sizeLimits(z, LAPTOP);
      expect(min.width / z).toBeGreaterThanOrEqual(MIN_VIEWPORT.width);
      expect(min.height / z).toBeGreaterThanOrEqual(MIN_VIEWPORT.height);
    }
  });

  it("never asks for more than the screen has", () => {
    const small = { width: 1024, height: 640 };
    const { min, max } = sizeLimits(1.8, small);
    expect(min).toEqual(small);
    expect(max).toEqual(small);
  });
});
