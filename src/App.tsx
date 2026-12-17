import { listenForExtensions } from "./lib/extensions/bridge";
import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { exit } from "@tauri-apps/plugin-process";
import { TitleBar } from "./components/TitleBar";
import { AppShell } from "./components/shell/AppShell";
import { useMainWindowRepair } from "./lib/meeting/floatingWindow";
import { initMeetingWindowHost } from "./lib/meeting/meetingWindow";
import { Onboarding } from "./components/Onboarding";
import { AnalysisErrorDialog } from "./components/AnalysisErrorDialog";
import { WhatsNewDialog } from "./components/WhatsNewDialog";
import { UpdateRequiredDialog } from "./components/UpdateRequiredDialog";
import { toast } from "sonner";
import { Toaster } from "./components/ui/sonner";
import { IngestWizard } from "./components/IngestWizard";
import { TranscriptImportDialog } from "./components/TranscriptImportDialog";
import { MeetingDraftSheet } from "./components/MeetingDraftSheet";
import { FindingSolutionWindow } from "./components/analysis/FindingSolutionWindow";
import { useFindingSolutionHost } from "./components/analysis/useFindingSolutionHost";
import { DeliveryNudgeHost } from "./components/delivery/DeliveryNudgeHost";
import { DeliveryCoachHost } from "./lib/analysis/useDelivery";
import { useStore, isLiveMeetingActive } from "./lib/store";
import {
  isTauri,
  listenForMeetingError,
  listenForMeetingWarning,
  listenForTranscriptionLink,
  listenForProsody,
  listenForTranscript,
} from "./lib/tauriEvents";
import { isMac, isWindows } from "./lib/platform";
import {
  showTrayNoticeOnce,
  syncTrayLabels,
  trayActive,
} from "./lib/tray";
import { listenForLocalSttSlow } from "./lib/transcription/localAlerts";
import { listenForSettings } from "./lib/settingsSync";
import { listenForMainNavigate } from "./lib/nav/navigate";
import { listenForViewLogsMenu } from "./lib/diagnostics";
import { listenForSttUsage } from "./lib/usage/log";
import { initTemplatesSync } from "./lib/templatesSync";
import { initSessionSync } from "./lib/sessionSync";
import { initSessionCommands } from "./lib/sessionCommands";
import { useThemePreference } from "./lib/theme";
import { useAnalysisEngine, listenForCacheClear } from "./lib/analysis/engine";
import { useLiveSuggestEngine } from "./lib/meeting/liveSuggestRun";
import { initStudyPipeline } from "./lib/analysis/studyPipeline";
import { listenForSpeakerCacheClear } from "./lib/speakers/namesCache";
import { initHistoryPersistSync, listenForRecordingSaved, recoverCrashedMeetings } from "./lib/history/history";
import { scheduleFilingCatchUp } from "./lib/analysis/filingQueue";
import { endMeeting, recoverOrphanedMeeting } from "./lib/meeting/controls";
import { QUIT_REQUESTED_EVENT, quitAfterSaving } from "./lib/meeting/quit";
import * as ipc from "./lib/ipc/commands";
import { initSilenceGuard } from "./lib/meeting/silenceGuard";
import { initMeetingReminder } from "./lib/meeting/reminder";
import { initMeetingDetect } from "./lib/meeting/detectPrompt";
import { listenForSystemWake } from "./lib/meeting/sleepWake";
import { checkForUpdate } from "./lib/update";
import { catalog } from "./lib/releaseNotes/catalog";
import { decide, type Decision } from "./lib/releaseNotes/model";
import { loadAnnouncementState, markAnnouncementsSeen } from "./lib/releaseNotes/state";
import { refreshSession } from "./lib/cloud/client";
import { ensureDevSession } from "./lib/cloud/devSession";
import { startDevControl } from "./lib/devControl";
import { initDictionarySync } from "./lib/cloud/dictionarySync";
import { initDraftSync } from "./lib/cloud/draftSync";
import { runOrgNotices } from "./lib/cloud/orgNotices";
import { CLOUD_ENABLED } from "./lib/flags";
import { initVoiceTyping } from "./lib/voiceTyping/host";
import { preloadZhConverter } from "./lib/zhConvert";
import { log } from "./lib/log";
import { createListenerScope, listenEvent } from "./lib/ipc/events";

/**
 * Build the window-resize handler that re-syncs fullscreen state. Extracted to
 * module scope (rather than defined inline inside `connectFullscreenEvents`)
 * so the resize/catch callbacks don't push the surrounding closures past the
 * nested-function depth limit.
 */
function createFullscreenResizeHandler(sync: () => Promise<void>): () => void {
  return () => {
    sync().catch((error) => log.warn("window: fullscreen sync failed", { error: String(error) }));
  };
}

/**
 * Run the drop-import flow for a set of dropped paths. Extracted to module
 * scope so the lazy-import `then`/`catch` callbacks don't push the surrounding
 * drag-drop listener closures past the nested-function depth limit.
 */
function importDroppedFiles(paths: string[]): void {
  import("./lib/replay/ingest")
    .then(({ importDroppedPaths }) => importDroppedPaths(paths))
    .catch((error) => {
      log.error("import: drop failed", { error: String(error) });
      toast.error(error instanceof Error ? error.message : String(error));
    });
}

/**
 * Quit the whole app. Used for the close button off macOS, where the main
 * window is the app's only presence: see `exitOnClose`. Extracted to module
 * scope so its `catch` callback doesn't push the close-request listener
 * closures past the nested-function depth limit.
 */
function exitApp(): void {
  exit(0).catch((error) => log.warn("window: exit on close failed", { error: String(error) }));
}

/**
 * End-save-then-quit: every Quit (⌘Q and the app menu on macOS, the tray's
 * Quit on Windows — all routed through src-tauri/src/quit.rs) and the close
 * button where there is nothing to hide to (Linux, or a Windows tray that
 * failed to build). `exit` is immediate, so it waits until an active meeting
 * is ended AND its history entry is written — exiting any earlier lost the
 * transcript, and with it the report (see quitAfterSaving) — and runs on
 * failure too.
 */
function exitOnClose(stopIfRecording: () => Promise<void>): void {
  void quitAfterSaving(stopIfRecording, exitApp, { meetingActive: isLiveMeetingActive() });
}

/**
 * Close-to-tray for Windows: stop an active meeting (a hidden window must
 * never keep recording), explain where the window went the first time, then
 * hide. Falls back to quitting when the tray icon does not exist — hiding the
 * window then would leave no way back to it. Extracted to module scope so its
 * awaits don't push the close-request listener past the nested-function depth
 * limit.
 */
async function hideToTray(stopIfRecording: () => Promise<void>): Promise<void> {
  if (!(await trayActive())) {
    exitOnClose(stopIfRecording);
    return;
  }
  void stopIfRecording();
  await showTrayNoticeOnce();
  await getCurrentWindow().hide();
}

/**
 * Track main-window fullscreen state. Drives both the rounded corners (a
 * fullscreen window fills the display edge-to-edge, so it squares off; a
 * zoomed/maximized window is still a floating window and stays rounded) and the
 * auto-hiding titlebar.
 */
function useFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    async function connectFullscreenEvents() {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const sync = async () => {
        const fs = await win.isFullscreen();
        if (active) setFullscreen(fs);
      };
      await sync();
      const un = await win.onResized(createFullscreenResizeHandler(sync));
      if (active) unlisten = un;
      else un();
    }
    connectFullscreenEvents().catch((error) => log.warn("window: fullscreen listener failed", { error: String(error) }));
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);
  return fullscreen;
}

const App = () => {
  useThemePreference();
  const onboarded = useStore((s) => s.settings.onboarded);
  const fullscreen = useFullscreen();
  // CSS-drawn rounded corners only make sense over the macOS transparent
  // window; the Windows main window is opaque and DWM handles its shape.
  const rounded = isTauri() && isMac() && !fullscreen;
  // The macOS main window sits on a native sidebar material (windowEffects in
  // tauri.macos.conf.json). The root stays transparent so the rail can let it
  // through; the titlebar and the route pane paint their own opaque page.
  const vibrant = isTauri() && isMac();
  const [whatsNew, setWhatsNew] = useState<Decision | null>(null);

  useEffect(() => {
    // StrictMode (dev) double-invokes this effect (mount→cleanup→mount) and Vite
    // HMR re-runs it on edits. The Tauri `listen()` calls resolve their UnlistenFn
    // on a LATER tick, so a naive `unX.then(fn => fn())` cleanup can fire its
    // unlisten AFTER the re-mount has already re-subscribed — leaving two live
    // handlers for `transcript://segment` / `audio://prosody` (the dev-only
    // "double" symptom). The listener scope collects each unlisten as it
    // resolves; if the effect is already torn down by then, it unlistens at once.
    const listeners = createListenerScope((error) =>
      log.warn("app: listener registration failed", { error: String(error) }),
    );
    const track = listeners.track;
    // Warm the S→T dictionary now: paying its load on the FIRST transcript
    // event delayed the opening caption of every meeting by the parse time.
    preloadZhConverter();
    track(listenForTranscript());
    track(listenForProsody());
    track(listenForMeetingError());
    track(listenForMeetingWarning());
    track(listenForLocalSttSlow());
    track(listenForTranscriptionLink());
    // Desktop extensions: the installed list, their imports and live sources.
    track(listenForExtensions());
    // A meeting the computer slept through ends (and is saved) on wake.
    track(listenForSystemWake());
    track(listenForSettings());
    // Another window sending this one somewhere (Settings › 詞庫 → 語境庫).
    track(listenForMainNavigate());
    track(listenForSttUsage());
    track(listenForCacheClear());
    track(listenForSpeakerCacheClear());
    track(listenForViewLogsMenu());
    const recordingSaved = listenForRecordingSaved();
    track(recordingSaved);
    let stopSweep: (() => void) | null = null;
    let disposed = false;
    // A meeting the backend kept recording while this page was gone (it
    // reloaded under a running capture): stop and save it, once the listener
    // that saves it is up.
    void recordingSaved
      .then(() => recoverOrphanedMeeting())
      .catch((error) => log.warn("meeting: orphaned recording check failed", { error: String(error) }))
      // Then the meetings that were still recording when Parley last died
      // (crash, quit, force-quit): their crash journals become recordings.
      .then(() => recoverCrashedMeetings())
      .catch((error) => log.warn("meeting: crash recovery failed", { error: String(error) }))
      // Then the backfills a short transcript is still owed (#728), and the
      // background cloud sweep, so a recording whose push failed reaches the
      // cloud without the library being opened.
      .then(async () => {
        const { drainCoverageBackfills } = await import("./lib/meeting/coverageBackfill");
        void drainCoverageBackfills();
        const { startBackgroundSweep } = await import("./lib/cloud/backgroundSweep");
        if (!disposed) stopSweep = startBackgroundSweep();
      })
      .catch((error) => log.warn("startup: backfill / cloud sweep failed to start", { error: String(error) }));
    // The history://open + history://import listeners are gone with the standalone
    // History window (#195): the library is a route in THIS window now, so it
    // opens an entry by calling loadHistoryEntry directly.
    // These return a synchronous UnlistenFn.
    const unTemplates = initTemplatesSync();
    const unSession = initSessionSync();
    const unSessionCmds = initSessionCommands();
    const unHistoryPersist = initHistoryPersistSync();
    const unStudyPipeline = initStudyPipeline();
    // Name the recent recordings that were saved but never named (the last 7
    // days only), in the background, a little after launch.
    const unFilingCatchUp = scheduleFilingCatchUp();
    const unVoiceTyping = initVoiceTyping();
    // Personal dictionary ↔ cloud (and so the iPhone). Main window only: it lives
    // for the whole session; the other windows just edit the file and broadcast.
    const unDictionarySync = initDictionarySync();
    // Saved meeting drafts ↔ cloud, so a meeting prepared on another device or
    // over the cloud MCP lands under 即將開始 and reminds here. Main window
    // only: it owns the drafts.
    const unDraftSync = initDraftSync();
    // Asks whether a meeting nobody has spoken in for a long time is over,
    // and ends it when nobody answers (main window only, like the save).
    const unSilenceGuard = initSilenceGuard();
    // Reminds you before a drafted meeting's time (main window only).
    const unMeetingReminder = initMeetingReminder();
    // Opens the floating meeting window while a meeting records and keeps it
    // mirrored; this window keeps recording (main window only).
    const unMeetingWindow = initMeetingWindowHost();
    // Asks whether to record when another app starts a call (main window
    // only: this window records).
    const unMeetingDetect = initMeetingDetect();
    return () => {
      disposed = true;
      stopSweep?.();
      listeners.dispose();
      unTemplates();
      unSession();
      unSessionCmds();
      unHistoryPersist();
      unStudyPipeline();
      unFilingCatchUp();
      unVoiceTyping();
      unDictionarySync();
      unDraftSync();
      unSilenceGuard();
      unMeetingReminder();
      unMeetingWindow();
      unMeetingDetect();
    };
  }, []);

  // Once a session is known (stored on launch, or a fresh sign-in): announce new
  // org invitations and drop a default save location whose org we've left.
  const signedInUserId = useStore((s) => s.cloudAuth?.user.id ?? null);
  useEffect(() => {
    if (!CLOUD_ENABLED || !signedInUserId) return;
    runOrgNotices().catch(() => {});
  }, [signedInUserId]);

  useEffect(() => {
    if (!isTauri()) return;
    // The bundled notes (announcements/): after an update, the newest one this
    // version ships, once. A fresh install starts with all of them behind it;
    // "onboarded" before the state existed means an existing user updating.
    getVersion()
      .then((version) => {
        const state = loadAnnouncementState(catalog.notes, useStore.getState().settings.onboarded);
        const decision = decide(catalog.notes, state, version);
        if (decision.show) setWhatsNew(decision);
      })
      .catch((error) => log.warn("whats-new: lookup failed", { error: String(error) }));
  }, []);

  // Trial builds only: a local test harness can start and end meetings.
  useEffect(() => startDevControl(), []);

  // Check for an app update shortly after launch, then keep re-checking on a slow
  // interval so a long-running window still catches a release that lands while
  // it's open. Surfaces a dismissible banner only; applying is always
  // user-initiated, so it never interrupts a meeting. Also re-validate any stored
  // cloud sign-in on launch.
  useEffect(() => {
    if (CLOUD_ENABLED) {
      refreshSession()
        .catch((error) => log.warn("cloud: session refresh failed", { error: String(error) }))
        // Trial builds only (VITE_PARLEY_DEV_SESSION); a constant no-op otherwise.
        .then(() => ensureDevSession())
        .catch((error) => log.error("cloud: dev session failed", { error: String(error) }));
    }
    // Skip update checks in dev — there are no updater artifacts and the banner
    // just gets in the way while iterating.
    if (import.meta.env.DEV) return;
    const RECHECK_MS = 30 * 60 * 1000; // every 30 min while the app stays open
    const first = setTimeout(() => {
      checkForUpdate({ silent: true }).catch((error) => log.warn("update: check failed", { error: String(error) }));
    }, 3000);
    const recheck = setInterval(() => {
      checkForUpdate({ silent: true }).catch((error) => log.warn("update: check failed", { error: String(error) }));
    }, RECHECK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(recheck);
    };
  }, []);

  // If the window is closed (or dev-reloaded via HMR) mid-meeting, tell Rust to
  // stop so the native capture/transcription session can't be orphaned. The only
  // other stop_meeting caller is the toolbar toggle, so without this a reload/close
  // leaves the backend recording. Best-effort: the IPC is dispatched even as the
  // webview tears down; stop_meeting is idempotent.
  //
  // On macOS the close button HIDES the window instead of destroying it (the
  // platform convention — the app stays in the Dock and a Dock-icon click
  // brings the window back via Rust's RunEvent::Reopen handler). Destroying it
  // would also kill the voice-typing host that lives in this window, leaving
  // the global push-to-talk key dead until the app is relaunched. An active
  // meeting is still stopped first: a hidden window must never keep recording.
  //
  // Windows does the same, into the notification area: Rust puts a tray icon
  // there (src-tauri/src/tray.rs) whose click brings the window back and whose
  // Quit item is the real exit (QUIT_REQUESTED_EVENT, below). Before that icon
  // existed the close button had to QUIT on Windows — hiding needs somewhere to
  // hide to, and merely letting the window be destroyed left Parley running
  // invisibly (the prewarmed `voice-typing` window kept the process alive,
  // holding the global Ctrl+Alt+Space hotkey, reachable only by relaunching).
  // If the tray icon failed to build, `hideToTray` still quits for that reason.
  //
  // Anywhere else (Linux: not shipped, no tray) the close button QUITS.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    // A full End, not just the backend stop: hiding the window used to stop
    // the capture but leave this window in "recording", so the clock kept
    // running over a meeting that had already been saved, and the next End
    // found nothing to save.
    const stopIfRecording = (): Promise<void> => {
      if (!isLiveMeetingActive()) return Promise.resolve();
      log.info("meeting: ending on window close");
      return endMeeting();
    };
    // Swallow the promise: a `beforeunload` handler that returns anything
    // non-null asks the webview for a "leave site?" confirmation, which would
    // stall an HMR reload behind a dialog nobody can answer.
    const stopOnUnload = () => void stopIfRecording();
    window.addEventListener("beforeunload", stopOnUnload);
    getCurrentWindow()
      .onCloseRequested((event) => {
        // Both paths hold the close: macOS to hide instead, elsewhere to let
        // the stop IPC land before the process goes away.
        event.preventDefault();
        if (isMac()) {
          void stopIfRecording();
          getCurrentWindow()
            .hide()
            .catch((error) => log.warn("window: hide on close failed", { error: String(error) }));
          return;
        }
        if (isWindows()) {
          hideToTray(stopIfRecording).catch((error) =>
            log.warn("window: hide to tray failed", { error: String(error) }),
          );
          return;
        }
        exitOnClose(stopIfRecording);
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch((error) => log.warn("window: close listener failed", { error: String(error) }));
    // Quit (⌘Q / the app menu on macOS, the tray on Windows): Rust asks, and
    // the exit runs here so an active meeting is ended and saved first — the
    // same chain close-to-quit uses. The acknowledgement tells Rust to give
    // the save time instead of exiting under it.
    let unlistenQuit: (() => void) | undefined;
    listenEvent(QUIT_REQUESTED_EVENT, () => {
      ipc.quitAcknowledged().catch((error) => log.warn("quit: acknowledging failed", { error: String(error) }));
      exitOnClose(stopIfRecording);
    })
      .then((fn) => {
        if (active) {
          unlistenQuit = fn;
        } else {
          fn();
        }
      })
      .catch((error) => log.warn("window: quit listener failed", { error: String(error) }));
    return () => {
      active = false;
      window.removeEventListener("beforeunload", stopOnUnload);
      unlisten?.();
      unlistenQuit?.();
    };
  }, []);

  // The Windows tray menu speaks the app's language (no-op elsewhere).
  const language = useStore((s) => s.settings.language);
  useEffect(() => {
    syncTrayLabels(language);
  }, [language]);

  // Drop files anywhere on the window → the same import flow as every picker
  // door (R7): arbitration + STT gate live in lib/replay/ingest.ts, imported
  // lazily on drop so the ingest module (STT registry + dialog plugin) stays
  // out of the initial bundle.
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((e) => {
          // Imports load into the main window's store, never the running
          // meeting's (useLiveStore), so a drop is welcome mid-meeting too.
          if (e.payload.type !== "drop") return;
          const { paths } = e.payload;
          log.info("import: files dropped", { count: paths.length });
          importDroppedFiles(paths);
        })
      )
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch((error) => log.warn("app: drag-drop listener failed", { error: String(error) }));
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // One-shot folder hygiene: merge same-name folder twins left by older builds.
  useEffect(() => {
    import("./lib/history/history")
      .then(({ migrateDuplicateFolders }) => migrateDuplicateFolders())
      .catch((error) => log.warn("folders: dedupe failed", { error: String(error) }));
  }, []);

  // LIVE background engine: optional auto-analyze interval + checklist auto-check.
  useAnalysisEngine();
  // LIVE suggestions (即時建議): the next line, from Parley Cloud, when on.
  useLiveSuggestEngine();

  // Drive the standalone "how to reply" window (Tauri); no-op in browser dev.
  useFindingSolutionHost();

  // The meeting floats in its own window (initMeetingWindowHost, below); this
  // one stays the whole app. Undo anything an older floating main window left.
  useMainWindowRepair();

  return (
    <div
      className={`flex h-screen flex-col overflow-hidden text-foreground ${
        vibrant ? "" : "bg-background"
      } ${rounded ? "rounded-[12px]" : ""}`}
    >
      {!onboarded && <Onboarding />}
      <AnalysisErrorDialog />
      {whatsNew?.show && (
        <WhatsNewDialog
          note={whatsNew.show}
          onClose={() => {
            markAnnouncementsSeen(whatsNew.retire);
            setWhatsNew(null);
          }}
        />
      )}
      <Toaster />
      <IngestWizard />
      <TranscriptImportDialog />
      <MeetingDraftSheet />
      {/* In the Tauri app the drilldown is its own OS window (see
          useFindingSolutionHost); in plain browser dev we fall back to the
          in-app overlay so the feature still works without multi-window. */}
      {!isTauri() && <FindingSolutionWindow />}
      <TitleBar fullscreen={fullscreen} />
      <AppShell />
      <DeliveryNudgeHost />
      {/* LIVE delivery coach: turns the prosody stream into pace/monotone/pause
          nudges. A leaf so the ~7×/s prosody updates don't re-render App. */}
      <DeliveryCoachHost />
      {/* Above everything: Parley Cloud no longer accepts this build. */}
      <UpdateRequiredDialog />
    </div>
  );
};

export default App;
