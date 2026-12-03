//! What the app does when Parley Cloud's chat route refuses the session.
//!
//! A hosted chat call (voice-typing polish first of all) answered 401 on every
//! request for weeks while the same session token kept working for hosted
//! speech-to-text and for `/me`. Each dictation still paid the round trip,
//! logged `status=401`, and pasted the raw transcript; nothing told the user
//! polish was not happening. So a 401 is now handled once, not on every call:
//!
//! 1. The session is re-validated (`refreshSession`, `/me`). If the cloud says
//!    it is gone, the app signs out as everywhere else (cloud/client.ts), and
//!    the polish needs a sign-in, which Settings already asks for.
//! 2. If the session is valid, the chat route alone is refusing it. Hosted
//!    chat calls are then skipped (polish falls back to the raw text at once)
//!    and Settings shows why. They are tried again after
//!    {@link REPROBE_AFTER_MS} — a server-side fix heals without a restart —
//!    and as soon as the session token changes (signing out and in again).
//!
//! The state lives in localStorage so the Settings window (its own webview,
//! same origin) can read what the main window found.

import { log } from "../log";

/** How long a refused session keeps hosted chat calls from going out before
 *  one is tried again. */
export const REPROBE_AFTER_MS = 10 * 60 * 1000;

const KEY = "parley:hosted-chat-auth";

/** The persisted refusal: when, for which token, and the server's reason. */
export interface HostedChatRefusal {
  at: number;
  /** A short fingerprint of the refused token, so a new sign-in clears it.
   *  Never the token itself. */
  token: string;
  code?: string | null;
}

/** The storage it is kept in, injectable for tests. */
export interface RefusalStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function store(): RefusalStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** A non-reversible fingerprint of a token (FNV-1a), enough to tell two apart. */
export function tokenFingerprint(token: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    h ^= token.codePointAt(i) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/** Whether a refusal is on record for the session `token` — what Settings
 *  shows a hint for, whatever its age (it clears on the next answer). */
export function hostedChatRefused(token: string | null, s: RefusalStore | null = store()): boolean {
  const r = readRefusal(s);
  return !!token && !!r && r.token === tokenFingerprint(token);
}

/** The refusal on record, if any. */
export function readRefusal(s: RefusalStore | null = store()): HostedChatRefusal | null {
  const raw = s?.getItem(KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as HostedChatRefusal;
    return typeof v?.at === "number" && typeof v?.token === "string" ? v : null;
  } catch {
    return null;
  }
}

export function clearRefusal(s: RefusalStore | null = store()): void {
  s?.removeItem(KEY);
}

/**
 * Whether hosted chat calls should be skipped right now for `token`: a refusal
 * is on record for this same token and is younger than
 * {@link REPROBE_AFTER_MS}. A refusal for another token is stale (the user
 * signed in again) and is dropped.
 */
export function hostedChatBlocked(
  token: string | null,
  now: number = Date.now(),
  s: RefusalStore | null = store(),
): boolean {
  if (!token) return false;
  const r = readRefusal(s);
  if (!r) return false;
  if (r.token !== tokenFingerprint(token)) {
    clearRefusal(s);
    return false;
  }
  return now - r.at < REPROBE_AFTER_MS;
}

/** Dependencies of {@link noteHostedChatRejected}, injectable for tests. */
export interface RejectDeps {
  /** Re-validate the session; signs out when the cloud says it is gone. */
  refreshSession: () => Promise<void>;
  /** The session token after that (null = signed out). */
  token: () => string | null;
  now: () => number;
  store: RefusalStore | null;
}

/**
 * A hosted chat call answered 401 with `token`. Re-validate the session and
 * record the outcome. Returns `"signedOut"` when the session was gone (the
 * app is signed out now), `"refused"` when the session is fine elsewhere and
 * the chat route alone refused it. Never throws.
 */
export async function noteHostedChatRejected(
  token: string,
  code: string | null,
  deps: RejectDeps,
): Promise<"signedOut" | "refused"> {
  try {
    await deps.refreshSession();
  } catch (error) {
    log.warn("ai.hostedAuth: session re-validation failed", { error: String(error) });
  }
  const after = deps.token();
  if (!after) {
    clearRefusal(deps.store);
    log.warn("ai.hostedAuth: hosted chat refused a session the cloud no longer has; signed out");
    return "signedOut";
  }
  if (after !== token) {
    // Signed in again while the request was out: the next call carries the
    // new session, so there is nothing to pause.
    clearRefusal(deps.store);
    return "refused";
  }
  deps.store?.setItem(
    KEY,
    JSON.stringify({ at: deps.now(), token: tokenFingerprint(after), code } satisfies HostedChatRefusal),
  );
  log.warn("ai.hostedAuth: hosted chat refuses a valid session; pausing hosted chat calls", {
    code,
    retryInMin: REPROBE_AFTER_MS / 60_000,
  });
  return "refused";
}
