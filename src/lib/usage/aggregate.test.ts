import { describe, expect, it } from "vitest";
import { aggregateUsage } from "./aggregate";
import type { UsageEvent } from "./log";

const now = new Date(2026, 2, 10, 12).getTime();
const at = (day: number, hour = 0) => new Date(2026, 2, day, hour).getTime();

function event(ts: number, kind: UsageEvent["kind"], usage: Partial<UsageEvent> = {}): UsageEvent {
  return { ts, kind, category: "", provider: "", model: "", costUsd: 42, ...usage };
}

describe("aggregateUsage", () => {
  it("sums local counts from midnight today up to now", () => {
    const result = aggregateUsage([
      event(at(9, 23), "stt", { seconds: 600 }),
      event(at(10), "stt", { seconds: 35 }),
      event(at(10, 7), "stt", { seconds: 10 }),
      event(at(10, 8), "llm", { inputTokens: 900, outputTokens: 100, cachedInputTokens: 200 }),
      event(at(10, 9), "llm", { outputTokens: 5 }),
      event(at(10, 13), "llm", { inputTokens: 500 }),
    ], "today", now);

    expect(result).toEqual({
      minutes: 0.75,
      tokens: 1005,
      hasEvents: true,
      days: [{ day: at(10), minutes: 0.75, tokens: 1005 }],
    });
  });

  it.each([["7d", 7], ["30d", 30]] as const)(
    "fills %s with consecutive local days including zeroes",
    (period, count) => {
      const start = 11 - count;
      const result = aggregateUsage([
        event(at(start, 8), "stt", { seconds: 120 }),
        event(at(start - 1, 23), "stt", { seconds: 300 }),
        event(at(10), "llm", { inputTokens: 8 }),
      ], period, now);

      expect(result.days.map(({ day }) => day)).toEqual(
        Array.from({ length: count }, (_, i) => at(start + i)),
      );
      expect(result.days[0]).toEqual({ day: at(start), minutes: 2, tokens: 0 });
      expect(result.days[1]).toEqual({ day: at(start + 1), minutes: 0, tokens: 0 });
      expect(result.days[count - 1]).toEqual({ day: at(10), minutes: 0, tokens: 8 });
      expect(result).toMatchObject({ minutes: 2, tokens: 8, hasEvents: true });
    },
  );

  it("starts all-time at the earliest event and keeps gaps through today", () => {
    const result = aggregateUsage([
      event(at(8, 5), "llm", { inputTokens: 8 }),
      event(at(6, 21), "stt", { seconds: 90 }),
    ], "all", now);

    expect(result.days).toEqual([
      { day: at(6), minutes: 1.5, tokens: 0 },
      { day: at(7), minutes: 0, tokens: 0 },
      { day: at(8), minutes: 0, tokens: 8 },
      { day: at(9), minutes: 0, tokens: 0 },
      { day: at(10), minutes: 0, tokens: 0 },
    ]);
    expect(result).toMatchObject({ minutes: 1.5, tokens: 8, hasEvents: true });
  });

  it("returns zero totals and an empty all-time series for an empty log", () => {
    expect(aggregateUsage([], "all", now)).toEqual({
      days: [], minutes: 0, tokens: 0, hasEvents: false,
    });
    const week = aggregateUsage([], "7d", now);
    expect(week.hasEvents).toBe(false);
    expect(week.days).toHaveLength(7);
    expect(week.days.every((day) => day.minutes === 0 && day.tokens === 0)).toBe(true);
  });
});
