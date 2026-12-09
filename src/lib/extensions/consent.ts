// What an extension's declared scopes and events mean to the user, as the
// install sheet and Settings › Extensions phrase them. Pure: the components
// only translate the keys this returns.

import type { ExtensionActionPlace } from "../ipc/commands";
import type { TranslationKey } from "../../i18n/messages";

/** One sentence of the consent list: a key and its variables. */
export interface PermissionLine {
  key: TranslationKey;
  vars?: Record<string, string>;
}

const SCOPE_SENTENCE: Record<string, TranslationKey> = {
  "live:source": "extensions.scope.live",
  "recordings:import": "extensions.scope.import",
  "drafts:read": "extensions.scope.drafts",
};

const SCOPE_SHORT: Record<string, TranslationKey> = {
  "events:subscribe": "extensions.scopeShort.events",
  "live:source": "extensions.scopeShort.live",
  "recordings:import": "extensions.scopeShort.import",
  "drafts:read": "extensions.scopeShort.drafts",
};

const EVENT_SENTENCE: Record<string, TranslationKey> = {
  "meeting.started": "extensions.event.meetingStarted",
  "meeting.stopped": "extensions.event.meetingStopped",
  "recording.saved": "extensions.event.recordingSaved",
  "recording.analyzed": "extensions.event.recordingAnalyzed",
  "draft.upcoming": "extensions.event.draftUpcoming",
  "action.invoked": "extensions.event.actionInvoked",
};

export const PLACE_LABEL: Record<ExtensionActionPlace, TranslationKey> = {
  draft: "extensions.place.draft",
  recording: "extensions.place.recording",
  live: "extensions.place.live",
};

/**
 * One line per declared scope, with `events:subscribe` spelled out as one line
 * per subscribed event (or one general line when it lists none).
 */
export function permissionLines(scopes: readonly string[], events: readonly string[]): PermissionLine[] {
  const lines: PermissionLine[] = [];
  for (const scope of scopes) {
    if (scope === "events:subscribe") {
      if (events.length === 0) lines.push({ key: "extensions.scope.events" });
      for (const event of events) {
        const key = EVENT_SENTENCE[event];
        lines.push(key ? { key } : { key: "extensions.event.other", vars: { event } });
      }
      continue;
    }
    const key = SCOPE_SENTENCE[scope];
    lines.push(key ? { key } : { key: "extensions.scope.other", vars: { scope } });
  }
  return lines;
}

/** The short name of a granted scope (Settings rows); unknown ones as written. */
export function scopeShortKey(scope: string): TranslationKey | null {
  return SCOPE_SHORT[scope] ?? null;
}
