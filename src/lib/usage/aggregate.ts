import type { UsageEvent } from "./log";

export type UsagePeriod = "today" | "7d" | "30d" | "all";

export interface DailyUsage {
  /** Start of the local calendar day, in epoch milliseconds. */
  day: number;
  minutes: number;
  tokens: number;
}

const PERIOD_DAYS = { today: 1, "7d": 7, "30d": 30 };

function localDay(ts: number): number {
  return new Date(ts).setHours(0, 0, 0, 0);
}

/** The bounded periods include today. All starts on the earliest recorded day. */
export function aggregateUsage(events: readonly UsageEvent[], period: UsagePeriod, now: number) {
  const start = new Date(now);
  if (period !== "all") start.setDate(start.getDate() - PERIOD_DAYS[period] + 1);
  const since = period === "all" ? Infinity : localDay(start.getTime());
  let firstDay = since;
  let seconds = 0;
  let tokens = 0;
  const byDay = new Map<number, { seconds: number; tokens: number }>();

  for (const event of events) {
    const day = localDay(event.ts);
    if (!Number.isFinite(day) || event.ts > now || (period !== "all" && day < since)) continue;
    firstDay = Math.min(firstDay, day);

    const sttSeconds = event.kind === "stt" ? event.seconds ?? 0 : 0;
    const aiTokens = event.kind === "llm" ? (event.inputTokens ?? 0) + (event.outputTokens ?? 0) : 0;
    const bucket = byDay.get(day) ?? { seconds: 0, tokens: 0 };
    bucket.seconds += sttSeconds;
    bucket.tokens += aiTokens;
    byDay.set(day, bucket);
    seconds += sttSeconds;
    tokens += aiTokens;
  }

  const days: DailyUsage[] = [];
  const cursor = new Date(firstDay);
  while (cursor.getTime() <= now) {
    const day = cursor.getTime();
    const bucket = byDay.get(day);
    days.push({ day, minutes: (bucket?.seconds ?? 0) / 60, tokens: bucket?.tokens ?? 0 });
    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(0, 0, 0, 0);
  }

  return { days, minutes: seconds / 60, tokens, hasEvents: byDay.size > 0 };
}
