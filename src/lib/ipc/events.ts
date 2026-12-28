import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauri } from "../platform";
import type { SessionEvent } from "../voiceTyping/transcript";
import type { LocalSttProgress, LocalSttSlowPayload } from "../transcription/localModels";
import type { MicAppPayload } from "../meeting/detect";

/**
 * The Tauri event contract: the names the backend emits, their payloads, and
 * the one way to subscribe. Nothing outside src/lib/ipc imports
 * `@tauri-apps/api/event` (enforced by ipc/boundary.test.ts).
 *
 * Events the frontend windows send each other (settings sync, the overlay's
 * buttons, finding-solution, …) keep their name constants next to the code
 * that owns them; they go through {@link listenEvent} / {@link emitEvent} too,
 * with the payload type given at the call site.
 */
export type { Event, EventCallback, UnlistenFn } from "@tauri-apps/api/event";

// ── Names the backend emits ─────────────────────────────────────────────────

/** A transcript segment, partial or final (transcription/common.rs). Shared by
 *  meetings and voice typing; `source` "voice-typing" belongs to the overlay. */
export const TRANSCRIPT_SEGMENT_EVENT = "transcript://segment";
/** Live input level, ~10×/s. */
export const AUDIO_LEVEL_EVENT = "audio://level";
/** Live delivery coaching on the "me" mic. */
export const AUDIO_PROSODY_EVENT = "audio://prosody";
/** The meeting capture started or stopped. */
export const MEETING_STATUS_EVENT = "meeting://status";
/** A transcription session failed for good (see capture.rs `Failure`). */
export const MEETING_ERROR_EVENT = "meeting://error";
/** A non-fatal meeting warning (system audio missing). */
export const MEETING_WARNING_EVENT = "meeting://warning";
/** One STT leg's link state (reconnecting / live again). */
export const MEETING_TRANSCRIPTION_EVENT = "meeting://transcription";
/** The computer came back from sleep: `{ sleptMs }` (sleep_watch.rs). */
export const SYSTEM_WAKE_EVENT = "system://wake";
/** Speaker-diarization progress (model download, decoding, clustering). */
export const DIARIZE_PROGRESS_EVENT = "diarize://progress";
/** An STT session's socket opened. */
export const STT_CONNECTED_EVENT = "stt://connected";
/** An STT session closed after its final answer. */
export const STT_CLOSED_EVENT = "stt://closed";
/** Onboarding's microphone check failed (mic_check.rs), payload like `meeting://error`. */
export const MIC_CHECK_ERROR_EVENT = "miccheck://error";
/** Seconds of audio a session sent to a provider, for the usage log. */
export const STT_USAGE_EVENT = "usage://stt";
/** The push-to-talk key went down / up. */
export const VOICE_TYPING_PTT_EVENT = "voicetyping://ptt";
/** A dictation's STT session failed. */
export const VOICE_TYPING_ERROR_EVENT = "voicetyping://error";
/** A recorded dictation's file is complete (voice_typing/audio.rs), sent just
 *  before its `stt://closed`. */
export const VOICE_TYPING_AUDIO_EVENT = "voicetyping://audio";
/** The dictation lifecycle shown by the overlay (`start` from Rust; the other
 *  phases from the host window). */
export const VOICE_TYPING_SESSION_EVENT = "voicetyping://session";
/** The OAuth loopback finished. */
export const AUTH_CALLBACK_EVENT = "auth://callback";
/** An MCP client queued session commands. */
export const SESSION_COMMANDS_EVENT = "session://commands";
/** The app menu cleared the analysis cache. */
export const CACHE_CLEAR_ANALYSIS_EVENT = "cache://clear-analysis";
/** The app menu cleared the speaker-name cache. */
export const CACHE_CLEAR_SPEAKERS_EVENT = "cache://clear-speakers";
/** On-device model download progress (local_stt.rs `PROGRESS_EVENT`). */
export const LOCAL_STT_PROGRESS_EVENT = "local-stt://progress";
/** Emitted (at most once per session) when on-device decoding falls behind
 *  real time (local_stt.rs `SLOW_EVENT`). */
export const LOCAL_STT_SLOW_EVENT = "local-stt://slow";
/** Another app has held the microphone long enough to be a call
 *  (meeting_detect.rs). */
export const MEETING_DETECTED_EVENT = "meeting://detected";
/** An app announced by {@link MEETING_DETECTED_EVENT} released the mic. */
export const MEETING_DETECT_ENDED_EVENT = "meeting://ended";
/** The installed extensions, their run state or a status line changed: re-read `extensions_list`. */
export const EXTENSIONS_CHANGED_EVENT = "extensions://changed";
/** An extension asked to import a recording; answer with `extension_reply`. */
export const EXTENSION_IMPORT_EVENT = "extension://import";
/** An extension's live source joined or left the recording meeting. */
export const EXTENSION_LIVE_EVENT = "extension://live";
/** An extension's audio stream could not be transcribed (the meeting goes on). */
export const EXTENSION_LIVE_ERROR_EVENT = "extension://live-error";

// ── Their payloads (as serialized: snake_case unless the Rust side renames) ─

export interface TranscriptSegmentPayload {
  id: string;
  /** "me" | "them" for a meeting, "voice-typing" for a dictation, "mic-check"
   *  for onboarding's microphone check. */
  source: string;
  /** Diarized speaker number within this source (0 = unknown / single speaker). */
  speaker: number;
  text: string;
  is_final: boolean;
  start_ms: number;
  end_ms: number;
  /** The backend session that produced it; null for a meeting's segments. */
  session: number | null;
  /** An extension source's (`ext:<id>`) name for `speaker`, when it knows one. */
  speaker_name?: string | null;
}

export interface AudioLevelPayload {
  source: string;
  level: number;
  session: number | null;
}

export interface ProsodyPayload {
  source: string;
  f0_hz: number;
  pitch_var_semitones: number;
  monotony_score: number;
  speech_rate_hz: number;
  session_rate_hz: number;
  voiced_ratio: number;
  silence_ms: number;
  longest_pause_ms: number;
  speaking: boolean;
  filled_pause: boolean;
  farend_active: boolean;
}

export interface MeetingErrorPayload {
  source: string;
  /** Hosted: "quota" (402) | "auth" (401 expired session) | "refused" (the
   *  cloud refused this build's app signature with a non-skew 403; shows the
   *  generic connection message, no redial) | "update-required" (its 426: the
   *  cloud no longer accepts this build; opens the update dialog, no redial,
   *  the meeting keeps recording). BYOK: "key"
   *  (rejected vendor key) | "region" (the vendor refuses the user's region).
   *  On-device: "local-missing" | "local-memory" |
   *  "local" (see lib/transcription/errors.ts). Any: "capture" (no audio
   *  source) | "connect". */
  code: string;
  message: string;
}

export interface MeetingWarningPayload {
  /** "system-audio-silent" | "system-audio-unavailable" |
   *  "system-audio-call-device-unavailable" (Windows: the separate output the
   *  call plays on could not be captured) |
   *  "microphone-lost" | "microphone-restored" (the mic came back after a
   *  "microphone-lost") */
  code: string;
  message?: string;
}

export type TranscriptionLinkPayload =
  /** A leg died or a handshake failed and a redial is scheduled. Fires once per
   *  attempt while offline; `attempt` is 1-based and consecutive. */
  | {
      source: string;
      state: "reconnecting";
      attempt: number;
      /** Set when Parley Cloud refused the session rather than the link
       *  dropping: "auth" (it did not accept the session) or "quota". The
       *  backend redials anyway, slowly, for as long as the meeting records
       *  (#728). Absent from older backends and for a plain drop. */
      reason?: TranscriptionRefusal | null;
      /** Why the leg dropped, as a short normalized key ("send failed",
       *  "connect timed out", "HTTP 429", …) for the recording's transcript
       *  health. Absent from older backends. */
      cause?: string | null;
    }
  /** A leg's handshake completed — including the meeting's very first one
   *  (leg 0), which the store ignores because nothing was reconnecting. */
  | { source: string; state: "live"; leg: number }
  /** No audio is being captured (and the meeting is not paused): the backend
   *  closed this source's session instead of redialling one that would idle
   *  out, and dials again — reporting "live" — once audio arrives. */
  | { source: string; state: "no_audio" };

/** Why Parley Cloud refused a meeting's live transcription session. */
export type TranscriptionRefusal = "auth" | "quota";

export interface DiarizeProgressPayload {
  stage: string;
  /** Items done (segments embedded, or bytes downloaded). */
  received: number;
  /** Total (0 ⇒ indeterminate stage). */
  total: number;
}

export interface SttConnectedPayload {
  source: string;
  session: number | null;
  /** The session answers a finalize with its final tokens. */
  acksFinalize?: boolean;
}

export interface SttClosedPayload {
  source: string;
  session: number | null;
}

export interface SttUsagePayload {
  provider: string;
  source: string;
  seconds: number;
}

export interface VoiceTypingErrorPayload {
  code: string;
  session: number | null;
}

export interface VoiceTypingAudioPayload {
  session: number | null;
  audioId: string;
  path: string;
  durationMs: number;
}

export interface PttPayload {
  down: boolean;
}

export interface ExtensionImportPayload {
  requestId: string;
  extensionId: string;
  extensionName: { "zh-TW": string; en: string };
  /** The cloud `POST /v1/recordings` body (validated: segments present). */
  body: ExtensionImportBody;
}

/** The import body, shared with the cloud API. */
export interface ExtensionImportBody {
  externalId?: string | null;
  title?: string | null;
  startedAt?: string | null;
  durationMs?: number | null;
  platform?: string | null;
  meetingUrl?: string | null;
  draftId?: string | null;
  folderId?: string | null;
  participants?: { name?: string; email?: string }[] | null;
  segments: { startMs: number; endMs: number; speaker?: string | null; text: string }[];
}

export interface ExtensionLivePayload {
  state: "attached" | "detached";
  meetingId: string;
  extensionId: string;
  streamId: string;
  /** `ext:<id>`: the transcript source its segments carry. */
  source: string;
  kind: "transcript" | "audio";
  /** What the extension calls the source ("Meet bot"). */
  label: string;
}

export interface SystemWakePayload {
  /** How long the machine was asleep (ms), as the heartbeat measured it. */
  sleptMs: number;
}

export interface AuthCallbackPayload {
  token?: string;
  error?: string;
}

/** Every backend event's payload, by name. */
export interface BackendEventPayloads {
  [TRANSCRIPT_SEGMENT_EVENT]: TranscriptSegmentPayload;
  [AUDIO_LEVEL_EVENT]: AudioLevelPayload;
  [AUDIO_PROSODY_EVENT]: ProsodyPayload;
  /** "recording" | "idle" … — only the change itself is ever used. */
  [MEETING_STATUS_EVENT]: string;
  [MEETING_ERROR_EVENT]: MeetingErrorPayload;
  [MEETING_WARNING_EVENT]: MeetingWarningPayload;
  [MEETING_TRANSCRIPTION_EVENT]: TranscriptionLinkPayload;
  [DIARIZE_PROGRESS_EVENT]: DiarizeProgressPayload;
  [STT_CONNECTED_EVENT]: SttConnectedPayload;
  [STT_CLOSED_EVENT]: SttClosedPayload;
  [MIC_CHECK_ERROR_EVENT]: MeetingErrorPayload;
  [STT_USAGE_EVENT]: SttUsagePayload;
  [VOICE_TYPING_PTT_EVENT]: PttPayload;
  [VOICE_TYPING_ERROR_EVENT]: VoiceTypingErrorPayload;
  [VOICE_TYPING_AUDIO_EVENT]: VoiceTypingAudioPayload;
  [VOICE_TYPING_SESSION_EVENT]: SessionEvent;
  [AUTH_CALLBACK_EVENT]: AuthCallbackPayload;
  [SYSTEM_WAKE_EVENT]: SystemWakePayload;
  [SESSION_COMMANDS_EVENT]: unknown;
  [CACHE_CLEAR_ANALYSIS_EVENT]: unknown;
  [CACHE_CLEAR_SPEAKERS_EVENT]: unknown;
  [LOCAL_STT_PROGRESS_EVENT]: LocalSttProgress;
  [LOCAL_STT_SLOW_EVENT]: LocalSttSlowPayload;
  [MEETING_DETECTED_EVENT]: MicAppPayload;
  [MEETING_DETECT_ENDED_EVENT]: MicAppPayload;
  [EXTENSIONS_CHANGED_EVENT]: null;
  [EXTENSION_IMPORT_EVENT]: ExtensionImportPayload;
  [EXTENSION_LIVE_EVENT]: ExtensionLivePayload;
  [EXTENSION_LIVE_ERROR_EVENT]: MeetingErrorPayload;
}

export type BackendEvent = keyof BackendEventPayloads;

// ── Subscribing ─────────────────────────────────────────────────────────────

/**
 * Subscribe to an event. A backend event's payload type comes from
 * {@link BackendEventPayloads}; any other event names its payload type at the
 * call site. Exactly Tauri's `listen` — it rejects outside the Tauri shell;
 * see {@link listenIfTauri} for the guarded form.
 */
/**
 * Subscribe to `name`. With no `target` the listener hears the event whatever
 * window it was addressed to — Tauri's `listen` is "any target", so an
 * `emitTo("main", …)` reaches every window that listens this way. Pass this
 * window's label as `target` when only events addressed to it should count.
 */
export function listenEvent<E extends BackendEvent>(
  name: E,
  handler: EventCallback<BackendEventPayloads[E]>,
  target?: string,
): Promise<UnlistenFn>;
export function listenEvent<T>(name: string, handler: EventCallback<T>, target?: string): Promise<UnlistenFn>;
export function listenEvent(name: string, handler: EventCallback<unknown>, target?: string): Promise<UnlistenFn> {
  return target === undefined ? listen(name, handler) : listen(name, handler, { target });
}

const noop: UnlistenFn = () => {};

/**
 * {@link listenEvent}, but a no-op outside the Tauri shell (plain `vite` in a
 * browser, the unit suite): resolves to an unlisten that does nothing.
 */
export function listenIfTauri<E extends BackendEvent>(
  name: E,
  handler: EventCallback<BackendEventPayloads[E]>,
): Promise<UnlistenFn>;
export function listenIfTauri<T>(name: string, handler: EventCallback<T>): Promise<UnlistenFn>;
export function listenIfTauri(name: string, handler: EventCallback<unknown>): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(noop);
  return listen(name, handler);
}

/** Send an event to every window: Tauri's `emit`, as is. */
export { emit as emitEvent } from "@tauri-apps/api/event";

/**
 * The listeners a React effect (or any setup with a teardown) starts, released
 * together. `listen()` resolves its unlisten on a LATER tick, so a teardown
 * that runs first (StrictMode's dev double mount, HMR, a fast unmount) would
 * otherwise leave the late subscription attached — a duplicate handler for the
 * life of the window. A listener that resolves after `dispose()` is unlistened
 * the moment it arrives; one that fails to register goes to `onError`.
 */
export interface ListenerScope {
  track(subscription: Promise<UnlistenFn>): void;
  dispose(): void;
}

export function createListenerScope(onError: (error: unknown) => void): ListenerScope {
  let active = true;
  const live: UnlistenFn[] = [];
  return {
    track(subscription) {
      subscription
        .then((unlisten) => {
          if (active) live.push(unlisten);
          else unlisten();
        })
        .catch(onError);
    },
    dispose() {
      active = false;
      live.forEach((unlisten) => unlisten());
      live.length = 0;
    },
  };
}
