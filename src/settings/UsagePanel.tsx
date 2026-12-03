import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { toast } from "sonner";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "../components/ui/chart";
import { useI18n } from "../i18n";
import { useStore } from "../lib/store";
import { CLOUD_ENABLED } from "../lib/flags";
import { fetchHostedQuota } from "../lib/cloud/usage";
import type { HostedQuota } from "../lib/cloud/types";
import { PROVIDER_BY_ID } from "../lib/ai/providers";
import { sttRequiresAccount } from "../lib/transcription/registry";
import { aggregateUsage, type DailyUsage, type UsagePeriod } from "../lib/usage/aggregate";
import { readUsageEvents, type UsageEvent } from "../lib/usage/log";
import { log } from "../lib/log";

const PERIODS = ["today", "7d", "30d", "all"] as const;

export function UsagePanel() {
  const { t } = useI18n();
  const [events, setEvents] = useState<UsageEvent[]>([]);
  const [period, setPeriod] = useState<UsagePeriod>("7d");

  useEffect(() => {
    readUsageEvents().then(setEvents).catch((error) => log.warn("usage: read events failed", { error: String(error) }));
  }, []);

  const { days, minutes, tokens, hasEvents } = useMemo(
    () => aggregateUsage(events, period, Date.now()),
    [events, period],
  );

  return (
    <div className="flex flex-col gap-5">
      {CLOUD_ENABLED && <HostedQuotaMeter />}

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">{t("settings.usage.device")}</h3>
        <div className="grid w-fit grid-cols-4 rounded-md bg-muted p-0.5">
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={period === p}
              onClick={() => setPeriod(p)}
              className={`rounded-[5px] px-3 py-1 text-xs transition-colors ${
                period === p
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t(`settings.usage.period.${p}`)}
            </button>
          ))}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <UsageMetric metric="minutes" total={minutes} days={hasEvents ? days : []} />
          <UsageMetric metric="tokens" total={tokens} days={hasEvents ? days : []} />
        </div>
        {!hasEvents && (
          <p className="text-[11px] text-muted-foreground">{t("settings.usage.noData")}</p>
        )}
      </section>
    </div>
  );
}

function UsageMetric({
  metric,
  total,
  days,
}: Readonly<{ metric: "minutes" | "tokens"; total: number; days: DailyUsage[] }>) {
  const { language, t } = useI18n();
  const label = t(`settings.usage.${metric}`);
  const config = { [metric]: { label, color: "var(--chart-1)" } };
  const shortDate = new Intl.DateTimeFormat(language, { month: "short", day: "numeric" });
  const fullDate = new Intl.DateTimeFormat(language, { dateStyle: "medium" });
  const axisNumber = new Intl.NumberFormat(language, { notation: "compact", maximumFractionDigits: 1 });

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-muted/20 p-4">
      <h4 className="text-xs font-medium text-muted-foreground">{label}</h4>
      <p className="text-2xl font-semibold tabular-nums">
        {total.toLocaleString(language, { maximumFractionDigits: metric === "minutes" ? 2 : 0 })}
      </p>
      {days.length > 0 && (
        <ChartContainer config={config} className="aspect-auto h-36 w-full tabular-nums">
          <BarChart data={days} accessibilityLayer aria-label={label} margin={{ right: 8, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              dataKey="day"
              tickFormatter={(day: number) => shortDate.format(day)}
              tickLine={false}
              tickMargin={6}
              minTickGap={18}
            />
            <YAxis
              allowDecimals={metric === "minutes"}
              width={34}
              tickCount={4}
              tickFormatter={(value: number) => axisNumber.format(value)}
              tickLine={false}
              axisLine={false}
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  labelFormatter={(_, payload) => fullDate.format(Number(payload[0].payload.day))}
                />
              }
            />
            <Bar dataKey={metric} fill={`var(--color-${metric})`} maxBarSize={24} isAnimationActive={false} />
          </BarChart>
        </ChartContainer>
      )}
    </div>
  );
}

/** One labeled usage bar: `used / limit` in the caller's units, with a fill that
 *  turns red once the meter is spent. `used`/`limit` are compared raw (same
 *  unit); `format` only prettifies the displayed numbers. */
function QuotaBar({
  label,
  used,
  limit,
  format,
}: Readonly<{
  label: string;
  used: number;
  limit: number;
  format: (n: number) => string;
}>) {
  const { t } = useI18n();
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums">
          {format(used)} / {limit > 0 ? format(limit) : t("settings.usage.quota.unlimited")}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full rounded-full transition-all ${pct >= 100 ? "bg-destructive" : "bg-primary"}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Hosted-plan quota for the "parley" provider: two bars — the shared STT pool
 * (meeting + voice typing, in hours) and the LLM credit balance — plus the
 * reset date. Fetched from {CLOUD_URL}/me/usage on mount. Renders nothing unless
 * signed in AND the LLM or STT provider is "parley" (the only mode where this
 * allowance is spent). Whole block is gated by CLOUD_ENABLED at the call site.
 */
function HostedQuotaMeter() {
  const { t } = useI18n();
  const cloudAuth = useStore((s) => s.cloudAuth);
  const llmProviders = useStore((s) => s.settings.llmProviders);
  const sttProvider = useStore((s) => s.settings.transcriptionProvider);
  const [quota, setQuota] = useState<HostedQuota | null>(null);

  // The hosted allowance is spent whenever EITHER provider runs on the Parley
  // account ("parley").
  const show =
    !!cloudAuth &&
    (!!PROVIDER_BY_ID[llmProviders.realtime]?.requiresAccount ||
      !!PROVIDER_BY_ID[llmProviders.deep]?.requiresAccount ||
      sttRequiresAccount(sttProvider));

  useEffect(() => {
    if (!show) return;
    let alive = true;
    fetchHostedQuota()
      .then((q) => alive && setQuota(q))
      .catch((e) => {
        if (alive) toast.error(t("settings.usage.quota.loadFailed", { error: e instanceof Error ? e.message : String(e) }));
      });
    return () => {
      alive = false;
    };
    // Only re-fetch when visibility flips — NOT on `t`, whose identity changes every
    // render (which would loop: fetch → setQuota → render → new t → fetch → …).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show]);

  if (!show || !quota) return null;

  const resetLabel = quota.periodResetTs
    ? new Date(quota.periodResetTs).toLocaleDateString()
    : t("settings.usage.quota.unlimited");
  // Guard against an older backend that hasn't shipped a given meter yet.
  const hasStt = typeof quota.sttSecondsLimit === "number";
  const hasCredits = typeof quota.llmCreditsLimit === "number";
  const fmtHours = (seconds: number) => `${(seconds / 3600).toFixed(1)}h`;
  const fmtCredits = (n: number) => n.toFixed(n >= 10 ? 0 : 1);

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-4">
      <div className="flex items-baseline justify-between">
        <h3 className="text-xs font-semibold tracking-tight">{t("settings.usage.quota.title")}</h3>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {t("settings.usage.quota.reset")}: {resetLabel}
        </span>
      </div>
      {hasStt && (
        <QuotaBar
          label={t("settings.usage.quota.stt")}
          used={quota.sttSecondsUsed}
          limit={quota.sttSecondsLimit}
          format={fmtHours}
        />
      )}
      {hasCredits && (
        <QuotaBar
          label={t("settings.usage.quota.credits")}
          used={quota.llmCreditsUsed}
          limit={quota.llmCreditsLimit}
          format={fmtCredits}
        />
      )}
    </div>
  );
}
