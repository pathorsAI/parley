/**
 * Where the desktop keeps its announcement state: localStorage, which every
 * window of the app shares, so the main window's pop-up and the Settings
 * window's list agree on it. Losing it costs one pop-up, at worst.
 */
import { existingUserState, freshInstallState, type AnnouncementState, type Note } from "./model";

const STATE_KEY = "parley.announcements.v1";
// Written by builds that showed GitHub release notes after an update. Its
// presence also says this computer ran Parley before.
const LEGACY_SEEN_KEY = "parley.seenReleaseNotesVersion";
const LEGACY_PENDING_KEY = "parley.pendingReleaseNotes";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parse(raw: string | null): AnnouncementState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<AnnouncementState>;
    if (!Array.isArray(value.seen)) return null;
    return {
      seen: value.seen.filter((id): id is string => typeof id === "string"),
      ...(typeof value.installedAt === "number" ? { installedAt: value.installedAt } : {}),
    };
  } catch {
    return null;
  }
}

/** The stored state, or null before the first launch of a build that has one. */
export function readAnnouncementState(): AnnouncementState | null {
  return parse(storage()?.getItem(STATE_KEY) ?? null);
}

/**
 * The stored state, created on the spot the first time. `onboarded` is whether
 * the user had finished onboarding before this — an existing user updating.
 */
export function loadAnnouncementState(notes: readonly Note[], onboarded: boolean, now = Date.now()): AnnouncementState {
  const stored = readAnnouncementState();
  if (stored) return stored;
  const s = storage();
  const ranBefore = onboarded || !!s?.getItem(LEGACY_SEEN_KEY) || !!s?.getItem(LEGACY_PENDING_KEY);
  const state = ranBefore ? existingUserState() : freshInstallState(notes, now);
  saveAnnouncementState(state);
  s?.removeItem(LEGACY_SEEN_KEY);
  s?.removeItem(LEGACY_PENDING_KEY);
  return state;
}

export function saveAnnouncementState(state: AnnouncementState): void {
  try {
    storage()?.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or unavailable: the pop-up may show again, nothing worse.
  }
}

/** Mark notes seen, keeping whatever else is stored. */
export function markAnnouncementsSeen(ids: readonly string[]): void {
  const current = readAnnouncementState() ?? { seen: [] };
  saveAnnouncementState({ ...current, seen: [...new Set([...current.seen, ...ids])] });
}
