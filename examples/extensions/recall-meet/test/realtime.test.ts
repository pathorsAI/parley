import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { RecallRealtimeEvent } from "../src/core/convert.ts";
import { signRecall, verifyRecallWebhook } from "../src/core/signature.ts";
import { MAX_BODY_BYTES, startRealtimeReceiver } from "../src/desktop/realtime.ts";
import { fixture } from "./fakes.ts";

const SECRET = `whsec_${Buffer.from("recall-signing-key-0123456789").toString("base64")}`;

function headers(h: Record<string, string>) {
  return { get: (n: string) => h[n.toLowerCase()] ?? null };
}

test("Recall signature: base64 HMAC over `${id}.${ts}.${body}`, webhook-* and legacy svix-* headers", async () => {
  const now = 1_765_260_000;
  const raw = JSON.stringify({ event: "transcript.data" });
  const sig = await signRecall(SECRET, "msg_1", now, raw);
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  assert.equal(sig, `v1,${createHmac("sha256", key).update(`msg_1.${now}.${raw}`).digest("base64")}`);

  const ok = (h: Record<string, string>, t = now) => verifyRecallWebhook(SECRET, headers(h), raw, t);
  assert.deepEqual(await ok({ "webhook-id": "msg_1", "webhook-timestamp": String(now), "webhook-signature": `v1,AAAA ${sig}` }), { ok: true });
  assert.deepEqual(await ok({ "svix-id": "msg_1", "svix-timestamp": String(now), "svix-signature": sig }), { ok: true });
  assert.equal((await ok({ "webhook-id": "msg_2", "webhook-timestamp": String(now), "webhook-signature": sig })).ok, false);
  assert.equal((await ok({ "webhook-id": "msg_1", "webhook-timestamp": String(now), "webhook-signature": sig }, now + 301)).ok, false);
  assert.equal((await ok({})).ok, false);
});

test("receiver refuses to start without a whsec_ secret", async () => {
  await assert.rejects(startRealtimeReceiver({ port: 0, secret: "", onEvent: () => {} }), /secret/);
});

test("receiver: only signed POSTs to the random path reach the handler; oversize bodies are rejected", async () => {
  const seen: RecallRealtimeEvent[] = [];
  const rx = await startRealtimeReceiver({ port: 0, secret: SECRET, onEvent: (ev) => void seen.push(ev) });
  try {
    assert.match(rx.path, /^\/recall\/realtime\/[0-9a-f]{48}$/);
    const addr = rx.server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;
    const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
    const raw = JSON.stringify(ev);
    const t = Math.floor(Date.now() / 1000);
    const signed = { "webhook-id": "m1", "webhook-timestamp": String(t), "webhook-signature": await signRecall(SECRET, "m1", t, raw) };

    // Guessing the old fixed path does not work.
    assert.equal((await fetch(`${base}/recall/realtime`, { method: "POST", headers: signed, body: raw })).status, 404);
    // Right path, no signature.
    assert.equal((await fetch(`${base}${rx.path}`, { method: "POST", body: raw })).status, 401);
    // Right path, signature for a different body.
    assert.equal((await fetch(`${base}${rx.path}`, { method: "POST", headers: signed, body: raw + " " })).status, 401);
    // Oversize.
    assert.equal((await fetch(`${base}${rx.path}`, { method: "POST", headers: signed, body: "x".repeat(MAX_BODY_BYTES + 1) })).status, 413);
    assert.equal(seen.length, 0);

    assert.equal((await fetch(`${base}${rx.path}`, { method: "POST", headers: signed, body: raw })).status, 200);
    await new Promise((r) => setImmediate(r));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.data.bot!.id, "bot_8f2c");
  } finally {
    await rx.close();
  }
});
