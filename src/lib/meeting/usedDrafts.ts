// Which recording each draft became. A draft leaves the list once the meeting
// started from it has been saved; this remembers that, on this device, so a
// later "no such draft" can say what happened to it instead of only that it
// is gone. Ids only, never a draft's content.

import { useStore } from "../store";
import { log } from "../log";

const KEY = "parley:usedDrafts";
/** How many are remembered, newest last. */
export const USED_DRAFTS_KEPT = 50;

export interface UsedDraft {
  draftId: string;
  recordingId: string;
  usedAt: number;
}

function read(): UsedDraft[] {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (u): u is UsedDraft =>
        !!u && typeof u.draftId === "string" && typeof u.recordingId === "string" && typeof u.usedAt === "number",
    );
  } catch {
    return [];
  }
}

/** Remember that `draftId` was recorded as `recordingId`. */
export function noteUsedDraft(draftId: string, recordingId: string, usedAt: number = Date.now()): void {
  const next = [...read().filter((u) => u.draftId !== draftId), { draftId, recordingId, usedAt }];
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next.slice(-USED_DRAFTS_KEPT)));
  } catch {
    /* storage unavailable: the draft is still closed, only the note is lost */
  }
}

/** The recording `draftId` became, if this device recorded it. */
export function usedDraft(draftId: string): UsedDraft | undefined {
  return read().find((u) => u.draftId === draftId);
}

/** The draft a meeting was started from has been recorded: take it off the
 *  list now (not when the meeting started — a cancelled, discarded or empty
 *  meeting must leave it), and remember which recording it became. */
export function closeRecordedDraft(draftId: string, recordingId: string): void {
  noteUsedDraft(draftId, recordingId);
  useStore.getState().deleteDraft(draftId);
  log.info("drafts: closed, its meeting is saved", { draftId, recordingId });
}
