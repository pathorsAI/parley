import { AISDKError, APICallError, NoObjectGeneratedError, RetryError } from "ai";
import { log } from "../log";

/**
 * Turn an AI SDK error into a legible, single-line message.
 *
 * The SDK wraps the real failure: e.g. an `APICallError` with
 * message "Failed to process successful response" carries the actual parse /
 * validation failure (and often the provider's real error body) in `cause`.
 * Reading only `err.message` hides all of that. This walks the `cause` chain and
 * pulls out status codes, response bodies, and nested messages so failures are
 * self-diagnosing in the UI instead of an opaque wrapper.
 */
export function describeAiError(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;

  while (cur && typeof cur === "object" && !seen.has(cur) && depth < 5) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;

    if (typeof e.message === "string" && e.message.trim()) parts.push(e.message.trim());
    if (typeof e.statusCode === "number") parts.push(`HTTP ${e.statusCode}`);
    // The provider's actual error body (e.g. OpenRouter returning an error in a
    // 200 envelope) — the most useful field, truncated to stay readable.
    const body = e.responseBody ?? e.text ?? e.data;
    if (typeof body === "string" && body.trim()) parts.push(truncate(body.trim()));
    // Type-validation errors carry the offending value.
    if (e.value !== undefined) parts.push(`value: ${truncate(formatUnknown(e.value))}`);

    cur = e.cause;
    depth++;
  }

  // De-dup consecutive repeats (cause often re-states the parent message).
  const deduped = parts.filter((p, i) => p && p !== parts[i - 1]);
  const msg = deduped.join(" — ");
  return msg || (err instanceof Error ? err.message : String(err)) || "Unknown error";
}

function truncate(s: string, max = 600): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function formatUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * Classify a hosted-"parley" LLM failure into a stable code so the UI can show
 * an actionable message instead of a raw "HTTP 402". Mirrors the STT classifier
 * in capture.rs: 402 = out of credits, 401 / expired session = auth. Returns
 * null for any other provider or an unrelated failure, so callers fall back to
 * the generic {@link describeAiError} string. Walks the SDK's `cause` chain
 * because the real status usually sits on a nested APICallError.
 */
export function hostedLlmErrorCode(err: unknown, provider: string): "credits" | "auth" | "busy" | "region" | null {
  if (provider !== "parley") return null;
  let code: "credits" | "auth" | "busy" | null = httpStatusOf(err) === 429 ? "busy" : null;
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;
  while (cur && typeof cur === "object" && !seen.has(cur) && depth < 5) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    const status = e.statusCode;
    if (status === 451 || parseJson(e.responseBody)?.error === "region_blocked") return "region";
    if (!code) code = creditsOrAuthCode(status, e);
    cur = RetryError.isInstance(cur) ? cur.lastError : e.cause;
    depth++;
  }
  return code;
}

function creditsOrAuthCode(status: unknown, e: Record<string, unknown>): "credits" | "auth" | null {
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  if (status === 402 || msg.includes("402")) return "credits";
  if (status === 401 || msg.includes("401") || msg.includes("unauthorized")) return "auth";
  return null;
}

/**
 * The HTTP status a failed call came back with, walking the SDK's wrappers (a
 * RetryError's last attempt, `cause` chains). `undefined` for a failure that
 * never got a response.
 */
export function httpStatusOf(err: unknown): number | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === "object" && !seen.has(cur) && depth < 5; depth++) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    if (typeof e.statusCode === "number") return e.statusCode;
    cur = RetryError.isInstance(cur) ? cur.lastError : e.cause;
  }
  return undefined;
}

/**
 * Did the server refuse the call for capacity — rate limited (429) or a 5xx?
 * The format fallbacks (non-streamed, json_object) re-send the same prompt in a
 * different response shape; that cannot help such a call and only adds more
 * requests to a provider that is already refusing them, so they skip it.
 */
export function isCapacityFailure(err: unknown): boolean {
  const status = httpStatusOf(err);
  return status !== undefined && (status === 429 || status >= 500);
}

/**
 * Did this call fail because it ran out of time — our own deadline
 * (ai/deadline.ts), an abort, or a transport-level timeout? Walks the SDK's
 * `cause` chain like the classifiers above, since the abort reason usually sits
 * under a wrapper. Same test as the connection check's (connectionTest.ts
 * isAbort), so a timeout reads the same everywhere.
 */
export function isTimeoutError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;
  while (cur && typeof cur === "object" && !seen.has(cur) && depth < 5) {
    seen.add(cur);
    const e = cur as Record<string, unknown>;
    if (e.name === "AbortError" || e.name === "TimeoutError") return true;
    const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
    if (/\btimed out\b|\btimeout\b/.test(msg)) return true;
    cur = e.cause;
    depth++;
  }
  return false;
}

/**
 * `s` with anything that looks like a credential replaced by `[redacted]`:
 * a bearer token, an API key (`sk-…`, `prly_…`, `gsk_…`, …), a JWT, or a long
 * unbroken run of key-like characters. For text from a server that is about
 * to be logged. Exported for tests.
 */
export function redactSecrets(s: string): string {
  return s
    .replace(/\bBearer\s+[A-Z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/\b(?:sk|pk|rk|gsk|prly|xox[abp])[-_][A-Z0-9_-]{8,}/gi, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]");
}

function parseJson(s: unknown): Record<string, unknown> | undefined {
  if (typeof s !== "string") return undefined;
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Diagnostic fields pulled from an AI SDK error — privacy-safe: status codes,
 * provider error codes, finishReason, token COUNTS, and output LENGTHS only
 * (never content), plus the capped message of an error that is not the SDK's
 * own — a transport failure, our own sign-in guard. These explain a failure,
 * e.g. `finishReason "length"` + a near-empty output ⇒ a reasoning model burned
 * its whole budget on hidden reasoning (Groq → `json_validate_failed`,
 * `failed_generation: ""`).
 */
function fillApiCallMeta(out: Record<string, unknown>, inner: unknown): void {
  if (!APICallError.isInstance(inner)) return;
  out.status = inner.statusCode;
  out.retryable = inner.isRetryable;
  const body = parseJson(inner.responseBody);
  const perr = body?.error as Record<string, unknown> | undefined;
  if (perr?.code) out.code = perr.code;
  // An auth refusal says why in its own body — an OpenAI-shaped
  // `{ error: { code, message } }` or better-auth's top-level `{ code,
  // message }`. That is the server's wording, never the user's text, and
  // without it a 401 is undiagnosable from the field log.
  // Only fields of a JSON body: a raw body (a proxy's HTML page, a body
  // echoing request headers) is never written to the log, and token-like
  // strings are redacted from what is.
  if (inner.statusCode === 401 || inner.statusCode === 403) {
    const code = perr?.code ?? body?.code;
    if (typeof code === "string" && !out.code) out.code = redactSecrets(code).slice(0, 64);
    const message =
      (typeof perr?.message === "string" && perr.message) ||
      (typeof body?.message === "string" && body.message) ||
      "";
    if (message) out.serverMessage = redactSecrets(message).slice(0, 200);
  }
  if (typeof perr?.failed_generation === "string") out.failedGenLen = perr.failed_generation.length;
}

function fillGeneratedMeta(out: Record<string, unknown>, inner: unknown): void {
  if (!NoObjectGeneratedError.isInstance(inner)) return;
  out.finishReason = inner.finishReason;
  out.inputTokens = inner.usage?.inputTokens;
  out.outputTokens = inner.usage?.outputTokens;
  if (typeof inner.text === "string") out.textLen = inner.text.length;
}

function fillTransportMeta(out: Record<string, unknown>, inner: unknown): void {
  // A transport failure carries no status, and its name alone says nothing:
  // `error=TypeError` is WebKit's "Load failed" (a refused CORS preflight, no
  // network), Chromium's "Failed to fetch", or our own "sign-in required", and
  // which one it was is the whole diagnosis. Only for errors that are NOT the
  // SDK's own: a JSONParseError or TypeValidationError message embeds the
  // model's output, and a RetryError's quotes the provider's reply, and none of
  // that may reach a release log (see log.ts). Not every transport message is
  // content-free either: Chromium refuses a URL with credentials in it and
  // quotes the whole URL, password included, so those go before the cap does
  // (capping first could cut the URL inside its password and hide the `@`).
  if (!(inner instanceof Error) || AISDKError.isInstance(inner)) return;
  const message = stripUrlCredentials(inner.message).replace(/\s+/g, " ").trim();
  if (message) out.message = message.slice(0, 160);
}

function aiErrorMeta(err: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!err || typeof err !== "object") return out;
  out.error = (err as { name?: string }).name;

  // Once the SDK has retried a 429/5xx and given up, what it throws is a
  // RetryError, and the status that explains the failure sits on the last
  // attempt — logged as-is, every exhausted retry read `error=AI_RetryError`
  // and nothing else. Unwrap it and report the attempt count beside it.
  let inner: unknown = err;
  if (RetryError.isInstance(err)) {
    inner = err.lastError;
    out.attempts = err.errors.length;
    out.lastError = (inner as { name?: string } | null | undefined)?.name;
  }

  fillApiCallMeta(out, inner);
  fillGeneratedMeta(out, inner);
  fillTransportMeta(out, inner);
  return out;
}

/**
 * `https://alice:s3cr3t@gw.example.com/v1` → `https://gw.example.com/v1`, for
 * every URL in `text`. A custom provider's base URL may carry basic-auth
 * credentials, and WebView2's fetch TypeError for it reads "Request cannot be
 * constructed from a URL that includes credentials: <the URL>". The host stays:
 * which server refused is the diagnosis. The authority runs to the first `/`,
 * `?`, `#` or whitespace, and its LAST `@` ends the userinfo (as in the URL
 * parser), so an unencoded `@` in a password goes too. One pass, no
 * backtracking: the text is an error message that can quote user input.
 */
export function stripUrlCredentials(text: string): string {
  return text.replace(/:\/\/[^\s/?#]*/g, (authority) => {
    const at = authority.lastIndexOf("@");
    return at < 0 ? authority : `://${authority.slice(at + 1)}`;
  });
}

/** The raw model output from a failed structured call (the provider's
 *  `failed_generation`, or the generated text the SDK couldn't parse), if any —
 *  for dev-only diagnosis and a possible cross-model repair retry. */
function aiErrorRawText(err: unknown): string | null {
  if (NoObjectGeneratedError.isInstance(err) && typeof err.text === "string" && err.text.trim()) {
    return err.text;
  }
  if (APICallError.isInstance(err)) {
    const fg = (parseJson(err.responseBody)?.error as Record<string, unknown> | undefined)?.failed_generation;
    if (typeof fg === "string" && fg.trim()) return fg;
  }
  return null;
}

/**
 * Log a failed AI structured-output call so failures are diagnosable from the
 * rotating field log (and the in-app Field Log window). Two channels:
 *  - WARN: privacy-safe metadata (provider, model, status, error code,
 *    finishReason, token counts, output length) — always written.
 *  - DEBUG: the RAW model output (failed_generation / unparsed text, truncated).
 *    The log plugin keeps DEBUG only in dev builds, so the actual content is
 *    captured for debugging + a possible repair retry without leaking into
 *    release logs.
 */
export function logAiError(scope: string, fields: Record<string, unknown>, err: unknown): void {
  log.warn(`${scope}: failed`, { ...fields, ...aiErrorMeta(err) });
  const raw = aiErrorRawText(err);
  if (raw) log.debug(`${scope}: raw model output`, { ...fields, response: raw.slice(0, 4000) });
}
