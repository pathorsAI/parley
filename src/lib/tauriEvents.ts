import { toast } from "sonner";
import { useLiveStore, useStore, isMeetingActive, meetingElapsedMs } from "./store";
import { normalizeTranscriptText } from "./textNormalize";
import { log } from "./log";
import { translate } from "../i18n/messages";
import { isExtensionSource, type Source } from "./types";
import { speakerKey } from "./speakers/labels";
import { isLocalFailureCode, showLocalFailureToast } from "./transcription/localAlerts";
import { failureMessageKey } from "./transcription/errors";
import { markUpdateRequired, UPDATE_REQUIRED_CODE } from "./cloud/updateRequired";
import { stopBackendMeeting } from "./meeting/controls";
import { noteFinalSegment, noteReconnecting } from "./meeting/transcriptHealth";
import {
  AUDIO_PROSODY_EVENT,
  MEETING_ERROR_EVENT,
  MEETING_STATUS_EVENT,
  MEETING_TRANSCRIPTION_EVENT,
  MEETING_WARNING_EVENT,
  TRANSCRIPT_SEGMENT_EVENT,
  listenIfTauri,
  type UnlistenFn,
} from "./ipc/events";

/**
 * Subscribe to backend transcript events and feed them into the store. Returns
 * an unlisten function; call it on teardown. Safe to call when not running under
 * Tauri (e.g. plain `vite` in a browser) — it just resolves to a no-op.
 */
export async function listenForTranscript(): Promise<UnlistenFn> {
  return listenIfTauri(TRANSCRIPT_SEGMENT_EVENT, (event) => {
    const p = event.payload;
    // Voice-typing dictation and onboarding's mic check stream over the same
    // event but aren't a meeting's transcript — keep them out of the store.
    if (p.source === "voice-typing" || p.source === "mic-check") return;
    const external = isExtensionSource(p.source);
    normalizeTranscriptText(p.text)
      .then((text) => {
        const live = useLiveStore.getState();
        // An extension knows its speakers by name (a meeting bot sees the
        // call's participants): name the speaker once, unless the user
        // already named it.
        if (external && p.speaker > 0 && p.speaker_name?.trim()) {
          const key = speakerKey({ source: p.source as Source, speaker: p.speaker });
          if (!live.speakerNames[key]) live.setSpeakerName(key, p.speaker_name);
        }
        // The running meeting's transcript: the live store, whatever the main
        // window is showing.
        live.upsertSegment({
          id: p.id,
          // A meeting's segments are "me" | "them" | "mix", or an extension's "ext:<id>".
          source: p.source as Source,
          speaker: p.speaker,
          text,
          isFinal: p.is_final,
          startMs: p.start_ms,
          endMs: p.end_ms,
        });
        // Transcript health measures this meeting's own transcription; an
        // extension's lines arrive on the extension's schedule.
        if (p.is_final && !external) sampleFinalLag(p.id, p.end_ms);
      })
      .catch((error) => {
        log.warn("transcript: conversion failed", { segmentId: p.id, error: String(error) });
      });
  });
}

/**
 * Sample a final segment's lag for the recording's transcript health — the
 * recorded time elapsed when it reached the transcript (after normalization,
 * so what the user sees) minus where in the audio it ends. Only while
 * recording: a line finalizing during a pause or after stop has a frozen
 * clock to compare with. The live tail never counts.
 */
function sampleFinalLag(segmentId: string, endMs: number): void {
  if (segmentId.endsWith("-tail")) return;
  const s = useLiveStore.getState();
  if (s.meetingStatus !== "recording" || !s.liveMeetingId) return;
  noteFinalSegment(s.liveMeetingId, s.settings.transcriptionProvider, segmentId, endMs, meetingElapsedMs(s));
}

/**
 * Subscribe to backend prosody events (live delivery coaching on the "me" mic)
 * and feed them into the store. Mirrors {@link listenForTranscript}; no-op
 * outside Tauri. Only "me" is ever emitted, but we filter defensively.
 */
export async function listenForProsody(): Promise<UnlistenFn> {
  return listenIfTauri(AUDIO_PROSODY_EVENT, (event) => {
    const p = event.payload;
    if (p.source !== "me") return;
    useLiveStore.getState().setProsody({
      f0Hz: p.f0_hz,
      pitchVarSemitones: p.pitch_var_semitones,
      monotonyScore: p.monotony_score,
      speechRateHz: p.speech_rate_hz,
      sessionRateHz: p.session_rate_hz,
      voicedRatio: p.voiced_ratio,
      silenceMs: p.silence_ms,
      longestPauseMs: p.longest_pause_ms,
      speaking: p.speaking,
      filledPause: p.filled_pause,
      farendActive: p.farend_active,
    });
  });
}

/**
 * Subscribe to backend transcription-FAILURE events — the ones a redial can't
 * fix. Hosted mode makes 402 (out of credits) and 401 (expired session)
 * routine; a rejected BYOK key and a capture that never started are just as
 * final. A meeting stuck in any of them would otherwise sit in "recording"
 * with no transcript and no signal, so stop it and surface an actionable toast.
 *
 * A dropped connection is NOT one of them any more (#570): the backend keeps
 * the mic recording and redials, reporting progress on `meeting://transcription`
 * (see {@link listenForTranscriptionLink}). "connect" stays mapped for a
 * backend that still sends it, but a network blip mid-meeting no longer lands
 * here. No-op outside Tauri.
 */
export async function listenForMeetingError(): Promise<UnlistenFn> {
  return listenIfTauri(MEETING_ERROR_EVENT, (event) => {
    const { code } = event.payload;
    // Parley Cloud no longer accepts this build: the update dialog says so
    // (no toast on top), and the meeting is NOT stopped — the backend keeps
    // recording without a transcript and the user ends it as usual.
    if (code === UPDATE_REQUIRED_CODE) {
      markUpdateRequired("stt");
      return;
    }
    // Tear the (transcript-less) meeting down so the UI leaves "recording".
    useLiveStore.getState().stopMeeting();
    void stopBackendMeeting("meeting: stop after backend error failed", { code });
    const language = useStore.getState().settings.language;
    // On-device failures point at Settings › Transcription (a smaller model,
    // or the missing download) instead of the generic "can't connect".
    if (isLocalFailureCode(code)) {
      showLocalFailureToast(language, code);
      return;
    }
    // Unmapped codes fall back to "connect" (lib/transcription/errors.ts).
    toast.error(translate(language, failureMessageKey("meeting", code)));
  });
}

/**
 * Subscribe to the live transcript's link health (#570). Losing the network
 * mid-meeting used to end the whole recording; now the backend keeps the mic
 * recording, buffers what it can across the gap and redials with backoff —
 * the way iOS and Android already behave. This mirrors that into the store,
 * which drives the live screen's "reconnecting…" banner and makes the save
 * keep a recording whose transcript was cut short. A meeting may run two
 * sessions ("me" + "them" when diarization is off); the store holds the link
 * as reconnecting until every source that dropped is back. No-op outside Tauri.
 */
export async function listenForTranscriptionLink(): Promise<UnlistenFn> {
  return listenIfTauri(MEETING_TRANSCRIPTION_EVENT, (event) => {
    const p = event.payload;
    // An extension's audio stream redialling is that extension's business:
    // the meeting's own link (and its "reconnecting" banner) is unaffected.
    if (isExtensionSource(p.source)) {
      log.info("meeting: extension audio link", { source: p.source, state: p.state });
      return;
    }
    const store = useLiveStore.getState();
    if (p.state === "reconnecting") {
      log.info("meeting: transcription reconnecting", {
        source: p.source,
        attempt: p.attempt,
        reason: p.reason,
        cause: p.cause,
      });
      if (isMeetingActive(store.meetingStatus) && store.liveMeetingId) {
        const newEpisode = !store.transcriptionReconnectingSources.includes(p.source);
        noteReconnecting(store.liveMeetingId, store.settings.transcriptionProvider, p.source, newEpisode, p.cause);
      }
      store.reportTranscriptionLink(p.source, "reconnecting", p.reason ?? null);
      return;
    }
    if (p.state === "no_audio") {
      log.warn("meeting: no audio is being captured, transcription waits for it", { source: p.source });
      store.reportTranscriptionNoAudio(p.source);
      return;
    }
    if (p.state !== "live") return;
    // Log only the transition back, not every leg's first handshake.
    const wasReconnecting = store.transcriptionReconnectingSources.includes(p.source);
    store.reportTranscriptionLink(p.source, "live");
    if (wasReconnecting) {
      log.info("meeting: transcription live again", {
        source: p.source,
        leg: p.leg,
        stillReconnecting: useLiveStore.getState().transcriptionReconnectingSources,
      });
    }
  });
}

/**
 * Subscribe to NON-fatal meeting warnings. Today that's the system-audio
 * capture reporting it can't deliver the other party's audio (macOS: usually
 * the "System Audio Recording" permission is missing; Windows: no output
 * device could be looped back) — the meeting continues mic-only, but the user
 * should know why the remote side produces no transcript. De-duped per
 * meeting via a module flag reset on each `meeting://status` change.
 */
let warnedSystemAudio = false;
let warnedCallDevice = false;
export async function listenForMeetingWarning(): Promise<UnlistenFn> {
  const unStatus = await listenIfTauri(MEETING_STATUS_EVENT, () => {
    warnedSystemAudio = false;
    warnedCallDevice = false;
  });
  const unWarn = await listenIfTauri(MEETING_WARNING_EVENT, (event) => {
    const { code } = event.payload;
    // The microphone's outage is a state, not a one-off: the backend keeps
    // reopening the device and says when it is back, so it sets and clears.
    if (code === "microphone-lost" || code === "microphone-restored") {
      const lost = code === "microphone-lost";
      log.warn(lost ? "meeting: microphone lost, reopening" : "meeting: microphone capturing again");
      useLiveStore.getState().setMicrophoneWarning(lost);
      return;
    }
    // Windows: the call plays on its own output (the communications default)
    // and that one could not be captured, while the default output may be.
    if (code === "system-audio-call-device-unavailable") {
      if (warnedCallDevice) return;
      warnedCallDevice = true;
      useLiveStore.getState().setSystemAudioCallDeviceWarning(true);
      return;
    }
    if (code !== "system-audio-silent" && code !== "system-audio-unavailable") return;
    if (warnedSystemAudio) return;
    warnedSystemAudio = true;
    // A persistent live-screen banner, not a toast (⑥): the damage — a silent
    // counterpart — is only noticed minutes later, long after 10s expire.
    useLiveStore.getState().setSystemAudioWarning(true);
  });
  return () => {
    unStatus();
    unWarn();
  };
}

/** True when running inside the Tauri shell (vs a plain browser dev session).
 *  Defined in lib/platform.ts (which nothing else in the app imports, so it is
 *  safe for modules that need it at import time) and re-exported here because
 *  most of the app has always reached for it through this module. */
export { isTauri } from "./platform";
