// Verification of Recall.ai webhooks (Svix scheme), using WebCrypto.
//
// Headers `webhook-id`, `webhook-timestamp`, `webhook-signature` (accounts made
// before 2025-12-15: `svix-*`). The signature list is space-separated
// `v1,<base64>`; the key is the base64 part of the `whsec_...` secret; the signed
// content is `${id}.${timestamp}.${rawBody}`.

const enc = new TextEncoder();

async function hmacSha256(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
}

function toBase64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCodePoint(x);
  return btoa(s);
}

function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.codePointAt(i) ?? 0;
  return out;
}

/** Constant-time compare of two strings. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a.codePointAt(i) ?? 0) ^ (b.codePointAt(i) ?? 0);
  return diff === 0;
}

export const DEFAULT_TOLERANCE_S = 300;

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export interface HeaderGetter {
  get(name: string): string | null;
}

/** Decode a `whsec_...` secret; throws if it is malformed or too short to be real. */
export function recallKeyBytes(secret: string): Uint8Array<ArrayBuffer> {
  if (!secret.startsWith("whsec_")) throw new Error("Recall secret must start with whsec_");
  let key: Uint8Array<ArrayBuffer>;
  try {
    key = fromBase64(secret.slice("whsec_".length));
  } catch {
    throw new Error("Recall secret is not valid base64");
  }
  if (key.length < 16) throw new Error("Recall secret is too short");
  return key;
}

export async function signRecall(secret: string, id: string, timestamp: number | string, rawBody: string): Promise<string> {
  const signed = `${id}.${timestamp}.${rawBody}`;
  const mac = await hmacSha256(recallKeyBytes(secret), signed);
  return `v1,${toBase64(mac)}`;
}

export async function verifyRecallWebhook(
  secret: string,
  headers: HeaderGetter,
  rawBody: string,
  nowS = Math.floor(Date.now() / 1000),
  toleranceS = DEFAULT_TOLERANCE_S,
): Promise<VerifyResult> {
  const id = headers.get("webhook-id") ?? headers.get("svix-id");
  const ts = headers.get("webhook-timestamp") ?? headers.get("svix-timestamp");
  const sigs = headers.get("webhook-signature") ?? headers.get("svix-signature");
  if (!id || !ts || !sigs) return { ok: false, reason: "missing webhook headers" };
  if (!/^\d{1,12}$/.test(ts) || Math.abs(nowS - Number(ts)) > toleranceS) {
    return { ok: false, reason: "timestamp outside tolerance" };
  }
  let expected: string;
  try {
    // Sign the timestamp exactly as received.
    expected = await signRecall(secret, id, ts, rawBody);
  } catch {
    return { ok: false, reason: "invalid secret" };
  }
  const ok = sigs.split(" ").some((s) => safeEqual(s.trim(), expected));
  return ok ? { ok: true } : { ok: false, reason: "signature mismatch" };
}
