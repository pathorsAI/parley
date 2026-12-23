import { Channel, invoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import type { HistoryEntry } from "../history/types";
import type { LocalSttHardware, LocalSttModel } from "../transcription/localModels";
import type { McpServerInfo } from "../mcp/connect";
import type { McpActivityInfo } from "../mcp/activity";
import type { DiarizeModelStatus } from "../speakers/diarize";
import type { HitRect } from "../voiceTyping/hitRegions";

/**
 * The Tauri command contract, written once: one typed function per command
 * the frontend calls, named after the command (`stop_meeting` →
 * `stopMeeting`). Each takes exactly the argument object the command's Rust
 * signature reads (Tauri maps camelCase keys to its snake_case parameters) and
 * resolves to what it returns. Nothing outside src/lib/ipc calls `invoke`
 * directly (enforced by ipc/boundary.test.ts); call sites read
 * `ipc.stopMeeting()`.
 *
 * The functions pass their arguments through untouched — same object, same
 * arity (a command without arguments is invoked without any) — so the wire
 * payload is exactly what the call site built. Rust signatures live in
 * src-tauri/src/*.rs (`#[tauri::command]`); a `Result<T, String>` rejects with
 * the error string.
 */

// ── Shapes the commands exchange (serde camelCase unless noted) ─────────────

/** `check_permissions` (permissions.rs `Permissions`). */
export interface Permissions {
  /** macOS AVAuthorizationStatus-style: "authorized" | "denied" | "notDetermined" | … */
  microphone: string;
  /** unknown | granted | denied | unsupported (macOS < 14.2). Windows reports
   *  granted when there is a default output device to loop back, else unknown. */
  systemAudio: string;
}

/** `app_identity` (permissions.rs `AppIdentity`). */
export interface AppIdentity {
  bundleIdentifier: string;
  executablePath: string;
  runningFromAppBundle: boolean;
  likelyDevBinary: boolean;
}

/** `set_voice_typing_shortcut` / `voice_typing_hotkey_status` (hotkey.rs). */
export interface HotkeyStatus {
  authorized: boolean;
  active: boolean;
  shortcut: string;
  /** How the trigger is wired: "combo" (OS global shortcut) | "tap-active"
   *  (HID tap, can swallow the key) | "tap-listen" (HID tap can only observe
   *  the key — matters for fn, whose native 🌐 action still fires) | "hook"
   *  (Windows low-level keyboard hook, observes only) | "none". */
  mode: string;
}

/** `insert_text` (voice_typing.rs `PasteResult`). */
export interface PasteResult {
  /** False when the text was left on the clipboard instead of pasted. */
  pasted: boolean;
  /** The text is still on the clipboard: the default, and what any insert
   *  whose clipboard restore could not be set up leaves behind. */
  copied: boolean;
  /** The app frontmost at paste time (macOS bundle id, Windows exe name). */
  appBundleId: string | null;
}

/** `clear_cache` kind (cache.rs `CacheKind`, lowercase). */
export type CacheKind = "transcription" | "diarization" | "analysis" | "all";

/** `cache_sizes` (cache.rs `CacheSizes`), bytes on disk. */
export interface CacheSizes {
  transcription: number;
  diarization: number;
  playback: number;
}

/** `read_history_entry` (history.rs `HistoryRead`). */
export interface HistoryReadResult {
  meta: HistoryEntry;
  audioPath: string | null;
  /** The recording's size on disk in bytes (null without one; absent from an
   *  older backend). */
  audioBytes?: number | null;
}

/** `read_transcript_file` (history.rs `TranscriptFile`). */
export interface TranscriptFile {
  text: string;
  modifiedMs: number | null;
}

/** One segment `transcribe_file` returns (replay.rs `ReplaySegment`). */
export interface TranscribedSegment {
  id: string;
  speaker: number;
  text: string;
  startMs: number;
  endMs: number;
}

/** `transcribe_file` (replay.rs `TranscriptionResult`). */
export interface TranscriptionResult {
  segments: TranscribedSegment[];
  durationMs: number;
  /** True when served from the on-disk cache (no provider call → don't bill it). */
  cached: boolean;
  /** Acoustically measured articulation rate (syllables/sec); 0 if unmeasurable. */
  speechRateHz: number;
}

/** A segment span `diarize_audio` slices (diarize.rs `SegSpan`). */
export interface SegSpan {
  id: string;
  startMs: number;
  endMs: number;
}

/** One segment's speaker assignment from `diarize_audio` (diarize.rs `SegSpeaker`). */
export interface SegSpeaker {
  id: string;
  /** 1-based speaker number (cluster + 1). */
  speaker: number;
  /** Cosine margin to the next-nearest cluster; 0 for inherited short segments. */
  confidence: number;
}

/** `set_tray_labels` (tray.rs `TrayLabels`). */
export interface TrayLabels {
  open: string;
  startVoiceTyping: string;
  stopVoiceTyping: string;
  quit: string;
}

// ── Meeting capture (commands.rs) ───────────────────────────────────────────

export const startMeeting = (args: {
  provider: string;
  apiKey: string;
  diarization?: boolean;
  inputDevice?: string | null;
  relayUrl?: string | null;
  model?: string | null;
  languageHints?: string[] | null;
  vocabulary?: string[] | null;
  /** This meeting's id (store.liveMeetingId): its history entry's id and its
   *  crash journal's name. Echoed on `meeting://recording-*`. */
  meetingId?: string | null;
  /** Transcribe mic ("me") and system audio ("them") as two sessions so the
   *  transcript knows which words came from this mic. Backend default: true. */
  separateTracks?: boolean;
  /** The app the call runs in, when known (a detected meeting). Only passed
   *  on to extensions in their `meeting.started` event. */
  meetingApp?: string | null;
}) => invoke<void>("start_meeting", args);
/** `keepMs` cuts the saved recording to its first `keepMs` (the silence
 *  guard's trailing-silence trim); omitted, the whole recording is kept. */
export const stopMeeting = (args: { keepMs?: number | null } = {}) => invoke<void>("stop_meeting", args);
export const cancelMeeting = () => invoke<void>("cancel_meeting");
export const setMeetingPaused = (args: { paused: boolean }) => invoke<void>("set_meeting_paused", args);
export const setMeetingMicMuted = (args: { muted: boolean }) => invoke<void>("set_meeting_mic_muted", args);
export const meetingActive = () => invoke<boolean>("meeting_active");
/** Move and resize the calling window to a frame in logical px (top-left
 *  origin), gliding there over `durationMs` on macOS; set at once elsewhere
 *  (commands/window_frame.rs). */
export const animateWindowFrame = (args: {
  x: number;
  y: number;
  width: number;
  height: number;
  durationMs: number;
}) => invoke<void>("animate_window_frame", args);
/** Play the short system sound a meeting recording starts or stops with
 *  (commands/cue.rs); returns at once, the sound plays on. */
export const playCue = (args: { cue: "start" | "stop" }) => invoke<void>("play_cue", args);
/** Hand Edit › Undo / Redo back to the focused text field (macOS; see lib/edit/undo.ts). */
export const nativeEdit = (args: { action: "undo" | "redo" }) => invoke<void>("native_edit", args);
/** The meeting the backend is recording right now, or null. */
export interface BackendMeeting {
  meetingId: string;
  startedAtMs: number;
}
export const activeMeeting = () => invoke<BackendMeeting | null>("active_meeting");
/** The meeting's entry is saved (or deliberately not kept): drop its crash journal. */
export const finishMeetingJournal = (args: { meetingId: string }) => invoke<void>("finish_meeting_journal", args);
/** A crashed meeting's journal, repaired into a temp recording to save. */
export interface RecoveredRecording {
  meetingId: string;
  path: string;
  durationMs: number;
  startedAtMs: number;
}
export const recoverMeetingJournals = () => invoke<RecoveredRecording[]>("recover_meeting_journals");
export const discardRecording = (args: { path: string }) => invoke<void>("discard_recording", args);
export const exportRecording = (args: { src: string; dst: string }) => invoke<void>("export_recording", args);
export const listInputDevices = () => invoke<string[]>("list_input_devices");
export const startMicTest = (args: { inputDevice?: string | null }) => invoke<void>("start_mic_test", args);
export const stopMicTest = () => invoke<void>("stop_mic_test");
/** One Claude Code memory file (ai_memory.rs): `label` is "global" or the project folder. */
export interface MemoryFile {
  /** What the LLM sees it as: "global" or "project". */
  label: string;
  /** For the reading log: the global file, auto memory, or a project's CLAUDE.md. */
  kind: "global" | "auto" | "project";
  /** Display name for the reading log; never sent to the LLM. */
  name: string;
  text: string;
}
export const readClaudeMemory = () => invoke<MemoryFile[]>("read_claude_memory");
/** Onboarding's microphone check: a short transcription on `source` "mic-check" (mic_check.rs). */
export const startMicCheck = (args: {
  provider: string;
  apiKey: string;
  model?: string | null;
  languageHints?: string[] | null;
  inputDevice?: string | null;
  relayUrl?: string | null;
  vocabulary?: string[] | null;
}) => invoke<void>("start_mic_check", args);
export const stopMicCheck = () => invoke<void>("stop_mic_check");

// ── Uploaded recordings & playback (replay.rs, playback.rs) ─────────────────

export const transcribeFile = (args: {
  path: string;
  provider: string;
  apiKey: string;
  model?: string | null;
  languageHints: string[];
  vocabulary?: string[] | null;
  diarization: boolean;
  batchUrl?: string | null;
  /** Skip the cached result and transcribe again (re-transcribe). */
  fresh?: boolean;
  /** The history entry id of the recording, sent to Parley Cloud as
   *  `X-Parley-Recording`; null for a file not saved yet. */
  recordingId?: string | null;
}) => invoke<TranscriptionResult>("transcribe_file", args);
export const measureAudioSpeechRate = (args: { path: string }) => invoke<number>("measure_audio_speech_rate", args);
/** A picked file's duration (container metadata, no decode; null when it
 *  doesn't say), whether its codec can be compressed for upload, and its size. */
export interface AudioProbe {
  durationMs: number | null;
  compressible: boolean;
  bytes: number;
}
export const probeUploadAudio = (args: { path: string }) => invoke<AudioProbe>("probe_upload_audio", args);
/** Compress a long recording into `parts` equal Opus temp files, in order. */
export const splitUploadAudio = (args: { path: string; parts: number }) =>
  invoke<string[]>("split_upload_audio", args);
/** Delete the temp files {@link splitUploadAudio} made (nothing else). */
export const discardUploadParts = (args: { paths: string[] }) => invoke<void>("discard_upload_parts", args);
export const preparePlaybackFallback = (args: { audioPath: string }) =>
  invoke<string>("prepare_playback_fallback", args);

// ── On-device transcription (local_stt.rs) ──────────────────────────────────

export const localSttModels = () => invoke<LocalSttModel[]>("local_stt_models");
export const localSttHardware = () => invoke<LocalSttHardware>("local_stt_hardware");
export const localSttDownload = (args: { modelId: string }) => invoke<void>("local_stt_download", args);
export const localSttCancel = (args: { modelId: string }) => invoke<void>("local_stt_cancel", args);
export const localSttDelete = (args: { modelId: string }) => invoke<void>("local_stt_delete", args);

// ── Speaker diarization (diarize.rs) ────────────────────────────────────────

export const diarizeAudio = (args: { audioPath: string; segments: SegSpan[]; numSpeakers?: number | null }) =>
  invoke<SegSpeaker[]>("diarize_audio", args);
export const diarizeModelStatus = () => invoke<DiarizeModelStatus>("diarize_model_status");
export const downloadDiarizeModel = () => invoke<void>("download_diarize_model");

// ── The user's voiceprint (voiceprint.rs) ───────────────────────────────────

/** A stretch of an audio file, in ms on the file's own clock. */
export interface AudioSpan {
  startMs: number;
  endMs: number;
}
export interface VoiceprintStatus {
  speechMs: number;
  updatedAt: number;
  source: "mic-check" | "marked";
}
export interface VoiceprintMatch {
  key: string;
  similarity: number;
  speechMs: number;
}
export const voiceprintStatus = () => invoke<VoiceprintStatus | null>("voiceprint_status");
export const voiceprintClear = () => invoke<void>("voiceprint_clear");
export const voiceprintEnroll = (args: { audioPath: string; spans: AudioSpan[] }) =>
  invoke<VoiceprintStatus>("voiceprint_enroll", args);
export const voiceprintMatch = (args: { audioPath: string; speakers: { key: string; spans: AudioSpan[] }[] }) =>
  invoke<VoiceprintMatch[]>("voiceprint_match", args);

// ── History store (history.rs) ──────────────────────────────────────────────

export const listHistory = () => invoke<string[]>("list_history");
export const readHistoryEntry = (args: { id: string }) => invoke<HistoryReadResult>("read_history_entry", args);
/** Size in bytes of an entry's recording, null when it has none (history.rs). */
export const historyAudioSize = (args: { id: string }) => invoke<number | null>("history_audio_size", args);
/** Raw bytes of an entry's recording from `offset` (≤ 64 MiB; fewer at the end). */
export const readHistoryAudioRange = (args: { id: string; offset: number; length: number }) =>
  invoke<ArrayBuffer>("read_history_audio_range", args);
export const saveHistoryEntry = (args: {
  id: string;
  summaryJson: string;
  metaJson: string;
  audioSourcePath?: string | null;
  compress: boolean;
}) => invoke<string>("save_history_entry", args);
export const saveRemoteHistoryEntry = (args: {
  id: string;
  summaryJson: string;
  metaJson: string;
  audioUrl?: string | null;
  token?: string | null;
}) => invoke<string>("save_remote_history_entry", args);
export const renameHistoryEntry = (args: { id: string; title: string }) => invoke<void>("rename_history_entry", args);
export const deleteHistoryEntry = (args: { id: string }) => invoke<void>("delete_history_entry", args);
export const downloadRemoteAudio = (args: { id: string; url: string; token: string }) =>
  invoke<string>("download_remote_audio", args);
export const readTranscriptFile = (args: { path: string }) => invoke<TranscriptFile>("read_transcript_file", args);
/** Raw audio body; the entry id travels in the `x-entry-id` header. */
export const writeSampleAudio = (body: InvokeArgs, options: InvokeOptions) =>
  invoke<void>("write_sample_audio", body, options);

// ── App-data JSON files (commands.rs) ───────────────────────────────────────

export const readDictionary = () => invoke<string>("read_dictionary");
export const writeDictionary = (args: { contents: string }) => invoke<void>("write_dictionary", args);
export const readFolders = () => invoke<string>("read_folders");
export const writeFolders = (args: { json: string }) => invoke<void>("write_folders", args);
export const readTemplates = () => invoke<string>("read_templates");
export const writeTemplates = (args: { json: string }) => invoke<void>("write_templates", args);
export const getTemplatesPath = () => invoke<string>("get_templates_path");
export const writeSession = (args: { json: string }) => invoke<void>("write_session", args);
export const readSessionCommands = () => invoke<string>("read_session_commands");
export const appendSessionCommandResult = (args: { json: string }) =>
  invoke<void>("append_session_command_result", args);
export const readLogTail = (args: { maxBytes: number }) => invoke<string>("read_log_tail", args);
export const startOauthLoopback = () => invoke<number>("start_oauth_loopback");

// ── Usage log (usage.rs) ────────────────────────────────────────────────────

export const appendUsageEvent = (args: { line: string }) => invoke<void>("append_usage_event", args);
export const readUsageEvents = () => invoke<string>("read_usage_events");

// ── Caches (cache.rs) ───────────────────────────────────────────────────────

export const cacheSizes = () => invoke<CacheSizes>("cache_sizes");
export const clearCache = (args: { kind: CacheKind }) => invoke<void>("clear_cache", args);

// ── MCP server (mcp.rs) ─────────────────────────────────────────────────────

export const getMcpServerInfo = () => invoke<McpServerInfo>("get_mcp_server_info");
export const getMcpActivity = () => invoke<McpActivityInfo>("get_mcp_activity");

// ── Voice typing (voice_typing.rs, hotkey.rs, ax_observe.rs) ────────────────

export const startVoiceTyping = (args: {
  provider: string;
  apiKey: string;
  languageHints?: string[] | null;
  vocabulary?: string[] | null;
  inputDevice?: string | null;
  relayUrl?: string | null;
  model?: string | null;
  maxDurationSecs?: number | null;
  /** The id this dictation's recording is kept under, see
   *  voice_typing/audio.rs; absent = not recorded. */
  audioId?: string | null;
}) => invoke<{ targetApp?: string | null } | null>("start_voice_typing", args);
export const stopVoiceTyping = (args: { tail?: boolean | null }) => invoke<void>("stop_voice_typing", args);
export const insertText = (args: { text: string; restoreClipboard: boolean }) =>
  invoke<PasteResult>("insert_text", args);
export const copyToClipboard = (args: { text: string }) => invoke<void>("copy_to_clipboard", args);
export const observePastedField = (args: { insertedText: string }) => invoke<boolean>("observe_pasted_field", args);
/** The text just before the caret in the focused field (ax_observe.rs), at
 *  most 1000 chars; null when it cannot be read. Never log it. */
export const readFieldContext = () => invoke<string | null>("read_field_context");
export const presentVoiceOverlay = () => invoke<void>("present_voice_overlay");
export const dismissVoiceOverlay = () => invoke<void>("dismiss_voice_overlay");
export const setVoiceOverlayHitRects = (args: { rects: HitRect[]; page: number; seq: number }) =>
  invoke<void>("set_voice_overlay_hit_rects", args);
export const setVoiceTypingShortcut = (args: { shortcut: string }) =>
  invoke<HotkeyStatus>("set_voice_typing_shortcut", args);
export const voiceTypingHotkeyStatus = () => invoke<HotkeyStatus>("voice_typing_hotkey_status");
/** `bare` (default true) claims the bare Esc as well as the trigger's
 *  modifier+Esc; false keeps only the chord (see ESC_BARE_CLAIM_MS). */
export const setVoiceTypingCancelArmed = (args: { armed: boolean; bare?: boolean }) =>
  invoke<void>("set_voice_typing_cancel_armed", args);
export const ensureFnListener = () => invoke<boolean>("ensure_fn_listener");
export const requestInputMonitoring = () => invoke<boolean>("request_input_monitoring");
export const accessibilityStatus = (args: { prompt: boolean }) => invoke<boolean>("accessibility_status", args);
export const appendVoiceHistory = (args: { line: string }) => invoke<void>("append_voice_history", args);
export const readVoiceHistory = () => invoke<string>("read_voice_history");
export const writeVoiceHistory = (args: { content: string }) => invoke<void>("write_voice_history", args);

/** One kept dictation recording (voice_typing/audio.rs). */
export interface VoiceAudio {
  id: string;
  path: string;
  /** Epoch ms the dictation started. */
  startedAtMs: number;
  bytes: number;
}
export const voiceAudioList = () => invoke<VoiceAudio[]>("voice_audio_list");
/** Resolves to the ids whose recording is still on disk afterwards. */
export const voiceAudioDelete = (args: { ids: string[] }) => invoke<string[]>("voice_audio_delete", args);
/** Remove temp files a failed repair left behind; how many went. */
export const voiceAudioSweep = () => invoke<number>("voice_audio_sweep");
/** Make a recording a crash cut off whole again; its length in ms (0 = nothing survived, deleted). */
export const voiceAudioRepair = (args: { id: string }) => invoke<number>("voice_audio_repair", args);

// ── OS permissions (permissions.rs) ─────────────────────────────────────────

export const checkPermissions = () => invoke<Permissions>("check_permissions");
export const requestMicrophone = () => invoke<void>("request_microphone");
export const probeSystemAudio = () => invoke<string>("probe_system_audio");

/** `verify_stt_key` (commands/key_check.rs): does the vendor accept this speech-to-text key? */
/** "regionUnsupported": the vendor refused because of where the request comes
 *  from (HK / mainland China), not the key. */
export type KeyCheck = "accepted" | "rejected" | "regionUnsupported" | "unknown";
export const verifySttKey = (args: { provider: string; key: string }) => invoke<KeyCheck>("verify_stt_key", args);
/** pane: "microphone" | "system-audio" | "input-monitoring" | "accessibility" | "keyboard" */
export const openPrivacySettings = (args: { pane: string }) => invoke<void>("open_privacy_settings", args);
export const appIdentity = () => invoke<AppIdentity>("app_identity");

// ── Tray & launch at login (tray.rs, autostart.rs) ──────────────────────────

export const setTrayLabels = (args: { labels: TrayLabels }) => invoke<void>("set_tray_labels", args);
export const trayActive = () => invoke<boolean>("tray_active");
/** The main window has a quit request (src-tauri/src/quit.rs): give the
 *  meeting's save time before the backend's fallback exit. */
export const quitAcknowledged = () => invoke<void>("quit_acknowledged");
export const launchAtLoginStatus = () => invoke<boolean>("launch_at_login_status");
export const setLaunchAtLogin = (args: { enabled: boolean }) => invoke<boolean>("set_launch_at_login", args);
type OnPercent = (pct: number) => void;
/** Download, verify and install the update `rid` (from the updater plugin's
 *  `check`); each new whole percent downloaded goes to `onProgress`. */
export const installUpdate = (args: { rid: number; onProgress: OnPercent }) =>
  invoke<void>("install_update", { rid: args.rid, onProgress: new Channel<number>(args.onProgress) });
export const markShowOnNextLaunch = () => invoke<void>("mark_show_on_next_launch");
export const clearShowOnNextLaunch = () => invoke<void>("clear_show_on_next_launch");

// ── Call detection (meeting_detect.rs) ──────────────────────────────────────

/** Start (or stop) the watcher that reports another app starting a call, with
 *  the app ids the user muted. Safe to call repeatedly. */
export const setMeetingDetection = (args: { enabled: boolean; mutedApps: string[] }) =>
  invoke<void>("set_meeting_detection", args);

// ── Desktop extensions (extensions.rs) ──────────────────────────────────────

/** Text in both app languages (a manifest's names and labels). */
export interface LocalizedText {
  "zh-TW": string;
  en: string;
}

/** Where a manifest-declared action button appears. */
export type ExtensionActionPlace = "draft" | "recording" | "live";

/** A button an extension declares (manifest `actions[]`). */
export interface ExtensionAction {
  id: string;
  on: ExtensionActionPlace;
  label: LocalizedText;
  /** Fields of the action's context that must be present and non-empty for
   *  the button to be enabled (looked up on `context.draft` for draft actions,
   *  on the context itself otherwise), e.g. `["meetingUrl"]`. */
  requires?: string[];
}

/** An extension's manifest as Parley validated it (manifest.rs `Manifest`). */
export interface ExtensionManifest {
  id: string;
  name: LocalizedText;
  publisher?: string | null;
  version?: string | null;
  description?: LocalizedText | null;
  scopes: string[];
  events: string[];
  actions: ExtensionAction[];
  hosts: { desktop?: { command: string; args?: string[]; platforms: string[] } | null; cloud?: unknown };
}

/** signed: installed from a package signed by a key Parley trusts; folder:
 *  run in place from a local folder (developer mode). */
export type ExtensionOrigin = "signed" | "folder";

export type ExtensionRunState = "starting" | "running" | "restarting" | "crashed" | "stopped";

/** `ui.status`: the line an extension shows under its name. */
export interface ExtensionStatusLine {
  text: string | Partial<LocalizedText> | null;
  state: "ok" | "busy" | "error";
}

/** One installed extension (extensions.rs `ExtensionView`). */
export interface ExtensionInfo {
  id: string;
  name: LocalizedText;
  publisher: string | null;
  version: string | null;
  description: LocalizedText | null;
  origin: ExtensionOrigin;
  enabled: boolean;
  /** The scopes the user granted at install. */
  scopes: string[];
  events: string[];
  actions: ExtensionAction[];
  /** Its live-source label: `ext:<id>`. */
  source: string;
  root: string;
  logPath: string;
  state: ExtensionRunState;
  status: ExtensionStatusLine | null;
  lastError: string | null;
}

export interface ExtensionsList {
  developerMode: boolean;
  extensions: ExtensionInfo[];
}

/** A package or folder read for the install sheet (registry.rs `Inspected`). */
export interface ExtensionInspected {
  manifest: ExtensionManifest;
  origin: ExtensionOrigin;
  /** An extension with this id is installed: installing upgrades it. */
  replaces: boolean;
}

/** Events the app reports to extensions (the meeting lifecycle is reported by
 *  the backend itself). */
export type ExtensionAppEvent = "recording.saved" | "recording.analyzed" | "draft.upcoming";

export const extensionsList = () => invoke<ExtensionsList>("extensions_list");
export const extensionsSetDeveloperMode = (args: { enabled: boolean }) =>
  invoke<ExtensionsList>("extensions_set_developer_mode", args);
/** Read a package (signature checked) or, in developer mode, a folder. Installs nothing. */
export const extensionInspect = (args: { path: string }) => invoke<ExtensionInspected>("extension_inspect", args);
/** Install after the user agreed to the permissions; re-verifies the package. */
export const extensionInstall = (args: { path: string }) => invoke<ExtensionsList>("extension_install", args);
export const extensionSetEnabled = (args: { id: string; enabled: boolean }) =>
  invoke<ExtensionsList>("extension_set_enabled", args);
export const extensionUninstall = (args: { id: string }) => invoke<ExtensionsList>("extension_uninstall", args);
export const extensionDispatchEvent = (args: { kind: ExtensionAppEvent; data: unknown }) =>
  invoke<void>("extension_dispatch_event", args);
/** A manifest-declared button was pressed. `context.on` must match the action's place. */
export const extensionInvokeAction = (args: {
  extensionId: string;
  actionId: string;
  context: { on: ExtensionActionPlace; draft?: unknown; recordingId?: string; meetingId?: string };
}) => invoke<void>("extension_invoke_action", args);
/** Answer an `extension://import` request. */
export const extensionReply = (args: { requestId: string; ok: boolean; data?: unknown; error?: string }) =>
  invoke<void>("extension_reply", args);

// ── Parley app request signature (app_signature.rs) ──────────────────────────

/** The `X-Parley-Signature` value for a request to the Parley cloud, or null
 *  (no key in this build, or `url` is not on the cloud origin). `token` is the
 *  bearer token, null for an anonymous request. Call through
 *  src/lib/cloud/signature.ts. */
export const cloudSignature = (args: { method: string; url: string; token: string | null }) =>
  invoke<string | null>("cloud_signature", args);
/** The cloud refused a signature for clock skew: adopt its `serverTime` (Unix seconds). */
export const cloudNoteServerTime = (args: { serverTime: number }) => invoke<void>("cloud_note_server_time", args);
