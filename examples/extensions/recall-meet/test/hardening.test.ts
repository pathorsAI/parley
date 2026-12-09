// Tests for the defensive behaviour a forked extension should keep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { RecallRealtimeEvent } from "../src/core/convert.ts";
import { realtimeEventToSegment } from "../src/core/convert.ts";
import { assertSafeMediaUrl, readTextCapped, RecallClient, type RecallBot } from "../src/core/recall.ts";
import { signRecall } from "../src/core/signature.ts";
import { startRealtimeReceiver } from "../src/desktop/realtime.ts";
import { RpcPeer } from "../src/desktop/rpc.ts";
import { fixture } from "./fakes.ts";

const SECRET = `whsec_${Buffer.from("recall-signing-key-0123456789").toString("base64")}`;

test("receiver refuses malformed or too-short secrets at startup instead of crashing later", async () => {
  for (const bad of ["", "whsec_", "whsec_!!!not-base64!!!", `whsec_${Buffer.from("short").toString("base64")}`, "plain-secret"]) {
    await assert.rejects(startRealtimeReceiver({ port: 0, secret: bad, onEvent: () => {} }), /secret/, bad);
  }
});

test("receiver reports a busy port instead of throwing an uncaught error", async () => {
  const a = await startRealtimeReceiver({ port: 0, secret: SECRET, onEvent: () => {} });
  try {
    const addr = a.server.address();
    assert.ok(addr && typeof addr === "object");
    await assert.rejects(startRealtimeReceiver({ port: addr.port, secret: SECRET, onEvent: () => {} }), /could not listen/);
  } finally {
    await a.close();
  }
});

test("receiver forwards each signed message once; replays are acknowledged but dropped", async () => {
  const seen: unknown[] = [];
  const rx = await startRealtimeReceiver({ port: 0, secret: SECRET, onEvent: (ev) => void seen.push(ev) });
  try {
    const addr = rx.server.address();
    assert.ok(addr && typeof addr === "object");
    const raw = JSON.stringify(fixture<RecallRealtimeEvent>("realtime-transcript-data.json"));
    const t = String(Math.floor(Date.now() / 1000));
    const headers = { "webhook-id": "msg_once", "webhook-timestamp": t, "webhook-signature": await signRecall(SECRET, "msg_once", t, raw) };
    const post = () => fetch(`http://127.0.0.1:${addr.port}${rx.path}`, { method: "POST", headers, body: raw });
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    await new Promise((r) => setImmediate(r));
    assert.equal(seen.length, 1);
    // A timestamp written differently from what was signed does not verify.
    const odd = { ...headers, "webhook-id": "msg_2", "webhook-timestamp": `${t}.0` };
    assert.equal((await fetch(`http://127.0.0.1:${addr.port}${rx.path}`, { method: "POST", headers: odd, body: raw })).status, 401);
  } finally {
    await rx.close();
  }
});

test("media URLs from API responses must be https and public", () => {
  for (const ok of ["https://media.recall.test/t/1.json", "https://us-west-2-recall.s3.amazonaws.com/x?sig=1"]) {
    assert.doesNotThrow(() => assertSafeMediaUrl(ok), ok);
  }
  for (const bad of [
    "http://media.recall.test/t.json",
    "https://127.0.0.1/x",
    "https://localhost:8787/x",
    "https://10.1.2.3/x",
    "https://192.168.0.10/x",
    "https://172.20.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/x",
    "https://[fd00::1]/x",
    "https://user:pw@media.recall.test/x",
    "file:///etc/passwd",
    "not a url",
  ]) {
    assert.throws(() => assertSafeMediaUrl(bad), Error, bad);
  }
});

test("transcript download refuses unsafe URLs and never sends the API key there", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Response.json([]);
  }) as unknown as typeof fetch;
  const recall = new RecallClient({ apiKey: "secret-key", fetch: f });
  const bot = (u: string): RecallBot => ({
    id: "b",
    meeting_url: {},
    status_changes: [],
    recordings: [{ id: "r", media_shortcuts: { transcript: { data: { download_url: u } } } }],
  });
  await assert.rejects(recall.fetchTranscript(bot("https://169.254.169.254/latest")), /private/);
  assert.equal(calls.length, 0);
  await recall.fetchTranscript(bot("https://media.recall.test/t.json"));
  assert.equal(calls[0]!.init?.redirect, "error");
  assert.equal(new Headers(calls[0]!.init?.headers).get("authorization"), null);
});

test("oversized responses are cut off while streaming", async () => {
  const big = new Response(new ReadableStream({
    start(c) {
      for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(1024));
      c.close();
    },
  }));
  await assert.rejects(readTextCapped(big, 4096), /too large/);
  await assert.rejects(readTextCapped(new Response("x".repeat(100), { headers: { "content-length": "100" } }), 10), /too large/);
  assert.equal(await readTextCapped(new Response("ok"), 10), "ok");
});

test("realtime events with non-numeric timestamps are dropped", () => {
  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  (ev.data.data.words[0]!.start_timestamp as { relative: unknown }).relative = "soon";
  assert.equal(realtimeEventToSegment(ev), null);
});

test("an unanswered JSON-RPC request times out instead of hanging", async () => {
  const peer = new RpcPeer(new PassThrough(), new PassThrough());
  await assert.rejects(peer.request("live.attach", {}, { timeoutMs: 20 }), /timed out/);
});

test("an endless line on stdin is dropped instead of growing memory", () => {
  const out = new PassThrough();
  const peer = new RpcPeer(new PassThrough(), out);
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    peer.receive("x".repeat(8 * 1024 * 1024 + 1));
  } finally {
    process.stderr.write = orig;
  }
  peer.receive('{"jsonrpc":"2.0","id":1,"method":"nope"}\n');
  return new Promise<void>((resolve) => {
    out.once("data", (c: Buffer) => {
      assert.match(c.toString(), /Method not found/);
      resolve();
    });
  });
});
