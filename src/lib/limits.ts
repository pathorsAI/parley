// Usage limits for the hosted "parley" provider — the service limits of the
// official/cloud build. They apply ONLY when the signed-in user picks the
// hosted "parley" provider; BYOK (bring-your-own-key) is uncapped because it
// never touches the Parley backend. This is the single source of truth for the
// client-side enforcement and the copy that explains it.
//
// The per-user monthly quotas (STT hours, LLM credits) are metered and enforced
// server-side — the constants here are the defaults the backend also uses, kept
// in sync for display fallbacks. The voice-typing cap is enforced on the client
// (with a Rust safety net) since it bounds a single live session, not a period.

/** Max length of a single hosted voice-typing dictation, in seconds. Past this
 *  the session auto-finalizes, delivering whatever was transcribed. Only
 *  applied for the "parley" STT provider. */
export const HOSTED_VOICE_TYPING_MAX_SECONDS = 600; // 10 minutes

/** Free monthly speech-to-text allowance, in seconds. Meeting transcription and
 *  voice typing SHARE this one pool (both stream through the same cloud relay).
 *  Authoritative value lives in the backend's `sttSecondsLimit`; mirrored here
 *  for display when the quota fetch hasn't landed yet. */
export const HOSTED_STT_MONTHLY_SECONDS = 40 * 60 * 60; // 40 hours

/** Default LLM credit allowance per user per month. A credit is a USD-denominated
 *  unit: LLM usage debits credits by the actual backend cost. Authoritative value
 *  lives in the backend's `llmCreditsLimit`; mirrored here for display fallback. */
export const HOSTED_LLM_MONTHLY_CREDITS = 10;

/** The longest recording hosted transcription accepts as one upload: 2.5 h.
 *  Mirrors the server's `MAX_UPLOAD_AUDIO_SECONDS` — past it `POST /stt/batch`
 *  answers 413 `audio_too_long` — so a picked file over it is refused in the
 *  import wizard before anything is compressed or sent (replay/split.ts), and
 *  the Rust batch adapter (transcription/parley.rs `HOSTED_MAX_UPLOAD_SECONDS`)
 *  refuses one that gets past the wizard. */
export const HOSTED_MAX_UPLOAD_SECONDS = 9000;

/** The longest part an uploaded recording is sent to hosted transcription in.
 *  The server caps one upload at 6 hours (STT_MAX_SESSION_SECONDS); parts stay
 *  10 minutes under it so a container's slightly-off declared duration can't
 *  push a part over. Longer files are split into equal parts (replay/split.ts).
 *  Unreachable while {@link HOSTED_MAX_UPLOAD_SECONDS} is below it: a file that
 *  long is refused before a split is offered. */
export const HOSTED_MAX_PART_SECONDS = 5 * 3600 + 50 * 60;

/** Parley Cloud's edge refuses a request body over this (replay.rs
 *  `HOSTED_UPLOAD_LIMIT_BYTES`), so a file that can't be compressed and is
 *  larger can never be transcribed by the hosted provider. */
export const HOSTED_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
