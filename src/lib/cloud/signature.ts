import * as ipc from "../ipc/commands";
import { isTauri } from "../platform";
import { log } from "../log";
import { CLOUD_URL } from "./cloudUrl";
import { noteCloudResponse } from "./updateRequired";

/**
 * Parley app request signature (protocol v1), webview side.
 *
 * Every request to the Parley cloud carries `X-Parley-Signature`, an HMAC made
 * with a key that only official release builds carry, so the cloud can refuse
 * scripts that copied a session token. The key never reaches the webview (or
 * the JS bundle): Rust computes the header (`cloud_signature`,
 * src-tauri/src/app_signature.rs) and refuses any URL off the cloud origin.
 * A build without the key — any fork, a local build, the unit tests, the
 * browser preview — gets no header and sends requests exactly as before.
 *
 * This raises the cost of scripting the API from "copy a bearer token" to
 * "reverse the binary"; it is not attestation.
 *
 * Only Parley cloud URLs are ever signed: bring-your-own-key requests go to the
 * vendor without the header, and this module does not even ask Rust for them.
 *
 * The header is not CORS-safelisted, so the cloud must list it in its
 * `allowHeaders` before a signed build ships; otherwise WebKit's preflight
 * fails every signed webview call (see ../ai/webviewFetch.ts).
 */

export const SIGNATURE_HEADER = "X-Parley-Signature";

/** The cloud's 403 `error` when a signature's time is outside its window. */
const SKEW_ERROR = "app_signature_skew";

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Whether `url` is on the Parley cloud origin (an origin compare, never a prefix check). */
export function isCloudUrl(url: string): boolean {
  try {
    return new URL(url).origin === new URL(CLOUD_URL).origin;
  } catch {
    return false;
  }
}

/**
 * The signature header for `method url` with bearer `token` (null for an
 * anonymous request): `{ "X-Parley-Signature": … }`, or `{}` when the build has
 * no key, the URL is not the cloud, or we are not inside Tauri. Never throws.
 */
export async function signedHeaders(method: string, url: string, token: string | null): Promise<Record<string, string>> {
  if (!isTauri() || !isCloudUrl(url)) return {};
  try {
    const sig = await ipc.cloudSignature({ method: method.toUpperCase(), url, token: token || null });
    return sig ? { [SIGNATURE_HEADER]: sig } : {};
  } catch (e) {
    log.warn("cloud: could not sign request", { error: String(e) });
    return {};
  }
}

/**
 * Whether this build carries a signing key (an official release build): the
 * signing command answers for a cloud URL only with a key. False outside
 * Tauri. Never throws.
 */
export async function hasSigningKey(): Promise<boolean> {
  return !!(await signedHeaders("GET", `${CLOUD_URL}/me`, null))[SIGNATURE_HEADER];
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** The bearer token in `headers`' `Authorization`, or null. */
function bearerOf(headers: HeadersInit | undefined): string | null {
  const auth = new Headers(headers).get("authorization");
  return auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
}

/** A body fetch can send a second time. A stream is consumed by the first send. */
function canResend(body: BodyInit | null | undefined): boolean {
  return !(typeof ReadableStream !== "undefined" && body instanceof ReadableStream);
}

/** `serverTime` of the cloud's skew refusal, or null for any other response. */
async function skewServerTime(res: Response): Promise<number | null> {
  if (res.status !== 403) return null;
  try {
    const body = (await res.clone().json()) as { error?: unknown; serverTime?: unknown };
    return body.error === SKEW_ERROR && typeof body.serverTime === "number" && Number.isFinite(body.serverTime)
      ? body.serverTime
      : null;
  } catch {
    return null;
  }
}

/**
 * `fetchFn(input, init)` with a fresh signature, read from `init`'s method and
 * `Authorization`. The one place clock skew is handled: on the cloud's
 * `403 app_signature_skew` the cloud's time is handed to Rust (every later
 * signature, Rust's own included, uses it) and the request is sent once more,
 * re-signed — only when its body can be sent again. Any other answer, a 426
 * `app_update_required` or a 403 `app_signature_invalid` included, is returned
 * untouched for the caller to treat as an ordinary error. A cloud 426
 * `app_update_required` also raises the app-wide "update required" state
 * (./updateRequired), whatever the caller then does with the response.
 */
export async function fetchSigned(fetchFn: FetchFn, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetchSignedOnce(fetchFn, input, init);
  if (isCloudUrl(urlOf(input))) await noteCloudResponse(res, "rest");
  return res;
}

async function fetchSignedOnce(fetchFn: FetchFn, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = urlOf(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const token = bearerOf(init?.headers);
  const send = async (): Promise<{ res: Response; signed: boolean }> => {
    const sig = await signedHeaders(method, url, token);
    if (!sig[SIGNATURE_HEADER]) return { res: await fetchFn(input, init), signed: false };
    const headers = new Headers(init?.headers);
    headers.set(SIGNATURE_HEADER, sig[SIGNATURE_HEADER]);
    return { res: await fetchFn(input, { ...init, headers }), signed: true };
  };
  const first = await send();
  if (!first.signed || first.res.status !== 403 || !canResend(init?.body)) return first.res;
  const serverTime = await skewServerTime(first.res);
  if (serverTime === null) return first.res;
  log.info("cloud: clock skew reported by the cloud; re-signing once");
  try {
    await ipc.cloudNoteServerTime({ serverTime });
  } catch {
    return first.res;
  }
  await first.res.body?.cancel().catch(() => undefined);
  return (await send()).res;
}
