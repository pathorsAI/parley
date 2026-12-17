import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createDebouncer } from "./debounce";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createDebouncer maxWait", () => {
  it("still runs once things go quiet, ms after the last schedule", () => {
    const fn = vi.fn();
    const d = createDebouncer(600, { maxWait: 1500 });
    d.schedule(fn);
    vi.advanceTimersByTime(400);
    d.schedule(fn);
    vi.advanceTimersByTime(599);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("runs no later than maxWait after the first schedule of a steady stream", () => {
    const fn = vi.fn();
    const d = createDebouncer(600, { maxWait: 1500 });
    for (let t = 0; t < 1500; t += 150) {
      d.schedule(fn);
      vi.advanceTimersByTime(150);
    }
    expect(fn).toHaveBeenCalledTimes(1);
    // The next burst gets its own max-wait window.
    d.schedule(fn);
    vi.advanceTimersByTime(600);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("without maxWait, a steady stream keeps postponing the call", () => {
    const fn = vi.fn();
    const d = createDebouncer(600);
    for (let t = 0; t < 3000; t += 150) {
      d.schedule(fn);
      vi.advanceTimersByTime(150);
    }
    expect(fn).not.toHaveBeenCalled();
  });
});
