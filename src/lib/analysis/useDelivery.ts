import { useEffect, useRef } from "react";
import { useLiveStore, useStore } from "../store";
import { useI18n } from "../../i18n";
import type { TranslationKey } from "../../i18n";
import { DeliveryCoach } from "./delivery";
import type { DeliveryNudgeKind, ProsodyMetrics } from "../types";

/** Selector for the gauges: latest prosody metrics (null until the first event). */
export function useProsody(): ProsodyMetrics | null {
  return useLiveStore((s) => s.prosody);
}

/** i18n key for each mic-derived nudge kind. "tone" and "filler" are supplied by
 *  the LLM-driven analysis engine, which pushes its own localized message. */
const NUDGE_KEY: Record<Exclude<DeliveryNudgeKind, "tone" | "filler">, TranslationKey> = {
  pace: "delivery.nudge.pace",
  monotone: "delivery.nudge.monotone",
  steamroll: "delivery.nudge.steamroll",
  deadair: "delivery.nudge.deadair",
  filledpause: "delivery.nudge.filledpause",
};

/**
 * LIVE delivery coach: while recording, watches the prosody stream and pushes
 * self-calibrating nudges (pace / monotone / steamroll / dead-air) to the store
 * for {@link DeliveryNudgeHost} to render. Mount once, via {@link DeliveryCoachHost}
 * (never directly in a large component: the prosody subscription re-renders its
 * host ~6–7×/s). The LLM
 * *tone* nudge is pushed separately by the analysis engine. No-op off-air.
 *
 * The coach is rebuilt per meeting and when tone analysis changes (which resets
 * its baselines); it's driven off the `prosody` slice, which updates ~6–7×/s.
 */
export function useDeliveryCoach(): void {
  const meetingStatus = useLiveStore((s) => s.meetingStatus);
  const startedAt = useLiveStore((s) => s.meetingStartedAt);
  const tone = useStore((s) => s.settings.delivery.tone);
  const prosody = useLiveStore((s) => s.prosody);
  const { t } = useI18n();

  const coachRef = useRef<DeliveryCoach | null>(null);
  // Keep the latest translator in a ref so the prosody effect needn't depend on
  // `t` (whose identity changes every render) and re-subscribe constantly.
  const messageRef = useRef<(k: Exclude<DeliveryNudgeKind, "tone" | "filler">) => string>(() => "");
  messageRef.current = (k) => t(NUDGE_KEY[k]);

  // Mic-derived signals are always on because they need no additional AI calls.
  useEffect(() => {
    coachRef.current =
      meetingStatus === "recording" ? new DeliveryCoach({ pace: true, pitch: true, pauses: true, tone }) : null;
  }, [meetingStatus, startedAt, tone]);

  // Drop any stored assessment when the tone/filler toggle flips, so re-enabling
  // shows the waiting state until a fresh pass populates it (never a stale read).
  useEffect(() => {
    useLiveStore.getState().setDeliveryAssessment(null);
  }, [tone]);

  // Feed each new prosody sample to the coach; surface any resulting nudge.
  useEffect(() => {
    if (meetingStatus !== "recording" || !prosody) return;
    const coach = coachRef.current;
    if (!coach) return;
    const nowMs = startedAt ? Date.now() - startedAt : 0;
    const trigger = coach.observe(prosody, nowMs);
    // The coach only emits mic-derived kinds; tone/filler are LLM-pushed elsewhere.
    if (!trigger || trigger.kind === "tone" || trigger.kind === "filler") return;
    useLiveStore.getState().pushDeliveryNudge({
      kind: trigger.kind,
      severity: trigger.severity,
      message: messageRef.current(trigger.kind),
    });
  }, [prosody, meetingStatus, startedAt]);
}

/**
 * Leaf host for {@link useDeliveryCoach}. Renders nothing; it exists so the
 * ~6–7×/s prosody subscription re-renders only this component instead of the
 * whole main window.
 */
export function DeliveryCoachHost(): null {
  useDeliveryCoach();
  return null;
}
