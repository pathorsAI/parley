/**
 * Replay store selectors.
 *
 * A thin, typed surface over the store's replay slice (`appMode`, `replay`,
 * `replayPlayheadMs`, `setReplayPlayhead`, `exitReplay`, `replayTrim`) so the
 * rest of `components/replay/*` doesn't reach into the raw store shape directly.
 * The `replay.*` i18n keys live in messages.ts, so components use `useI18n().t`
 * directly — there's no longer an i18n shim here.
 */
import { useStore, type ReplayTrim } from "../../lib/store";
// Canonical contract published by the ingest module.
import type { ReplaySession } from "../../lib/replay/types";

export type { ReplaySession } from "../../lib/replay/types";

export function useAppMode(): "live" | "replay" {
  // The library route never hosts a replay spine; treat it as live for the
  // recording/analysis contract this hook publishes.
  return useStore((s) => (s.appMode === "study" ? "replay" : "live"));
}

export function useReplaySession(): ReplaySession | null {
  return useStore((s) => s.replay);
}

export function useReplayPlayheadMs(): number {
  return useStore((s) => s.replayPlayheadMs);
}

/**
 * Subscribe to a value DERIVED from the playhead (which row is active, …): the
 * component re-renders only when that value changes, not on every ~200 ms
 * playhead tick. Return a primitive (or a stable reference).
 */
export function useReplayPlayheadSelector<T>(select: (playheadMs: number) => T): T {
  return useStore((s) => select(s.replayPlayheadMs));
}

/** The playhead right now, without subscribing — for handlers and effects. */
export function getReplayPlayheadMs(): number {
  return useStore.getState().replayPlayheadMs;
}

/** Call `fn` whenever the playhead moves, outside React. Returns the unsubscribe. */
export function subscribeReplayPlayhead(fn: (playheadMs: number) => void): () => void {
  return useStore.subscribe((s, prev) => {
    if (s.replayPlayheadMs !== prev.replayPlayheadMs) fn(s.replayPlayheadMs);
  });
}

export function useSetReplayPlayhead(): (ms: number) => void {
  return useStore((s) => s.setReplayPlayhead);
}

/** Signal an explicit seek (scrubber/timeline/row) so the transcript scrolls to it. */
export function useBumpReplaySeek(): () => void {
  return useStore((s) => s.bumpReplaySeek);
}

export function useExitReplay(): () => void {
  return useStore((s) => s.exitReplay);
}

export function useReplayTrim(): ReplayTrim | null {
  return useStore((s) => s.replayTrim);
}

export function useSetReplayTrim(): (trim: ReplayTrim | null) => void {
  return useStore((s) => s.setReplayTrim);
}
