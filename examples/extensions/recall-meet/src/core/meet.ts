// Google Meet URL detection. Recall supports Zoom/Teams/Webex too, but this
// reference extension is scoped to Meet.

import { trimSlashes } from "./strings.ts";

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

/** Returns the canonical `https://meet.google.com/abc-defg-hij` or null. */
export function normalizeMeetUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim().startsWith("http") ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return null;
  }
  if (url.hostname !== "meet.google.com") return null;
  const code = trimSlashes(url.pathname).toLowerCase();
  if (!MEET_CODE.test(code)) return null;
  return `https://meet.google.com/${code}`;
}

export const MEET_PLATFORM = "google_meet";
