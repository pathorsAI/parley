// Screenshot harness entry. Runs BEFORE the real app boots:
//
//  1. seeds localStorage the way a set-up install would have it (language,
//     theme, onboarding done, folders);
//  2. installs Tauri's own IPC mock (@tauri-apps/api/mocks) so the app takes
//     its desktop code paths — the library, history reads, window chrome —
//     with every backend command answered from fictional demo data;
//  3. boots the real `src/main.tsx`;
//  4. drives the store into the requested scene through the same actions the
//     UI calls (startMeeting / upsertSegment / loadHistoryEntry / openLibrary …).
//
// URL: index.html?scene=<scene>&lang=zh|en&theme=light|dark[&tab=suggest|coach|transcript|notes]
// Scenes: home | library | report | draft | voicetyping (the main window),
// meeting (the floating meeting window, `#meeting`), voicetyping-overlay (the
// dictation HUD, `#voice-typing`). When the scene is on screen,
// `globalThis.__SHOT_READY__` becomes true.
import { mockIPC, mockWindows, mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import * as demo from "./demo-data";

type Scene = "home" | "library" | "report" | "draft" | "voicetyping" | "meeting" | "voicetyping-overlay";

const q = new URLSearchParams(location.search);
const scene = (q.get("scene") ?? "home") as Scene;
const lang: demo.Lang = q.get("lang") === "en" ? "en" : "zh";
const theme = q.get("theme") === "dark" ? "dark" : "light";
const tab = q.get("tab") ?? "suggest";
const NOW = Date.now();

// Secondary windows load the same bundle at a `#<route>` hash (main.tsx routes
// on it at import), with their own window label.
const SCENE_WINDOW: Record<string, string> = { meeting: "meeting", "voicetyping-overlay": "voice-typing" };
const WINDOW_LABEL = SCENE_WINDOW[scene] ?? "main";
if (WINDOW_LABEL !== "main") location.hash = WINDOW_LABEL;
/** The main-window scenes set before the renewal call: it is still a draft. */
const BEFORE_RENEWAL = scene === "home" || scene === "draft" || scene === "voicetyping";

// Page globals the shooter reads (or calls). `var` so they type on `globalThis`,
// which in the page is the same object as `window`.
declare global {
  var __SHOT_READY__: boolean | undefined;
  var __SHOT_LOG__: string[] | undefined;
  var __TAURI_OS_PLUGIN_INTERNALS__: Record<string, string> | undefined;
  /** Fire a macOS menu-bar command the way the native menu does (⌘K etc.). */
  var __MENU_COMMAND__: ((id: string) => Promise<void>) | undefined;
}
const shotLog: string[] = (globalThis.__SHOT_LOG__ = []);

// ── 1. Seed storage ────────────────────────────────────────────────────────
try {
  localStorage.clear();
  localStorage.setItem(
    "parley-settings",
    JSON.stringify({
      state: {
        settings: {
          language: lang === "en" ? "en" : "zh-TW",
          theme,
          layout: "coach",
          onboarded: true,
          onboardingStep: 99,
          // Placeholder keys so the "no AI key / no STT key" gates stay down —
          // a configured install has them. Nothing is ever sent anywhere: every
          // saved output is restored from the entry, and the shooter blocks all
          // non-local network requests anyway.
          llmProviders: { realtime: "groq", deep: "groq" },
          groqApiKey: "demo-placeholder",
          sonioxApiKey: "demo-placeholder",
          // An install a while into use: the first-lap checklist done, its
          // one-off hints seen.
          gettingStarted: { recorded: true, filed: true, replayed: true, handedOff: true, dismissedAt: null },
          hintsSeen: ["report.filing", "replay.seek", "copy.handoff", "speakers.whoAmI", "home.voiceTyping"],
        },
        // The meeting window's 建議 tab is a Parley Cloud feature: signed in,
        // its switch shows instead of the sign-in line. Sync stays off, and
        // the shooter blocks every non-local request regardless.
        cloudAuth:
          scene === "meeting"
            ? {
                token: "demo-placeholder",
                user: { id: "demo-user", name: lang === "zh" ? "陳怡安" : "Alex Chen", email: "alex@example.com" },
                activeOrganizationId: null,
              }
            : null,
        // Saved meeting drafts ride in the persisted store (restoredDrafts).
        drafts: demo.drafts(lang, NOW),
      },
      version: 4,
    }),
  );
  localStorage.setItem("parley:folders", JSON.stringify(demo.folders(lang)));
  localStorage.setItem("parley.seenReleaseNotesVersion", "0.31.5");
  localStorage.setItem("parley:ax-boot-prompted", "1");
} catch {
  /* storage unavailable — the app falls back to defaults */
}

// ── 2. Tauri IPC mock ──────────────────────────────────────────────────────
globalThis.__TAURI_OS_PLUGIN_INTERNALS__ = {
  platform: "macos",
  os_type: "macos",
  family: "unix",
  version: "26.0.0",
  arch: "aarch64",
  eol: "\n",
  exe_extension: "",
};
mockWindows(WINDOW_LABEL);
mockConvertFileSrc("macos");

function handle(cmd: string, args: Record<string, unknown> | undefined): unknown {
  switch (cmd) {
    // history + folders — the demo library
    case "list_history":
      return (BEFORE_RENEWAL ? demo.summariesBeforeRenewal(lang, NOW) : demo.summaries(lang, NOW)).map((s) =>
        JSON.stringify(s),
      );
    case "read_voice_history":
      return demo.voiceHistory(lang, NOW);
    case "read_history_entry":
      return { meta: demo.entry(typeof args?.id === "string" ? args.id : "", lang, NOW), audioPath: null };
    case "read_folders":
      return JSON.stringify(demo.folders(lang));
    case "write_folders":
    case "save_history_entry":
    case "write_session":
    case "set_voice_typing_shortcut":
    case "plugin:window|set_theme":
    case "plugin:window|set_focus":
      return null;
    // empty on-disk stores: no custom templates, dictionary or queued MCP commands
    case "read_templates":
    case "read_dictionary":
    case "read_session_commands":
      return "";
    case "accessibility_status":
      return true;
    case "plugin:window|get_all_windows":
      return [WINDOW_LABEL];
    // boot-time state probes: no meeting running in the backend, nothing to
    // recover, and fire-and-forget toggles with nothing to answer
    case "active_meeting":
      return null;
    case "recover_meeting_journals":
      return [];
    case "set_voice_typing_cancel_armed":
    case "set_meeting_detection":
    case "set_voice_overlay_hit_rects":
    case "plugin:window|set_always_on_top":
    case "plugin:window|set_min_size":
    case "plugin:window|set_size":
    case "plugin:window|set_position":
      return null;
    // window geometry, as a 14" MacBook Pro reports it (logical 1512×982 @2x)
    case "plugin:window|scale_factor":
      return 2;
    case "plugin:window|inner_size":
    case "plugin:window|outer_size":
      return { width: innerWidth * 2, height: innerHeight * 2 };
    case "plugin:window|outer_position":
    case "plugin:window|inner_position":
      return { x: 0, y: 0 };
    case "plugin:window|is_minimized":
      return false;
    case "plugin:window|current_monitor":
    case "plugin:window|primary_monitor":
      return {
        name: "Built-in Retina Display",
        size: { width: 3024, height: 1964 },
        position: { x: 0, y: 0 },
        workArea: { size: { width: 3024, height: 1890 }, position: { x: 0, y: 74 } },
        scaleFactor: 2,
      };
    // benign writes / window prewarm the harness has nothing to answer for
    case "write_templates":
    case "plugin:webview|create_webview_window":
      return null;
    // window chrome
    case "plugin:window|is_fullscreen":
    case "plugin:window|is_maximized":
      return false;
    case "plugin:window|is_focused":
      return true;
    case "plugin:app|version":
      return "0.31.5";
    case "plugin:log|log":
      return null;
    case "plugin:updater|check":
      return null;
    // MCP indicator: no client connected (the idle state of a fresh launch)
    case "get_mcp_activity":
      return null;
    case "get_mcp_server_info":
      return { endpoint: "http://127.0.0.1:3011/mcp" };
    default:
      shotLog.push(`ipc: ${cmd}`);
      return null;
  }
}
mockIPC((cmd, args) => handle(cmd, args as Record<string, unknown> | undefined), {
  shouldMockEvents: true,
});

globalThis.__MENU_COMMAND__ = (id: string) => emit("menu://command", id);

// ── 3 + 4. Boot the app, then stage the scene ─────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(pred: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(50);
  }
  return true;
}

/**
 * The floating meeting window, 18:47 into the renewal call. The main window
 * records and mirrors its LIVE store into this window over
 * `meeting-window://state` (lib/meeting/meetingWindow.ts). Here the meeting is
 * built in this page's own useLiveStore through the same actions the main
 * window runs, and its state is sent over that same event, which the window's
 * real client (initMeetingWindowClient) applies.
 */
async function stageMeetingWindow(): Promise<void> {
  const { useLiveStore } = await import("@repo/lib/store");
  const live = () => useLiveStore.getState();
  // What beginLiveSession moves over from the draft the call was started from.
  useLiveStore.setState({
    meetingTitle: lang === "zh" ? "續約條件討論 — 北風工業" : "Renewal terms — Northwind",
    meetingContext: demo.meetingContext(lang),
    meetingFolderId: "f-renewals",
    meetingPlaybook: demo.meetingPlaybook(lang),
    todos: demo.meetingTodos(lang),
  });
  live().startMeeting();
  useLiveStore.setState({
    meetingStartedAt: Date.now() - demo.LIVE_ELAPSED_MS + 1000,
    meetingDraftId: demo.RENEWAL_DRAFT_ID,
    meetingLiveSuggest: true,
  });
  for (const seg of demo.meetingSegments(lang)) live().upsertSegment(seg);
  live().setFindings(demo.liveFindings(lang));
  live().setAnalysisStatus("done");
  for (const card of demo.suggestionCards(lang)) live().showLiveSuggestion(card);

  const s = live();
  await emit("meeting-window://state", {
    meetingStatus: s.meetingStatus,
    meetingStartedAt: s.meetingStartedAt,
    meetingPausedAt: s.meetingPausedAt,
    meetingPausedTotalMs: s.meetingPausedTotalMs,
    meetingMicMuted: s.meetingMicMuted,
    isFinalizingMeeting: s.isFinalizingMeeting,
    liveMeetingId: s.liveMeetingId,
    segments: s.segments,
    speakerNames: s.speakerNames,
    speakerAliases: s.speakerAliases,
    findings: s.findings,
    analysisStatus: s.analysisStatus,
    meetingTitle: s.meetingTitle,
    meetingNotes: s.meetingNotes,
    meetingContext: s.meetingContext,
    meetingFolderId: s.meetingFolderId,
    meetingOrgShare: s.meetingOrgShare,
    todos: s.todos,
    meetingEndAt: s.meetingEndAt,
    meetingPlaybook: s.meetingPlaybook,
    liveSuggestion: s.liveSuggestion,
    meetingLiveSuggest: s.meetingLiveSuggest,
    meetingDraftId: s.meetingDraftId,
    liveSuggestLog: s.liveSuggestLog,
  });
  // One question already asked of the coach. Its answer is seeded: no model ran.
  if (tab === "coach") {
    const { useCoachAsk } = await import("@repo/components/live/coachAsk");
    useCoachAsk.setState({ cards: demo.coachCards(lang) });
  }
  await sleep(300);
  if (tab !== "suggest") {
    const label = { notes: ["筆記", "Notes"], transcript: ["逐字稿", "Transcript"], coach: ["教練", "Coach"] }[
      tab as "notes" | "transcript" | "coach"
    ];
    const btn = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      label?.includes(b.textContent?.trim() ?? ""),
    );
    if (btn) btn.click();
    else shotLog.push(`harness: no tab button for ${tab}`);
  }
  // The mic level the backend streams while you talk (the partial line is yours).
  feedMicLevel("me", null);
}

/**
 * The voice-typing HUD mid-dictation, through the events it listens to: the
 * session `start` Rust sends, transcript segments tagged "voice-typing" with
 * that session (committed runs, then the tentative tail), and the mic level.
 */
async function stageVoiceOverlay(): Promise<void> {
  await sleep(200);
  const session = 7;
  await emit("voicetyping://session", { phase: "start", session });
  const { finals, tail } = demo.overlayRuns(lang);
  let i = 0;
  for (const text of finals) {
    await emit("transcript://segment", {
      id: `voice-typing-${i}`,
      source: "voice-typing",
      speaker: 0,
      text,
      is_final: true,
      start_ms: i * 2000,
      end_ms: i * 2000 + 1800,
      session,
    });
    i += 1;
  }
  await emit("transcript://segment", {
    id: `voice-typing-${i}`,
    source: "voice-typing",
    speaker: 0,
    text: tail,
    is_final: false,
    start_ms: i * 2000,
    end_ms: i * 2000 + 900,
    session,
  });
  feedMicLevel("voice-typing", session);
}

/** Feed `audio://level` the way the backend streams it (~10×/s) while talking. */
function feedMicLevel(source: string, session: number | null): void {
  let phase = 0;
  setInterval(() => {
    phase += 1;
    const level = 0.16 + 0.06 * Math.sin(phase / 2) + 0.04 * Math.sin(phase * 1.7);
    emit("audio://level", { source, level, session }).catch((e: unknown) => {
      shotLog.push(`audio level emit failed: ${String(e)}`);
    });
  }, 90);
}

async function stage(): Promise<void> {
  await import("@repo/main.tsx");
  const { useStore } = await import("@repo/lib/store");
  const st = () => useStore.getState();
  // Let the shell mount and the library tree read its summaries.
  await sleep(300);

  if (scene === "home") {
    st().openHome();
  } else if (scene === "library") {
    st().openLibrary({ kind: "personal", node: { kind: "all" } });
  } else if (scene === "draft") {
    // A saved draft opened from 總覽's list (DraftRow's title → editDraft).
    st().openHome();
    st().editDraft(demo.RENEWAL_DRAFT_ID);
    // Opened with a click, the sheet would show no focus ring on its close
    // button; a scripted open lands focus there visibly.
    await sleep(500);
    (document.activeElement as HTMLElement | null)?.blur();
  } else if (scene === "voicetyping") {
    st().openLibrary({ kind: "voice" });
  } else if (scene === "report") {
    const { loadHistoryEntry } = await import("@repo/lib/history/history");
    await loadHistoryEntry("rec-northwind");
    st().setStudyTab("summary");
  } else if (scene === "meeting") {
    await stageMeetingWindow();
  } else if (scene === "voicetyping-overlay") {
    await stageVoiceOverlay();
  }

  // Fonts (DM Sans / Alexandria are bundled) and the entrance animations.
  await document.fonts.ready;
  await until(() => document.querySelector("#root")?.childElementCount !== 0);
  await sleep(1200);
  if (scene === "meeting") {
    // Re-anchor the clock last, so it reads 18:47 when the shooter captures.
    await emit("meeting-window://state", { meetingStartedAt: Date.now() - demo.LIVE_ELAPSED_MS - 300 });
    await sleep(150);
  }
  globalThis.__SHOT_READY__ = true;
}

// Deliberately not a top-level `await stage()`: Rollup hoists the Tauri API the
// app shares with this harness into this entry chunk, so the app chunks that
// stage() imports import back from a module that would still be evaluating, and
// the build throws a TDZ ReferenceError at boot. Letting this module finish
// evaluating first (a detached promise) is what makes the harness work.
stage().catch((e: unknown) => {
  shotLog.push(`harness error: ${String(e)}`);
  globalThis.__SHOT_READY__ = true;
});
