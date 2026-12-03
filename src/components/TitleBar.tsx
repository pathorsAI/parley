import { useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  AudioLines,
  Calendar,
  ChevronDown,
  ChevronLeft,
  Eraser,
  Folder as FolderIcon,
  FolderClosed,
  History,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Pause,
  Play,
  Settings,
  Square,
  UsersRound,
  X,
} from "lucide-react";
import { useLiveStore, useStore, type AppMode } from "../lib/store";
import { usePersonalFolders, useOrgFolders } from "../lib/library/useFolders";
import { useWindowFocused, useWindowMaximized, controlWindow, type WindowAction } from "../lib/shell/windowState";
import { useMeetingElapsed } from "../lib/meeting/elapsed";
import { breadcrumbParents, type CrumbIcon, type ParentCrumb } from "../lib/library/breadcrumb";
import { leaveRecordingTo } from "../lib/nav/navigate";
import type { Settings as AppSettings } from "../lib/types";
import { isMac, isTauri } from "../lib/platform";
import { focusMeetingWindow } from "../lib/meeting/meetingWindow";
import { pressTitleBar } from "../lib/window/press";
import { mainZoomFallback, toggleZoom, useTrackRestoreFrame } from "../lib/window/zoom";
import { beginMeeting } from "../lib/meeting/start";
import { cancelActiveMeeting, endMeeting, toggleMeetingMicMute, toggleMeetingPause } from "../lib/meeting/controls";
import { useCommandShortcut } from "../lib/commands/bind";
import { openSettings } from "../lib/nav/settings";
import { useI18n } from "../i18n";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LevelMeter } from "./LevelMeter";
import { ConnectAiButton } from "./CloudMcpConnector";
import { McpStatusChip } from "./McpStatusChip";
import { MicChip } from "./MicChip";
import { StudyGenerationChip } from "./study/StudyGenerationChip";
import { isPlaybookEmpty } from "../lib/meeting/playbook";


type TFn = ReturnType<typeof useI18n>["t"];

/**
 * The bare stretches of the title bar that drag the window. Only a press
 * directly ON one of them counts (not on what sits inside it), the way a bare
 * `data-tauri-drag-region` behaves.
 *
 * Windows / Linux keep Tauri's drag region: its double click maximizes
 * natively, and WindowsControls follows that state. macOS does not: there that
 * double click would also run toggleMaximize, which does nothing useful on a
 * window macOS tiled to fill the screen — so the header drags and zooms itself
 * (onMacTitleBarPress).
 */
function dragSurface(mac: boolean): Record<string, string> {
  return mac ? { "data-drag-surface": "" } : { "data-tauri-drag-region": "" };
}

/** macOS: a press on a bare stretch of the title bar drags the window; a
 *  double click fills the screen or goes back (toggleZoom). Not in fullscreen,
 *  where there is no window to move. */
function onMacTitleBarPress(e: React.MouseEvent<HTMLElement>, fullscreen: boolean) {
  if (fullscreen) return;
  const target = e.target;
  if (!(target instanceof HTMLElement) || target.dataset.dragSurface === undefined) return;
  // No text cursor, no word selected by the double click.
  e.preventDefault();
  pressTitleBar(e, () => void toggleZoom(mainZoomFallback));
}
type Layout = AppSettings["layout"];

/** A non-empty prep draft unlocks the explicit "clear prep" menu item. */
function selectHasPrepDraft(s: ReturnType<typeof useStore.getState>): boolean {
  return (
    !!s.meetingFolderId ||
    !!s.meetingContext.trim() ||
    !!s.meetingTarget.trim() ||
    s.todos.length > 0 ||
    !isPlaybookEmpty(s.meetingPlaybook)
  );
}

/** Reserve the leading gutter for macOS traffic lights and the trailing one
 *  for Windows caption buttons; fullscreen shows no controls on either OS. */
function titleBarPadding(mac: boolean, fullscreen: boolean): string {
  const padLeft = !fullscreen && mac ? "pl-[104px]" : "pl-4";
  const padRight = !fullscreen && !mac ? "pr-[140px]" : "pr-3";
  return `${padLeft} ${padRight}`;
}

/** ONE recording pill: dot + elapsed on grey. The red dot is the only colour;
 *  paused, it goes grey and still, so a paused meeting doesn't read as a
 *  running one. Beside it, the paused label or the live mic level. */
function RecordingVitals({
  paused,
  elapsed,
  t,
}: Readonly<{ paused: boolean; elapsed: string; t: TFn }>) {
  return (
    <>
      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 ${
          paused ? "bg-muted text-muted-foreground" : "bg-muted text-foreground"
        }`}
      >
        <span
          aria-hidden
          className={`size-2 rounded-full ${
            paused ? "bg-muted-foreground/60" : "animate-pulse bg-recording"
          }`}
        />
        <span className="font-display text-[13px] font-semibold tabular-nums">{elapsed}</span>
      </span>
      {paused ? (
        <span className="text-xs font-medium text-muted-foreground">{t("titlebar.paused")}</span>
      ) : (
        <LevelMeter source="me" className="h-1.5 w-14" />
      )}
    </>
  );
}


function TrafficLights({
  focused,
  onAction,
  t,
}: Readonly<{
  focused: boolean;
  onAction: (action: WindowAction) => void;
  t: TFn;
}>) {
  const closeColor = focused ? "bg-[#FF5F57]" : "bg-[#c7c7c9] group-hover/traffic:bg-[#FF5F57] dark:bg-[#565658]";
  const minimizeColor = focused ? "bg-[#FEBC2E]" : "bg-[#c7c7c9] group-hover/traffic:bg-[#FEBC2E] dark:bg-[#565658]";
  const fullscreenColor = focused ? "bg-[#28C840]" : "bg-[#c7c7c9] group-hover/traffic:bg-[#28C840] dark:bg-[#565658]";

  return (
    <div className="group/traffic absolute left-4 top-1/2 flex -translate-y-1/2 items-center gap-2">
      <button
        type="button"
        aria-label={t("titlebar.closeWindow")}
        onClick={() => onAction("close")}
        className={`grid size-3 place-items-center rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.14)] transition-colors ${closeColor}`}
      >
        <X
          className="size-2 text-black/55 opacity-0 transition-opacity group-hover/traffic:opacity-100"
          strokeWidth={3}
        />
      </button>
      <button
        type="button"
        aria-label={t("titlebar.minimizeWindow")}
        onClick={() => onAction("minimize")}
        className={`grid size-3 place-items-center rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.14)] transition-colors ${minimizeColor}`}
      >
        <Minus
          className="size-2 text-black/55 opacity-0 transition-opacity group-hover/traffic:opacity-100"
          strokeWidth={3}
        />
      </button>
      <button
        type="button"
        aria-label={t("titlebar.fullscreenWindow")}
        onClick={() => onAction("fullscreen")}
        className={`grid size-3 place-items-center rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.14)] transition-colors ${fullscreenColor}`}
      >
        {/* Native zoom/fullscreen glyph: two filled triangles tucked into opposite corners. */}
        <svg
          viewBox="0 0 10 10"
          aria-hidden
          className="size-2 fill-current text-black/55 opacity-0 transition-opacity group-hover/traffic:opacity-100"
        >
          <path d="M1.4 1.4H6L1.4 6Z" />
          <path d="M8.6 8.6H4L8.6 4Z" />
        </svg>
      </button>
    </div>
  );
}

/** The same icon the sidebar row for that node wears. */
function CrumbGlyph({ icon }: Readonly<{ icon: CrumbIcon }>) {
  const cls = "size-3.5 shrink-0";
  switch (icon) {
    case "folder":
      return <FolderIcon className={cls} />;
    case "unassigned":
      return <FolderClosed className={cls} />;
    case "all":
      return <AudioLines className={cls} />;
    case "org":
      return <UsersRound className={cls} />;
  }
}

function crumbLabel(crumb: ParentCrumb, t: TFn): string {
  if (crumb.name !== null) return crumb.name;
  return crumb.icon === "unassigned" ? t("library.unassigned") : t("library.all");
}

/**
 * The way out of the open recording: `‹ 和運租車`, back to the node of the tree
 * it lives in. It closes the recording and opens that node (through the nav
 * stack, so ⌘[ comes back). The recording's name and its folder are the page
 * header's to show and change — repeating them here made two breadcrumbs and
 * two places to rename.
 */
function RecordingBreadcrumb({ t }: Readonly<{ t: TFn }>) {
  const loadedHistoryId = useStore((s) => s.loadedHistoryId);
  const replayReadOnly = useStore((s) => s.replayReadOnly);
  const replayFolderId = useStore((s) => s.replayFolderId);
  const librarySelection = useStore((s) => s.librarySelection);
  const personalFolders = usePersonalFolders();
  const orgFolders = useOrgFolders(
    replayReadOnly && librarySelection.kind === "org" && librarySelection.folderId
      ? librarySelection.id
      : null
  );
  const parents = breadcrumbParents({
    loadedHistoryId,
    replayReadOnly,
    replayFolderId,
    librarySelection,
    personalFolders,
    orgFolders,
  });
  const back = parents[parents.length - 1];
  if (!back) return null;
  const label = crumbLabel(back, t);

  return (
    <nav aria-label={t("replay.breadcrumb")} className="min-w-0">
      <button
        type="button"
        title={t("replay.breadcrumb.open", { name: label })}
        onClick={() => void leaveRecordingTo(back.selection)}
        className="flex min-w-0 items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronLeft aria-hidden className="size-3.5 shrink-0" />
        <CrumbGlyph icon={back.icon} />
        <span className="max-w-40 truncate">{label}</span>
      </button>
    </nav>
  );
}

/**
 * Confirm dialog for CANCELLING a live meeting — the one destructive control
 * in the recorder cluster (transcript + recording are discarded, nothing is
 * saved or analyzed), so it never fires on a single click. Portal'd for the
 * same reason as MeetingContextDialog: the titlebar's backdrop-blur makes it
 * the containing block for fixed-position descendants.
 */
export function CancelMeetingDialog({
  onConfirm,
  onKeep,
  t,
}: Readonly<{ onConfirm: () => void; onKeep: () => void; t: TFn }>) {
  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center p-6">
      <button
        type="button"
        aria-label={t("meeting.cancel.keep")}
        className="absolute inset-0 bg-black/50"
        onClick={onKeep}
      />
      <div className="relative w-full max-w-sm rounded-xl border bg-background p-4 shadow-xl">
        <h2 className="text-sm font-semibold text-foreground">{t("meeting.cancel.title")}</h2>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {t("meeting.cancel.body")}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="outline" className="h-8" onClick={onKeep}>
            {t("meeting.cancel.keep")}
          </Button>
          <Button size="sm" variant="destructive" className="h-8" onClick={onConfirm}>
            {t("meeting.cancel.confirm")}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}

/** One segment in the center switcher — a native-looking segmented control:
 *  the selected segment is a raised plain surface, never a colour fill. */
function SwitchTab({
  active,
  label,
  onClick,
}: Readonly<{ active: boolean; label: string; onClick: () => void }>) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`cursor-pointer rounded-md px-3 py-1 text-xs font-medium transition-colors ${
        active
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
    </button>
  );
}

/**
 * The center slot does ONE thing (R6): page tabs for a tense that has pages —
 * the live postures. A loaded recording's tabs (summary, actions, notes,
 * delivery, replay) live in the study page's own header, under its title, so
 * study renders nothing here. Every other route renders nothing either; "where
 * am I" is the sidebar highlight + the tense badge on the left, not a passive
 * label in a control slot.
 */
function CenterSwitcher({
  mode,
  layout,
  onLayout,
  t,
}: Readonly<{
  mode: AppMode;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  t: TFn;
}>) {
  if (mode === "live") {
    return (
      <SwitchTrack>
        {(["coach", "transcript"] as const).map((posture) => (
          <SwitchTab
            key={posture}
            active={layout === posture}
            label={t(`layout.${posture}`)}
            onClick={() => onLayout(posture)}
          />
        ))}
      </SwitchTrack>
    );
  }
  // Home and Library have no tabs, and an empty track still paints as a pill.
  return null;
}

/** The segmented control's muted track. Owned by CenterSwitcher so it only
 *  exists when there are tabs to put in it. */
function SwitchTrack({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">{children}</div>;
}

/** Pause/resume ⇄, mic mute ⇄, end (save → debrief), cancel (discard,
 *  confirm-gated). All live in both states, so 繼續／結束／取消 are always at
 *  hand. */
function RecorderCluster({
  paused,
  micMuted,
  busy,
  onTogglePause,
  onToggleMicMute,
  onEnd,
  onRequestCancel,
  t,
}: Readonly<{
  paused: boolean;
  micMuted: boolean;
  busy: boolean;
  onTogglePause: () => void;
  onToggleMicMute: () => void;
  onEnd: () => void;
  onRequestCancel: () => void;
  t: TFn;
}>) {
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={onTogglePause}
        // Held while a start/end/cancel invoke is in flight: pausing mid-start
        // could land set_meeting_paused BEFORE start_meeting resets the flag,
        // splitting UI and backend pause state.
        disabled={busy}
        // Paused, 繼續 is tinted — light blue, not solid — so it sits with
        // the grey 暫停 / 結束 buttons beside it.
        className={paused ? "h-8 border-transparent bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary" : "h-8"}
      >
        {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
        {paused ? t("titlebar.resume") : t("titlebar.pause")}
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={onToggleMicMute}
        // Held while a start/end/cancel invoke is in flight, like pause: a mute
        // landing before start_meeting resets the flag would split UI and
        // backend state (the start also re-sends it, see openCaptureSession).
        disabled={busy}
        aria-pressed={micMuted}
        // Muted reads at a glance: the recording red, tinted rather than solid,
        // in the same spirit as the paused 繼續 button.
        className={
          micMuted
            ? "h-8 border-transparent bg-recording/10 text-recording hover:bg-recording/15 hover:text-recording"
            : "h-8"
        }
      >
        {micMuted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
        {micMuted ? t("titlebar.unmute") : t("titlebar.mute")}
      </Button>
      <Button size="sm" variant="destructive" onClick={onEnd} disabled={busy} className="h-8">
        <Square className="size-3.5" />
        {t("titlebar.end")}
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="h-8 w-8 text-muted-foreground hover:text-foreground"
        aria-label={t("titlebar.cancelMeeting")}
        title={t("titlebar.cancelMeeting")}
        disabled={busy}
        onClick={onRequestCancel}
      >
        <X className="size-4" />
      </Button>
    </>
  );
}

/**
 * The trailing action for the current tense — exactly one of: drive the running
 * recorder, wait out the post-stop save, or start. Study has none: leaving a
 * recording is the breadcrumb's parent crumb at the leading edge.
 */
function PrimaryAction({
  mode,
  meetingActive,
  paused,
  micMuted,
  finalizing,
  busy,
  hasPrepDraft,
  onTogglePause,
  onToggleMicMute,
  onEnd,
  onRequestCancel,
  onStart,
  onResetPrep,
  t,
}: Readonly<{
  mode: AppMode;
  meetingActive: boolean;
  paused: boolean;
  micMuted: boolean;
  finalizing: boolean;
  busy: boolean;
  hasPrepDraft: boolean;
  onTogglePause: () => void;
  onToggleMicMute: () => void;
  onEnd: () => void;
  onRequestCancel: () => void;
  onStart: () => void;
  onResetPrep: () => void;
  t: TFn;
}>) {
  // Neither "study" nor "library" has an exit button. The library's tree is
  // always on screen, so leaving is picking somewhere else (#195); a recording
  // is left through its breadcrumb, whose parent crumb names where you land.
  if (mode === "study") return null;
  if (meetingActive) {
    return (
      <RecorderCluster
        paused={paused}
        micMuted={micMuted}
        busy={busy}
        onTogglePause={onTogglePause}
        onToggleMicMute={onToggleMicMute}
        onEnd={onEnd}
        onRequestCancel={onRequestCancel}
        t={t}
      />
    );
  }
  if (finalizing) {
    // Post-"End" save window: the recording is encoding + persisting +
    // re-diarizing off-thread. Hold a disabled spinner here (not the Start
    // button) so the seconds-long wait doesn't read as a hang or a no-op.
    return (
      <Button size="sm" variant="default" disabled className="h-8">
        <Loader2 className="size-3.5 animate-spin" />
        {t("titlebar.finalizing")}
      </Button>
    );
  }
  // One button: start (直接錄音 — record now, riding whatever prep is set;
  // the meeting draft beside it is the "prepare first" door). The chevron appears only when a prep draft from an
  // earlier call is still around, because clearing it is then the one other
  // thing you might want to do before recording.
  if (!hasPrepDraft) {
    return (
      <Button
        size="sm"
        variant="default"
        onClick={onStart}
        disabled={busy}
        className="h-8 rounded-[10px]"
      >
        <Mic className="size-3.5" />
        {t("titlebar.recordNow")}
      </Button>
    );
  }
  return (
    <div className="flex items-center">
      <Button
        size="sm"
        variant="default"
        onClick={onStart}
        disabled={busy}
        className="h-8 rounded-l-[10px] rounded-r-none"
      >
        <Mic className="size-3.5" />
        {t("titlebar.recordNow")}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon"
            variant="default"
            disabled={busy}
            aria-label={t("titlebar.startOptions")}
            className="h-8 w-6 rounded-l-none rounded-r-[10px] border-l border-primary-foreground/20"
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem onSelect={onResetPrep} className="text-muted-foreground">
            <Eraser className="size-3.5" />
            {t("titlebar.resetPrep")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Caption controls for the undecorated Windows main window: minimize /
 * maximize-or-restore / close at the trailing edge, full titlebar height, flat
 * hover — the native caption-button convention (close hovers Windows signal
 * red). The middle button follows the window's actual maximized state, so it
 * says restore once the window is maximized however that happened.
 */
function WindowsControls({
  maximized,
  onAction,
  t,
}: Readonly<{
  maximized: boolean;
  onAction: (action: WindowAction) => void;
  t: TFn;
}>) {
  const base = "grid w-11 place-items-center text-muted-foreground transition-colors";
  return (
    <div className="absolute right-0 top-0 flex h-full items-stretch">
      <button
        type="button"
        aria-label={t("titlebar.minimizeWindow")}
        onClick={() => onAction("minimize")}
        className={`${base} hover:bg-muted hover:text-foreground`}
      >
        <Minus className="size-4" strokeWidth={1.25} />
      </button>
      {/* One button, two states — the click is a toggle either way (see
          controlWindow), so the glyph and the label are all that change. The
          label matters as much as the glyph: a screen reader on a maximized
          window used to announce "maximize window". */}
      <button
        type="button"
        aria-label={maximized ? t("titlebar.restoreWindow") : t("titlebar.maximizeWindow")}
        onClick={() => onAction("maximize")}
        className={`${base} hover:bg-muted hover:text-foreground`}
      >
        {maximized ? (
          /* Windows' restore glyph: two offset squares, the back one up and to
             the right, with the overlap knocked out — so the back square is a
             path tracing only the edges the front square doesn't cover. */
          <svg viewBox="0 0 10 10" aria-hidden className="size-[10px]">
            <path
              d="M2.5 2.5V2A1.5 1.5 0 0 1 4 0.5H8A1.5 1.5 0 0 1 9.5 2V6A1.5 1.5 0 0 1 8 7.5H7.5"
              fill="none"
              stroke="currentColor"
            />
            <rect x="0.5" y="2.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden className="size-[10px]">
            <rect x="0.5" y="0.5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label={t("titlebar.closeWindow")}
        onClick={() => onAction("close")}
        className={`${base} hover:bg-[#C42B1C] hover:text-white`}
      >
        <X className="size-4" strokeWidth={1.25} />
      </button>
    </div>
  );
}

/**
 * Custom window titlebar. The main Tauri window is undecorated, so this header
 * owns both the draggable region and the window controls: macOS traffic lights
 * at the leading edge, Windows caption buttons at the trailing edge.
 *
 * In fullscreen there are no window controls (macOS hides the traffic lights and
 * reveals its own menu bar at the top edge), so we drop our controls and let
 * the logo + brand sit at the leading edge.
 */
export function TitleBar({ fullscreen = false }: Readonly<{ fullscreen?: boolean }>) {
  const { t } = useI18n();
  const focused = useWindowFocused();
  const maximized = useWindowMaximized();
  // The running meeting (the live store); the rest is this window's own.
  const status = useLiveStore((s) => s.meetingStatus);
  const isFinalizingMeeting = useLiveStore((s) => s.isFinalizingMeeting);
  const micMuted = useLiveStore((s) => s.meetingMicMuted);
  const layout = useStore((s) => s.settings.layout);
  const updateSettings = useStore((s) => s.updateSettings);
  const meetingStartedAt = useLiveStore((s) => s.meetingStartedAt);
  const appMode = useStore((s) => s.appMode);
  const openLibrary = useStore((s) => s.openLibrary);
  const resetPrep = useStore((s) => s.resetPrep);
  const setDraftOpen = useStore((s) => s.setDraftOpen);
  const hasPrepDraft = useStore(selectHasPrepDraft);
  // Guard the start/stop toggle so a rapid double-click can't fire two overlapping
  // start/stop invokes (which is what could race two transcription sessions open,
  // or interleave a stop with a start). The ref blocks re-entry synchronously
  // (before any re-render); `toggleBusy` just disables the button visually.
  const toggleBusyRef = useRef(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const recording = status === "recording";
  const paused = status === "paused";
  // Recording OR paused: the meeting owns the session (recorder controls show).
  const meetingActive = recording || paused;
  // In the desktop app a meeting lives in its own floating window
  // (meetingWindow.ts) and this title bar keeps its everyday look. The
  // recorder cluster only stands in where there is no second window (the
  // browser dev build).
  const meetingHere = meetingActive && !isTauri();
  const meetingElsewhere = (meetingActive || isFinalizingMeeting) && isTauri();
  // The browser dev build finalizes in this window (no meeting window to do it).
  const finalizingHere = isFinalizingMeeting && !isTauri();
  const studyMode = appMode === "study";

  // Vitals timer (top-left): elapsed RECORDED time, ticking 1 Hz.
  const elapsed = useMeetingElapsed(meetingActive, paused, meetingStartedAt);

  /** Run `fn` under the shared re-entrancy guard: rapid clicks across the
   *  recorder controls (start/end/cancel) can't overlap two mutating invokes. */
  async function guarded(fn: () => Promise<void>) {
    if (toggleBusyRef.current) return;
    toggleBusyRef.current = true;
    setToggleBusy(true);
    try {
      await fn();
    } finally {
      toggleBusyRef.current = false;
      setToggleBusy(false);
    }
  }

  /** Start = record right now, riding whatever prep draft is already set. */
  function start() {
    // One meeting at a time: while it runs, 直接錄音 brings its window up.
    if (meetingElsewhere) {
      void focusMeetingWindow();
      return;
    }
    void guarded(() => beginMeeting());
  }

  /** End = the meeting's natural finish: save the recording, then the study
   *  pipeline runs the debrief. (The old single stop button, renamed.) */
  async function end() {
    await guarded(endMeeting);
  }

  /** Pause/resume: no busy guard (the backend flag is idempotent). */
  const togglePause = toggleMeetingPause;
  /** Mic mute: no busy guard either (the backend flag is idempotent). */
  const toggleMicMute = toggleMeetingMicMute;

  // The keyboard reaches exactly the two recorder actions that are safe to
  // reach blind. Both are gated with `enabled` rather than a bail-out inside
  // the handler, so a chord that doesn't apply right now is genuinely unbound —
  // it falls through to whoever else wants it instead of being swallowed by a
  // preventDefault and a silent return.
  //
  // Start mirrors the Start button's own liveness EXACTLY — including the study
  // screen, where PrimaryAction offers no Start at all. Reviewing an old
  // recording and hitting ⌘R would otherwise start a live meeting on top of it,
  // and the one thing a shortcut must never do is an action the screen isn't
  // offering. ⌘R is the most reflexively-pressed chord on the platform
  // ("reload"), so every state where the button is absent or disabled has to be
  // a genuine no-op rather than a second start racing the first.
  useCommandShortcut("meeting.start", start, {
    enabled: appMode !== "study" && !meetingHere && !finalizingHere && !toggleBusy,
  });
  // Deliberately no ⌘-anything for End. Ending is not undoable, and someone
  // reaching for a refresh must not be able to stop a recording — so it stays a
  // button you have to look at. Do not "complete the symmetry" here.
  useCommandShortcut("meeting.togglePause", togglePause, { enabled: meetingHere });
  useCommandShortcut("meeting.toggleMicMute", toggleMicMute, { enabled: meetingHere });

  /** Cancel (from the confirm dialog): discard everything, back to idle. */
  async function cancel() {
    setConfirmCancel(false);
    await guarded(cancelActiveMeeting);
  }

  const mac = isMac();
  // macOS: double-clicking the title bar zooms like Chrome (lib/window/zoom.ts),
  // which needs the frame to go back to.
  useTrackRestoreFrame(mac);

  return (
    <header // NOSONAR(S6848): pointer-only window drag / double-click zoom on bare title-bar stretches; not a control, the OS window menu is the keyboard path
      {...dragSurface(mac)}
      onMouseDown={mac ? (e) => onMacTitleBarPress(e, fullscreen) : undefined}
      className={`relative grid h-[52px] shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)] items-center gap-3 border-b bg-background ${titleBarPadding(mac, fullscreen)}`}
    >
      {/* macOS traffic lights: native sizing/colours, glyphs reveal on hover of
          the whole cluster (not per-button), and the trio dims to grey when the
          window loses focus — matching the system buttons. Hidden in fullscreen,
          where macOS shows no window controls. */}
      {!fullscreen && mac && <TrafficLights focused={focused} onAction={controlWindow} t={t} />}
      {!fullscreen && !mac && (
        <WindowsControls maximized={maximized} onAction={controlWindow} t={t} />
      )}

      {/* Top-left: information, not brand (macOS's menu bar already says
          Parley) — while recording, the session vitals (rec + elapsed + mic
          level). Where the meeting saves is decided by the folder picker, so a
          second folder chip here would be a silently-losing source of truth. */}
      <div {...dragSurface(mac)} className="flex min-w-0 items-center gap-2">
        {/* The recording pill (below) is the one badge worth a fixed slot: a
            recording in progress is state you must not miss. The study tense needs no counterpart — the
            page tabs in the center already say which tense you are in,
            and a "書房" chip in front of every meeting name only pushed the name
            it was labelling out of view. The breadcrumb's parent crumb names
            where the recording lives (還沒歸檔 included) because it is the way
            OUT, not a filing prompt — filing still has ONE home, the report
            page's link bar. */}
        {studyMode && <RecordingBreadcrumb t={t} />}
        {meetingHere && <RecordingVitals paused={paused} elapsed={elapsed} t={t} />}
      </div>

      {/* Titlebar-center switcher: live shows the posture switch
          (coach/transcript); a loaded recording shows only the
          analysis-status chip (the ONE generation surface for the whole study
          tense) — its tabs sit in the page header.
          A grid column, not an absolutely-centred overlay: equal side tracks
          keep it centred, and a long breadcrumb truncates in its own track
          instead of sliding underneath the tabs. */}
      <div className="flex items-center gap-2">
        <CenterSwitcher
          mode={appMode}
          layout={layout}
          onLayout={(v) => updateSettings({ layout: v })}
          t={t}
        />
        {studyMode && <StudyGenerationChip />}
      </div>

      <div className="flex items-center gap-1.5 justify-self-end">
        {/* Which mic the next (or current) recording uses. Stays during a
            meeting to show the live level; switching is locked then. */}
        <MicChip />
        <PrimaryAction
          mode={appMode}
          meetingActive={meetingHere}
          paused={paused}
          micMuted={micMuted}
          finalizing={finalizingHere}
          busy={toggleBusy}
          hasPrepDraft={hasPrepDraft}
          onTogglePause={togglePause}
          onToggleMicMute={toggleMicMute}
          onEnd={() => void end()}
          onRequestCancel={() => setConfirmCancel(true)}
          onStart={start}
          onResetPrep={resetPrep}
          t={t}
        />
        {/* The "prepare first" door, beside the "record now" one. Offered only
            where 直接錄音 is: the study tense loads the open recording into the
            same prep fields, so a draft there would edit that recording. */}
        {!studyMode && !meetingHere && !finalizingHere && (
          <Button
            size="sm"
            variant="outline"
            className="h-8 rounded-[10px]"
            onClick={() => setDraftOpen(true)}
          >
            <Calendar className="size-3.5" />
            {t("titlebar.newDraft")}
          </Button>
        )}
        {/* 連接 AI: the whole library to the user's own AI, from any page
            (#810) — no longer on a recording's header. */}
        <ConnectAiButton />
        {confirmCancel && (
          <CancelMeetingDialog
            t={t}
            onKeep={() => setConfirmCancel(false)}
            onConfirm={() => void cancel()}
          />
        )}


        {/* The local server's activity monitor (who connected, which tools
            read or wrote what); it hides itself on the cloud route. */}
        <McpStatusChip />

        {/* History is a ROUTE in this window (#195). While a meeting runs the
            screen belongs to the call, so it is HONESTLY disabled (R2) —
            greyed with a reason — instead of looking clickable and silently
            doing nothing. The wrapping span exists because a disabled button
            has pointer-events:none — the reason-tooltip must live on a
            hoverable parent or it never shows. */}
        <span title={meetingHere ? t("titlebar.lockedWhileMeeting") : t("titlebar.history")}>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            aria-label={t("titlebar.history")}
            disabled={meetingHere}
            onClick={() => openLibrary({ kind: "personal", node: { kind: "unassigned" } })}
          >
            <History className="size-4" />
          </Button>
        </span>

        {/* Settings is its own OS window, so unlike History it never takes the
            screen from a live call — no meeting lock. This gear is the ONE
            settings entry in the app (the sidebar deliberately has none). */}
        <Button
          size="icon"
          variant="ghost"
          className="h-8 w-8"
          aria-label={t("common.settings")}
          title={t("common.settings")}
          // Arrow, not a bare reference: openSettings takes an optional
          // category, and a passed-through MouseEvent would land in it.
          onClick={() => openSettings()}
        >
          <Settings className="size-4" />
        </Button>
      </div>
    </header>
  );
};
