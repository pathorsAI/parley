import { useEffect, useMemo, useState } from "react";
import { Lightbulb, MessageCircleQuestion } from "lucide-react";
import { formatClock, useStore } from "../../lib/store";
import { useStickToBottom } from "../../lib/useStickToBottom";
import { finalTurns, liveSuggestOn, shownGroups, type ShownCard, type ShownGroup } from "../../lib/meeting/liveSuggest";
import { openingAgenda } from "../../lib/meeting/openingAgenda";
import { meetingElapsedMs } from "../../lib/store/meeting";
import { CLOUD_ENABLED } from "../../lib/flags";
import { useLiveMeeting } from "../../lib/meeting/liveSession";
import { meetingCommand } from "../../lib/meeting/meetingWindow";
import { useI18n } from "../../i18n";

/** The live suggestion on screen, or null: none, or they are off for this meeting. */
export function useLiveSuggestionCard(): ShownCard | null {
  const card = useLiveMeeting((s) => s.liveSuggestion);
  const on = useLiveMeeting(liveSuggestOn);
  if (!CLOUD_ENABLED || !on || !card || card.items.length === 0) return null;
  return card;
}

/**
 * The live suggestion (即時建議), as little as it can be: an icon, then the
 * line or lines to say — a light bulb after the other side's line, a question
 * bubble for directions in a lull. No title, no label, no reason; nothing at
 * all when there is no suggestion. It leaves on its own (cardExpired), and
 * whether it was used is read from the transcript afterwards.
 *
 * `compact`: the mini window's size.
 */
export function LiveSuggestionLines({
  card,
  compact = false,
  className = "",
}: Readonly<{ card: ShownCard; compact?: boolean; className?: string }>) {
  const Icon = card.mode === "lull" ? MessageCircleQuestion : Lightbulb;
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex shrink-0 animate-in fade-in-0 items-start gap-2 duration-200 ${className}`}
    >
      <Icon className={`${compact ? "mt-[3px] size-3" : "mt-0.5 size-3.5"} shrink-0 text-primary`} />
      <ul className="flex min-w-0 flex-1 flex-col gap-1">
        {card.items.map((item) => (
          <li key={item.key} className={`${compact ? "text-xs" : "text-sm"} leading-snug text-foreground`}>
            {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The opening, as a card: the agenda's first open items (openingAgenda.ts),
 *  re-read every few seconds so it leaves on time. Null when it is over. */
function useOpeningCard(): ShownCard | null {
  const todos = useLiveMeeting((s) => s.todos);
  const segments = useLiveMeeting((s) => s.segments);
  const status = useLiveMeeting((s) => s.meetingStatus);
  const startedAt = useLiveMeeting((s) => s.meetingStartedAt);
  const pausedAt = useLiveMeeting((s) => s.meetingPausedAt);
  const pausedTotal = useLiveMeeting((s) => s.meetingPausedTotalMs);
  const [now, setNow] = useState(() => Date.now());
  const running = status === "recording" || status === "paused";
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, [running]);
  const elapsedMs = meetingElapsedMs(
    { meetingStartedAt: startedAt, meetingPausedAt: pausedAt, meetingPausedTotalMs: pausedTotal },
    now,
  );
  const items = openingAgenda({ todos, turns: finalTurns(segments), elapsedMs, running });
  if (items.length === 0) return null;
  return {
    mode: "turn",
    atMs: 0,
    finalsAtShow: 0,
    items: items.map((t) => ({ key: `agenda:${t.id}`, kind: "question", text: t.text, source: null, confidence: 1 })),
  };
}

/**
 * The opening, held where live suggestions appear from the meeting's first
 * second: the agenda's first items, each leaving as it is ticked or said.
 * Shown with or without live suggestions on — it is the user's own agenda.
 * Nothing for a meeting without one.
 */
export function OpeningAgendaBar({
  compact = false,
  className = "mx-5 mt-3",
}: Readonly<{ compact?: boolean; className?: string }>) {
  const card = useOpeningCard();
  if (!card) return null;
  return <LiveSuggestionLines card={card} compact={compact} className={`${className} rounded-lg bg-primary/10 px-3 py-2`} />;
}

/** The full window's suggestion, between the title and the tabs so it shows on
 *  every tab (and above the main window's live screen). */
export function LiveSuggestionBar({ className = "mx-5 mt-3" }: Readonly<{ className?: string }>) {
  const card = useLiveSuggestionCard();
  if (!card) return null;
  return <LiveSuggestionLines card={card} className={`${className} rounded-lg bg-primary/10 px-3 py-2`} />;
}

/** The 即時建議 switch, the 建議 tab's first line — which only a meeting from
 *  a draft has. On from the start; off here is off for this meeting only.
 *  Needs a Parley Cloud sign-in (the suggestions are made there): without one
 *  the line says so instead. Flipped in the main window's live store
 *  (meetingWindow.ts toggleLiveSuggest). */
export function LiveSuggestSwitch({ compact = false }: Readonly<{ compact?: boolean }>) {
  const { t } = useI18n();
  const on = useLiveMeeting((s) => s.meetingLiveSuggest);
  const signedIn = useStore((s) => !!s.cloudAuth?.token);
  if (!CLOUD_ENABLED) return null;
  const row = compact ? "px-2.5 pt-1.5 text-xs" : "px-3 pt-3 text-sm";
  if (!signedIn) return <p className={`${row} shrink-0 text-muted-foreground`}>{t("liveSuggest.signIn")}</p>;
  return (
    <div className={`${row} flex shrink-0 items-center gap-2 text-foreground/80`}>
      <span id="live-suggest-switch">{t("liveSuggest.switch")}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby="live-suggest-switch"
        onClick={() => meetingCommand("toggleLiveSuggest")}
        className={`relative ml-auto inline-flex h-[18px] w-[30px] shrink-0 cursor-pointer items-center rounded-full transition-colors ${
          on ? "bg-primary" : "bg-muted-foreground/30"
        }`}
      >
        <span
          aria-hidden
          className={`size-3.5 rounded-full bg-background shadow-sm transition-transform ${
            on ? "translate-x-[14px]" : "translate-x-0.5"
          }`}
        />
      </button>
    </div>
  );
}

/**
 * The 建議 tab: every suggestion this meeting, as a running list that only
 * grows — oldest at the top, the newest at the bottom and followed while the
 * reader is there — so what was offered a few minutes ago is still there to
 * look back at. The one still current (not yet expired) stands out; the rest
 * are dimmed. Each shows when it came, its icon and its lines, nothing else.
 *
 * `compact`: the mini window's size — the same list in smaller type, so the
 * suggestions and their history stay readable with the window shrunk.
 */
export function LiveSuggestionFeed({ compact = false }: Readonly<{ compact?: boolean }>) {
  const { t } = useI18n();
  const log = useLiveMeeting((s) => s.liveSuggestLog);
  const current = useLiveMeeting((s) => s.liveSuggestion);
  const on = useLiveMeeting(liveSuggestOn);
  const groups = useMemo(() => shownGroups(log), [log]);
  const { viewportRef } = useStickToBottom([groups.length]);

  if (!CLOUD_ENABLED) return null;
  if (groups.length === 0) {
    return (
      <p className={`m-auto px-4 text-center text-muted-foreground ${compact ? "text-xs" : "max-w-60 text-sm"}`}>
        {t(on ? "liveSuggest.feedEmpty" : "liveSuggest.feedOff")}
      </p>
    );
  }
  return (
    <div ref={viewportRef} className={`min-h-0 flex-1 overflow-y-auto ${compact ? "px-1.5 py-1.5" : "px-3 py-3"}`}>
      <ol className={`flex flex-col ${compact ? "gap-0.5" : "gap-3"}`}>
        {groups.map((g) => (
          <FeedGroup
            key={`${g.atMs}-${g.mode}`}
            group={g}
            compact={compact}
            live={!!current && current.atMs === g.atMs && current.mode === g.mode}
          />
        ))}
      </ol>
    </div>
  );
}

function FeedGroup({
  group,
  live,
  compact,
}: Readonly<{ group: ShownGroup; live: boolean; compact: boolean }>) {
  const Icon = group.mode === "lull" ? MessageCircleQuestion : Lightbulb;
  return (
    <li
      className={`flex animate-in fade-in-0 items-start gap-2 transition-colors duration-500 ${
        compact ? "rounded-md px-1.5 py-1" : "rounded-lg px-2.5 py-2"
      } ${live ? "bg-primary/10" : ""}`}
    >
      <span className="mt-0.5 w-9 shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatClock(group.atMs)}</span>
      <Icon className={`mt-0.5 size-3.5 shrink-0 ${live ? "text-primary" : "text-muted-foreground"}`} />
      <ul className="flex min-w-0 flex-1 flex-col gap-1">
        {group.items.map((item) => (
          <li
            key={item.key}
            className={`${compact ? "text-xs" : "text-sm"} leading-snug transition-colors duration-500 ${
              live ? "text-foreground" : "text-muted-foreground"
            }`}
          >
            {item.text}
          </li>
        ))}
      </ul>
    </li>
  );
}
