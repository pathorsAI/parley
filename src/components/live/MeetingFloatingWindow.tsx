import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CalendarDays,
  Captions,
  Check,
  GripVertical,
  Lightbulb,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Minus,
  NotebookPen,
  Pause,
  Play,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useStore } from "../../lib/store";
import {
  COMPACT_BELOW,
  MINI_HEIGHT,
  MINI_LINE,
  MINI_MIN_HEIGHT,
  dragWindowFrom,
  holdMiniMinHeight,
  setMeetingMini,
  growFromCompactWindow,
  minimizeMeetingWindow,
  setMiniHeight,
  useMiniDocking,
} from "../../lib/meeting/floatingWindow";
import { meetingZoomFallback, toggleZoom, useTrackRestoreFrame } from "../../lib/window/zoom";
import { useMeetingElapsed } from "../../lib/meeting/elapsed";
import { meetingCommand, toggleMeetingTodo } from "../../lib/meeting/meetingWindow";
import { meetingBackgroundOf } from "../../lib/history/meetingNotes";
import { isPlaybookEmpty } from "../../lib/meeting/playbook";
import { useCommandShortcut } from "../../lib/commands/bind";
import { isTauri } from "../../lib/platform";
import { log } from "../../lib/log";
import { useI18n } from "../../i18n";
import { CancelMeetingDialog } from "../TitleBar";
import { MicChip } from "../MicChip";
import { TranscriptPanel } from "../TranscriptPanel";
import { displaySpeakerLabel, labelContextOf } from "../../lib/speakers/labels";
import { DestinationField } from "../DestinationSheet";
import { useMeetingDestination } from "../useMeetingDestination";
import {
  LiveSuggestionFeed,
  LiveSuggestSwitch,
  OpeningAgendaBar,
  useLiveSuggestionCard,
} from "./LiveSuggestion";
import { AskBox, AskThread } from "./AskCoach";
import { useCoachAsk } from "./coachAsk";
import { NotesEditor } from "./NotesEditor";
import { LiveBanners } from "./LiveScreen";
import { useTabShortcuts } from "../../lib/commands/tabs";
import { listenEvent } from "../../lib/ipc/events";
import { DEV_SESSION } from "../../lib/cloud/devSession";
import { TRIAL_MINI_EVENT } from "../../lib/devControl";

type Tab = "notes" | "transcript" | "coach" | "suggest";

/** 2026/10/30 — the meeting's day, in the frame's numeric form. */
function meetingDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

async function startResize() {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().startResizeDragging("SouthEast");
  } catch (error) {
    log.warn("meeting: floating window resize failed", { error: String(error) });
  }
}

/** True while the window is dragged smaller than the full layout fits. */
function useCompact(): boolean {
  const measure = () =>
    globalThis.innerWidth < COMPACT_BELOW.width || globalThis.innerHeight < COMPACT_BELOW.height;
  const [compact, setCompact] = useState(measure);
  useEffect(() => {
    const onResize = () => setCompact(measure());
    globalThis.addEventListener("resize", onResize);
    return () => globalThis.removeEventListener("resize", onResize);
  }, []);
  return compact;
}

/** The recording clock: a red dot + elapsed on grey; paused, the dot goes
 *  grey and still, with 已暫停. Red is the only colour a running meeting wears. */
function RecordingClock({ withLabel = true }: Readonly<{ withLabel?: boolean }>) {
  const { t } = useI18n();
  const status = useStore((s) => s.meetingStatus);
  const startedAt = useStore((s) => s.meetingStartedAt);
  const paused = status === "paused";
  const elapsed = useMeetingElapsed(status === "recording" || paused, paused, startedAt);
  return (
    <span
      className={`pointer-events-none inline-flex shrink-0 items-center gap-2 rounded-full px-3 py-1 ${
        paused ? "bg-muted text-muted-foreground" : "bg-muted text-foreground"
      }`}
    >
      <span
        aria-hidden
        className={`size-2 rounded-full ${paused ? "bg-muted-foreground/60" : "animate-pulse bg-recording"}`}
      />
      <span className="font-display text-sm font-semibold tabular-nums">{elapsed}</span>
      {paused && withLabel && <span className="text-xs font-medium">{t("titlebar.paused")}</span>}
    </span>
  );
}

/**
 * The transcript's latest lines, for the mini window. However tall the window
 * is dragged, the lines show whole: the view is a whole number of 22px lines
 * tall, bottom-aligned, and the rest of the height is left above it.
 */
function MiniTranscript() {
  const { t } = useI18n();
  const segments = useStore((s) => s.segments);
  const labelCtx = useMemo(() => labelContextOf(segments), [segments]);
  const names = useStore((s) => s.speakerNames);
  const boxRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(1);
  const lines = useMemo(
    () =>
      segments
        .filter((s) => s.text.trim())
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
        .slice(-20),
    [segments],
  );
  const lastText = lines.length ? lines[lines.length - 1].text : "";

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(([entry]) =>
      setRows(Math.max(1, Math.floor(entry.contentRect.height / MINI_LINE))),
    );
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // Pinned to the newest line, which the view's whole-line height keeps whole.
  useEffect(() => {
    const view = viewRef.current;
    if (view) view.scrollTop = view.scrollHeight;
  }, [rows, lines.length, lastText]);

  return (
    // Selectable, so a line can be copied: not a drag handle like the rest
    // of the mini window.
    <div
      ref={boxRef}
      data-no-drag
      className="flex min-h-0 flex-1 cursor-text select-text flex-col justify-end overflow-hidden px-3 py-2"
    >
      <div ref={viewRef} style={{ height: rows * MINI_LINE }} className="shrink-0 overflow-hidden">
        {lines.length ? (
          lines.map((seg) => (
            <p key={seg.id} className="text-sm leading-[22px] text-foreground">
              {/* align-top: the smaller name must not grow the 22px line box. */}
              <span className="mr-1.5 align-top text-xs leading-[22px] font-semibold text-primary">
                {displaySpeakerLabel(seg, names, t, labelCtx)}
              </span>
              {seg.text}
            </p>
          ))
        ) : (
          <p className="truncate text-sm leading-[22px] text-muted-foreground">{t("meeting.listening")}</p>
        )}
      </div>
    </div>
  );
}

/** The mini window's notes: the same notes as the 筆記 tab, in a small box. */
function MiniNotes() {
  return <NotesEditor compact />;
}

/** Left to right, in both layouts. 建議 only for a meeting from a draft: the
 *  draft is what live suggestions suggest from. */
const TAB_ORDER: readonly Tab[] = ["notes", "transcript", "coach"];
const TAB_ORDER_WITH_DRAFT: readonly Tab[] = [...TAB_ORDER, "suggest"];

const TAB_ICONS: Record<Tab, typeof Captions> = {
  notes: NotebookPen,
  transcript: Captions,
  coach: Sparkles,
  suggest: Lightbulb,
};

/** The meeting was started from a draft. */
function useFromDraft(): boolean {
  return useStore((s) => s.meetingDraftId != null);
}

/** The meeting's tabs, left to right. */
function useTabOrder(): readonly Tab[] {
  return useFromDraft() ? TAB_ORDER_WITH_DRAFT : TAB_ORDER;
}

/** A suggestion is up while the 建議 tab is not: a dot on the tab says so. */
function useSuggestDot(tab: Tab): boolean {
  return useLiveSuggestionCard() != null && tab !== "suggest";
}

/** The 建議 tab's body: the switch, the agenda's opening items, the list. */
function SuggestPanel({ compact = false }: Readonly<{ compact?: boolean }>) {
  return (
    <>
      <LiveSuggestSwitch compact={compact} />
      <OpeningAgendaBar compact={compact} className={compact ? "mx-1.5 mt-1.5" : "mx-3 mt-3"} />
      <LiveSuggestionFeed compact={compact} />
    </>
  );
}

/**
 * The mini window ("小窗"): the window shrunk to one row — the clock, the
 * mic mute, the three tabs as icons, expand — over a small view of the tab it
 * shrank from: the notes box, the transcript's last lines, or the coach's
 * suggestions so far (the current one lit, the earlier ones dimmed above
 * it). The window's height follows the tab. Dragged
 * from anywhere that is not a control; brought near the screen's top edge,
 * it snaps to the nearer dock — under the notch or the top-right
 * corner — like a magnet.
 *
 * `fixed`: the full window dragged small shows this view too, at the size it
 * was dragged to — so the window is never resized under the user.
 */
function MiniWindow({
  tab,
  onTab,
  onExpand,
  fixed = false,
}: Readonly<{ tab: Tab; onTab: (tab: Tab) => void; onExpand: () => void; fixed?: boolean }>) {
  const { t } = useI18n();
  useMiniDocking(!fixed);
  const tabs = useTabOrder();
  const dot = useSuggestDot(tab);

  // Only a change of tab resizes the window: on mount it already has the size
  // the shrink gave it, and resizing then raced the shrink's reading of the
  // size to restore later.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      // Still hold its tab's least height: never half a line of transcript.
      if (!fixed) void holdMiniMinHeight(MINI_MIN_HEIGHT[tab]);
      return;
    }
    if (!fixed) void setMiniHeight(miniHeight(tab), MINI_MIN_HEIGHT[tab]);
  }, [tab, fixed]);

  return (
    <div
      role="dialog"
      aria-label={t("floating.mini")}
      onMouseDown={(e) => dragWindowFrom(e)}
      className="flex h-full min-h-0 w-full flex-1 select-none flex-col bg-background"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 pr-1.5 pl-2" title={fixed ? undefined : t("floating.dockHint")}>
        <DragGrip />
        <RecordingClock withLabel={false} />
        <div className="h-full min-w-0 flex-1" />
        <MicMuteButton iconOnly />
        <div role="tablist" aria-label={t("floating.tabsLabel")} className="flex shrink-0 items-center rounded-lg bg-muted/50 p-0.5">
          {tabs.map((k) => {
            const Icon = TAB_ICONS[k];
            return (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                aria-label={t(`floating.tabs.${k}`)}
                title={t(`floating.tabs.${k}`)}
                onClick={() => onTab(k)}
                className={`relative grid size-7 place-items-center rounded-md transition-colors ${
                  tab === k ? "bg-background text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="size-3.5" />
                {k === "suggest" && dot && (
                  <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label={t("floating.expand")}
          title={t("floating.expand")}
          onClick={onExpand}
          className="grid size-8 shrink-0 place-items-center rounded-md text-foreground/80 transition-colors hover:bg-muted"
        >
          <Maximize2 className="size-3.5" />
        </button>
      </div>
      {tab === "suggest" && (
        // Scrollable and selectable, like the transcript: not a drag handle.
        <div data-no-drag className="flex min-h-0 flex-1 cursor-text select-text flex-col border-t">
          <SuggestPanel compact />
        </div>
      )}
      {tab === "coach" && (
        <div data-no-drag className="flex min-h-0 flex-1 flex-col border-t">
          <AskThread compact />
          <div className="flex shrink-0 px-2 pt-1 pb-2">
            <AskBox compact onAsked={() => {}} />
          </div>
        </div>
      )}
      {tab === "transcript" && (
        <div className="flex min-h-0 flex-1 flex-col border-t">
          <MiniTranscript />
        </div>
      )}
      {tab === "notes" && (
        <div className="flex min-h-0 flex-1 flex-col border-t">
          <MiniNotes />
        </div>
      )}
    </div>
  );
}

/** The mini window's height for `tab`. */
function miniHeight(tab: Tab): number {
  return MINI_HEIGHT[tab];
}

/**
 * Mute / unmute this computer's microphone for the running meeting: while
 * muted, nothing said here is recorded or transcribed, and the other side
 * carries on. Red while muted — it is the one state worth noticing. The main
 * window owns the capture, so the press travels there as a command.
 * `iconOnly`: the mini window's row.
 */
function MicMuteButton({ iconOnly = false }: Readonly<{ iconOnly?: boolean }>) {
  const { t } = useI18n();
  const muted = useStore((s) => s.meetingMicMuted);
  const active = useStore((s) => s.meetingStatus === "recording" || s.meetingStatus === "paused");
  const label = muted ? t("titlebar.unmute") : t("titlebar.mute");
  const Icon = muted ? MicOff : Mic;
  const quiet = iconOnly
    ? "text-foreground/80 hover:bg-muted"
    : "bg-muted text-muted-foreground hover:bg-accent hover:text-foreground";
  const tone = muted ? "bg-recording/10 text-recording hover:bg-recording/15" : quiet;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={muted}
      disabled={!active}
      onClick={() => meetingCommand("toggleMicMute")}
      className={`flex shrink-0 items-center justify-center gap-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
        iconOnly ? "size-8 rounded-md" : "h-8 rounded-lg pr-3 pl-2.5"
      } ${tone}`}
    >
      <Icon className="size-3.5" />
      {!iconOnly && (muted ? t("titlebar.muted") : t("titlebar.mute"))}
    </button>
  );
}


/** The six-dot handle the window drags by (as does any bare spot around it):
 *  an open hand over it, a closed one while dragging. */
function DragGrip() {
  return (
    <GripVertical
      aria-hidden
      className="size-3.5 shrink-0 cursor-grab text-muted-foreground/70 active:cursor-grabbing"
    />
  );
}

/** Double-clicking the full layout's title bar fills the screen, or goes back
 *  to the frame the window had before (lib/window/zoom.ts). */
function zoomMeetingWindow() {
  void toggleZoom(meetingZoomFallback);
}

/** Frames worth zooming back to: the full layout's, never the mini window's
 *  or one dragged small enough to turn compact. */
function isFullLayoutFrame(frame: { width: number; height: number }): boolean {
  return frame.width >= COMPACT_BELOW.width && frame.height >= COMPACT_BELOW.height;
}

/** Title bar: drag handle, the recording clock, the mic, then — smallest to
 *  largest — minimize into the Dock, shrink to the mini window, and close. */
function FloatingTitleBar({
  onClose,
  onCollapse,
}: Readonly<{ onClose: () => void; onCollapse: () => void }>) {
  const { t } = useI18n();

  return (
    <header
      onMouseDown={(e) => dragWindowFrom(e, { onDoubleClick: zoomMeetingWindow })}
      className="flex h-[50px] shrink-0 items-center gap-2.5 border-b pl-4 pr-3"
    >
      <DragGrip />
      <RecordingClock />
      <div className="h-full min-w-0 flex-1" />
      <MicChip shrink />
      <div className="flex shrink-0 items-center gap-1 pl-2">
        <button
          type="button"
          aria-label={t("floating.minimize")}
          title={t("floating.minimize")}
          onClick={() => void minimizeMeetingWindow()}
          className="grid size-8 place-items-center rounded-md text-foreground/80 transition-colors hover:bg-muted"
        >
          <Minus className="size-4" />
        </button>
        <button
          type="button"
          aria-label={t("floating.collapse")}
          title={t("floating.collapse")}
          onClick={onCollapse}
          className="grid size-8 place-items-center rounded-md text-foreground/80 transition-colors hover:bg-muted"
        >
          <Minimize2 className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={t("titlebar.cancelMeeting")}
          title={t("titlebar.cancelMeeting")}
          onClick={onClose}
          className="grid size-8 place-items-center rounded-md text-foreground/80 transition-colors hover:bg-muted"
        >
          <X className="size-4" />
        </button>
      </div>
    </header>
  );
}

/** The meeting's name, day and folder, under the title bar. */
function MeetingHeading() {
  const { t } = useI18n();
  const title = useStore((s) => s.meetingTitle);
  const setTitle = useStore((s) => s.setMeetingTitle);
  const startedAt = useStore((s) => s.meetingStartedAt);
  const { destination, mode, fresh, pickDestination } = useMeetingDestination();

  return (
    <div className="flex shrink-0 flex-col gap-2 px-5 pt-5">
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t("floating.untitled")}
        aria-label={t("floating.titleLabel")}
        className="w-full min-w-0 bg-transparent text-2xl leading-[1.6] text-foreground outline-none placeholder:text-foreground/40"
      />
      <div className="flex items-center gap-2">
        <span className="inline-flex h-6 items-center gap-2 rounded-md bg-muted/30 px-2 text-xs text-primary">
          <CalendarDays className="size-3" />
          {meetingDate(startedAt ?? Date.now())}
        </span>
        <DestinationField
          gateOnSync
          verb="save"
          title={t("dest.title.save")}
          value={destination}
          mode={mode}
          fresh={fresh}
          onChange={pickDestination}
          chip={{ empty: t("floating.addFolder") }}
        />
      </div>
    </div>
  );
}

/** 筆記: a rich-text pad (Markdown underneath) — lists, to-dos, headings as
 *  you type. Saved with the recording as part of its context. */
function NotesPad() {
  return <NotesEditor />;
}

/** A small heading over one part of the meeting draft panel. */
function DraftSectionLabel({ children }: Readonly<{ children: ReactNode }>) {
  return <span className="text-xs font-medium text-muted-foreground">{children}</span>;
}

/**
 * The running meeting's draft, opened from the button beside the tabs: what
 * the meeting draft sheet set up, minus what the window already shows (name
 * and folder in its heading; the time no longer matters once it runs).
 * The background and the playbook are READ-ONLY: once the meeting is
 * recording, they are what was prepared, to glance at, not to rewrite
 * mid-call. The agenda is still ticked as it is covered — a click travels to
 * the main window as toggleMeetingTodo, which owns the list. Kept short (14rem) and scrolls inside,
 * so a tall draft never pushes the tabs out of a small window.
 */
function MeetingDraftPanel({ onDone }: Readonly<{ onDone: () => void }>) {
  const { t } = useI18n();
  const todos = useStore((s) => s.todos);
  const playbook = useStore((s) => s.meetingPlaybook);
  const background = useStore((s) => meetingBackgroundOf(s.meetingContext)).trim();
  return (
    <div className="mx-5 mt-4 flex max-h-56 shrink-0 flex-col gap-3 overflow-y-auto rounded-lg border p-3">
      <span className="text-xs font-medium">{t("draft.title")}</span>
      <div className="flex flex-col gap-1">
        <DraftSectionLabel>{t("draft.context")}</DraftSectionLabel>
        {background ? (
          <p className="whitespace-pre-wrap text-sm leading-snug">{background}</p>
        ) : (
          <p className="text-sm text-muted-foreground">{t("floating.noBackground")}</p>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <DraftSectionLabel>{t("draft.agenda")}</DraftSectionLabel>
        {todos.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("floating.noAgenda")}</p>
        ) : (
          <div className="-mx-1.5 flex flex-col gap-0.5">
            {todos.map((todo) => (
              <label
                key={todo.id}
                className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={todo.done}
                  onChange={() => toggleMeetingTodo(todo.id)}
                />
                <span className="mt-0.5 shrink-0 text-muted-foreground">
                  {todo.done ? <Check className="size-4 text-success-foreground" /> : <Square className="size-4" />}
                </span>
                <span
                  className={`flex-1 text-sm leading-snug ${todo.done ? "text-muted-foreground line-through" : ""}`}
                >
                  {todo.text}
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
      {!isPlaybookEmpty(playbook) && (
        <div className="flex flex-col gap-2">
          <DraftSectionLabel>{t("draft.section.playbook")}</DraftSectionLabel>
          {playbook.branches.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">{t("draft.playbook.branches")}</span>
              <ul className="flex flex-col gap-1">
                {playbook.branches.map((b) => (
                  <li key={b.id} className="text-sm leading-snug">
                    {b.when}
                    <span aria-hidden className="mx-1.5 text-muted-foreground">
                      →
                    </span>
                    {b.then}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {playbook.topics.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-muted-foreground">{t("draft.playbook.topics")}</span>
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {playbook.topics.map((topic) => (
                  <li key={topic.id} className="text-sm leading-snug">
                    {topic.text}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={onDone}
        className="self-end rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted/50"
      >
        {t("common.close")}
      </button>
    </div>
  );
}

/** One tab of the segmented strip: the selected one rises into the panel. */
function TabButton({
  active,
  label,
  onClick,
  dot = false,
}: Readonly<{ active: boolean; label: string; onClick: () => void; dot?: boolean }>) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`flex flex-1 items-center justify-center gap-1.5 text-sm transition-colors ${
        active
          ? "rounded-t-lg bg-muted/50 pt-3 pb-4 font-bold text-primary"
          : "rounded-[9px] pt-3 pb-3.5 font-medium text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
      {dot && <span aria-hidden className="size-1.5 rounded-full bg-primary" />}
    </button>
  );
}

/**
 * The meeting, as the floating window the app becomes while it records
 * (useFloatingMeetingWindow): name and folder on top, notes / transcript /
 * coach (and 建議, for a meeting from a draft) in tabs, and pause, mic mute,
 * the ask box and end along the bottom. The draft itself is not here: it was
 * set before the meeting, and nothing in this window shows or edits it.
 */
export function MeetingFloatingWindow() {
  const { t } = useI18n();
  const status = useStore((s) => s.meetingStatus);
  const finalizing = useStore((s) => s.isFinalizingMeeting);
  const liveMeetingId = useStore((s) => s.liveMeetingId);
  const fromDraft = useFromDraft();
  const tabs = useTabOrder();
  // A meeting from a draft opens on 建議, where its suggestions run.
  const [tab, setTab] = useState<Tab>(() => (useStore.getState().meetingDraftId ? "suggest" : "transcript"));
  const dot = useSuggestDot(tab);
  // ⌘1–⌘4 / ⌘← ⌘→ in both layouts — the mini strip shares this state.
  useTabShortcuts(tabs, tab, setTab);
  const [draftOpen, setDraftOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [mini, setMini] = useState(false);
  const compact = useCompact();
  const busyRef = useRef(false);
  // What a double click on the title bar zooms back to.
  useTrackRestoreFrame(true, isFullLayoutFrame);
  const meetingActive = status === "recording" || status === "paused";
  const paused = status === "paused";

  const togglePause = () => meetingCommand("togglePause");
  useCommandShortcut("meeting.togglePause", togglePause, { enabled: meetingActive });
  // ⌘J: the ask box, its quick questions open. In the small layouts it is on
  // the 教練 tab, so go there first.
  useCommandShortcut(
    "meeting.askCoach",
    () => {
      if (mini || compact) setTab("coach");
      useCoachAsk.getState().requestFocus();
    },
    { enabled: meetingActive },
  );

  /** End / cancel run in the main window (it records); send each once. */
  function once(cmd: "end" | "cancel") {
    if (busyRef.current) return;
    busyRef.current = true;
    meetingCommand(cmd);
  }
  // A new meeting in the same window can be ended again, asks the coach afresh,
  // and — the window is made once and kept between meetings — opens on 建議
  // again when it comes from a draft, whatever tab the last one ended on.
  useEffect(() => {
    busyRef.current = false;
    useCoachAsk.getState().reset();
  }, [liveMeetingId]);
  useEffect(() => {
    if (!liveMeetingId) return;
    setTab(fromDraft ? "suggest" : "transcript");
  }, [liveMeetingId, fromDraft]);

  /** Resize first, then swap the view: the window is measured (on the way
   *  in) before anything shrinks it, and the full layout never renders into
   *  a mini-sized window on the way out. */
  // Trial builds only: the test harness shrinks and grows the window.
  useEffect(() => {
    if (!DEV_SESSION) return;
    let unlisten: (() => void) | undefined;
    void listenEvent<{ on: boolean }>(TRIAL_MINI_EVENT, (e) => void toggleMini(e.payload.on)).then((fn) => (unlisten = fn));
    return () => unlisten?.();
  });

  async function toggleMini(on: boolean) {
    await setMeetingMini(on, miniHeight(tab), MINI_MIN_HEIGHT[tab]);
    setMini(on);
  }

  if (mini) return <MiniWindow tab={tab} onTab={setTab} onExpand={() => void toggleMini(false)} />;
  // Out of the full window dragged small: back to the frame's size.
  if (compact) return <MiniWindow fixed tab={tab} onTab={setTab} onExpand={() => void growFromCompactWindow()} />;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-background">
      <FloatingTitleBar onClose={() => setConfirmCancel(true)} onCollapse={() => void toggleMini(true)} />
      <LiveBanners />
      <MeetingHeading />

      {draftOpen && <MeetingDraftPanel onDone={() => setDraftOpen(false)} />}

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-start gap-2 px-4 pt-5">
          <div role="tablist" aria-label={t("floating.tabsLabel")} className="flex flex-1 self-stretch">
            <TabButton active={tab === "notes"} label={t("floating.tabs.notes")} onClick={() => setTab("notes")} />
            <TabButton
              active={tab === "transcript"}
              label={t("floating.tabs.transcript")}
              onClick={() => setTab("transcript")}
            />
            <TabButton
              active={tab === "coach"}
              label={t("floating.tabs.coach")}
              onClick={() => setTab("coach")}
            />
            {fromDraft && (
              <TabButton
                active={tab === "suggest"}
                label={t("floating.tabs.suggest")}
                onClick={() => setTab("suggest")}
                dot={dot}
              />
            )}
          </div>
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={t("draft.title")}
                  aria-pressed={draftOpen}
                  onClick={() => setDraftOpen((v) => !v)}
                  className={`grid size-9 shrink-0 place-items-center rounded-[10px] border transition-colors hover:bg-muted ${
                    draftOpen ? "border-primary/40 bg-primary/10 text-primary" : "bg-background text-foreground/80"
                  }`}
                >
                  <NotebookPen className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("draft.title")}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-5">
          {/* 筆記 sits flush on the panel's left edge, so while it is the raised
              tab that corner stays square and the two read as one surface. */}
          <div
            className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-muted/50 ${
              tab === "notes" ? "rounded-tl-none" : ""
            }`}
          >
            {tab === "transcript" && <TranscriptPanel variant="floating" />}
            {tab === "notes" && <NotesPad />}
            {tab === "coach" && <AskThread />}
            {tab === "suggest" && <SuggestPanel />}
          </div>
        </div>
      </div>

      <footer className="flex shrink-0 items-center gap-2 border-t px-4 py-3">
        {/* Quiet by default — grey buttons, black and white. The only colour
            is meaning: 繼續 tinted in the primary blue (the one thing to do
            while paused, light so it sits with its grey neighbours) and 結束's red square (the recording's colour). */}
        <button
          type="button"
          onClick={togglePause}
          disabled={!meetingActive}
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-lg pr-3 pl-2.5 text-sm font-medium transition-colors disabled:opacity-50 ${
            paused
              ? "bg-primary/10 text-primary hover:bg-primary/15"
              : "bg-muted text-muted-foreground hover:bg-accent hover:text-foreground"
          }`}
        >
          {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          {paused ? t("titlebar.resume") : t("titlebar.pause")}
        </button>
        <MicMuteButton />
        <AskBox onAsked={() => setTab("coach")} />
        <button
          type="button"
          onClick={() => once("end")}
          disabled={!meetingActive || finalizing}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg pr-3 pl-2.5 text-sm font-medium bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60"
        >
          {finalizing ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Square className="size-3 fill-recording text-recording" />
          )}
          {t("titlebar.end")}
        </button>
      </footer>

      <button
        type="button"
        aria-label={t("floating.resize")}
        title={t("floating.resize")}
        onMouseDown={(e) => {
          e.preventDefault();
          void startResize();
        }}
        className="absolute right-1 bottom-1 size-3 cursor-se-resize text-muted-foreground/70"
      >
        <svg viewBox="0 0 10 10" aria-hidden className="size-full">
          <path d="M9 3 L3 9 M9 6.5 L6.5 9" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
        </svg>
      </button>

      {confirmCancel && (
        <CancelMeetingDialog
          t={t}
          onKeep={() => setConfirmCancel(false)}
          onConfirm={() => {
            setConfirmCancel(false);
            once("cancel");
          }}
        />
      )}
    </div>
  );
}
