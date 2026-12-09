import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { RpcError, RpcErrors, RpcPeer } from "../src/desktop/rpc.ts";

function setup() {
  const input = new PassThrough();
  const output = new PassThrough();
  const out: any[] = [];
  let buf = "";
  output.on("data", (c: Buffer) => {
    buf += c.toString();
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const l of lines) out.push(JSON.parse(l));
  });
  const peer = new RpcPeer(input, output);
  const send = (s: string) => input.write(s.endsWith("\n") ? s : `${s}\n`);
  const tick = () => new Promise((r) => setImmediate(r));
  return { peer, out, send, tick };
}

test("answers requests with result, method-not-found and handler errors", async () => {
  const { peer, out, send, tick } = setup();
  peer.onRequest("initialize", () => ({ extensionId: "recall-meet" }));
  peer.onRequest("boom", () => {
    throw new RpcError(RpcErrors.InvalidParams, "bad params");
  });
  send('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  send('{"jsonrpc":"2.0","id":"x","method":"nope"}');
  send('{"jsonrpc":"2.0","id":3,"method":"boom"}');
  await tick();
  // Handlers are async, so replies may come in any order; match by id.
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  assert.deepEqual(out, [
    { jsonrpc: "2.0", id: 1, result: { extensionId: "recall-meet" } },
    { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "bad params" } },
    { jsonrpc: "2.0", id: "x", error: { code: -32601, message: "Method not found: nope" } },
  ]);
});

test("parse errors and invalid requests get JSON-RPC errors; notifications never get replies", async () => {
  const { peer, out, send, tick } = setup();
  const seen: [string, unknown][] = [];
  peer.onNotification((m, p) => void seen.push([m, p]));
  send("{not json");
  send('{"id":5,"method":"x"}');
  send('{"jsonrpc":"2.0","method":"event","params":{"type":"meeting.started","data":{"meetingId":"m1"}}}');
  await tick();
  assert.equal(out[0].error.code, RpcErrors.ParseError);
  assert.equal(out[0].id, null);
  assert.equal(out[1].error.code, RpcErrors.InvalidRequest);
  assert.equal(out[1].id, 5);
  assert.equal(out.length, 2);
  assert.deepEqual(seen, [["event", { type: "meeting.started", data: { meetingId: "m1" } }]]);
});

test("outgoing requests resolve or reject on the matching response; lines may arrive split", async () => {
  const { peer, out, send, tick } = setup();
  const p1 = peer.request("live.attach", { meetingId: "m1", kind: "transcript", label: "Meet" });
  const p2 = peer.request("recordings.import", {});
  peer.notify("live.push", { streamId: "s_1", segments: [] });
  await tick();
  assert.deepEqual(out[0], { jsonrpc: "2.0", id: 1, method: "live.attach", params: { meetingId: "m1", kind: "transcript", label: "Meet" } });
  assert.equal(out[2].id, undefined);
  send('{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"denied"}}');
  await assert.rejects(p2, /denied/);
  // A response split across two chunks.
  peer.receive('{"jsonrpc":"2.0","id":1,"res');
  peer.receive('ult":{"streamId":"s_1"}}\n');
  assert.deepEqual(await p1, { streamId: "s_1" });
});
