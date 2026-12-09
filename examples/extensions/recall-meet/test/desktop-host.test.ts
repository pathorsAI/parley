import { test } from "node:test";
import assert from "node:assert/strict";
import { RecallClient } from "../src/core/recall.ts";
import type { RecallRealtimeEvent } from "../src/core/convert.ts";
import { DesktopHost } from "../src/desktop/host.ts";
import { RpcPeer } from "../src/desktop/rpc.ts";
import { FakeParleyDesktop, FakeWorld, fixture, flush } from "./fakes.ts";

const MEET = "https://meet.google.com/abc-defg-hij";

function setup(opts: { live?: boolean; autoJoin?: boolean } = {}) {
  const world = new FakeWorld();
  const parley = new FakeParleyDesktop();
  const rpc = new RpcPeer(parley.toExt, parley.fromExt);
  // Each "sleep" lets the test decide when the bot finishes.
  const ticks: (() => void)[] = [];
  const host = new DesktopHost({
    rpc,
    recall: new RecallClient({ apiKey: "test", fetch: world.fetch }),
    realtimeWebhookUrl: opts.live ? "https://tunnel.example/recall/realtime" : undefined,
    autoJoin: opts.autoJoin ?? false,
    pollIntervalMs: 1,
    sleep: () => new Promise<void>((r) => ticks.push(r)),
    log: () => {},
  });
  const tick = async () => {
    await flush();
    ticks.splice(0).forEach((r) => r());
    await flush();
    await flush();
  };
  return { world, parley, host, tick };
}

async function until(cond: () => boolean, tick: () => Promise<void>, n = 50) {
  for (let i = 0; i < n && !cond(); i++) await tick();
  assert.ok(cond(), "condition not reached");
}

test("initialize handshake reports the extension id and whether live is available", async () => {
  const { parley } = setup({ live: true });
  const res = await parley.request("initialize", { protocolVersion: "1" });
  assert.deepEqual(res.result, { extensionId: "recall-meet", live: true });
});

test("send-bot action on a draft: creates a bot, sets status, imports after the meeting via recordings.import", async () => {
  const { world, parley, tick } = setup();
  parley.event("action.invoked", {
    actionId: "send-bot",
    on: "draft",
    draft: { draftId: "d_1", title: "Weekly sync", meetingUrl: `${MEET}?authuser=0` },
  });
  await until(() => world.bots.size === 1, tick);

  const create = JSON.parse(world.recallCalls("/api/v1/bot/", "POST")[0]!.body);
  assert.equal(create.meeting_url, MEET);
  assert.equal(create.metadata.draftId, "d_1");
  assert.equal(create.metadata.host, "desktop");
  assert.equal(create.recording_config.realtime_endpoints, undefined, "no live without a meeting + public URL");
  assert.ok(parley.methods("ui.status").some((m) => m.params.draftId === "d_1"));

  // Bot still in call: no import yet.
  await tick();
  assert.equal(parley.methods("recordings.import").length, 0);

  world.finish("bot_1");
  await until(() => parley.methods("recordings.import").length === 1, tick);
  const body = parley.methods("recordings.import")[0].params;
  assert.equal(body.externalId, "bot_1");
  assert.equal(body.title, "Weekly sync");
  assert.equal(body.draftId, "d_1");
  assert.equal(body.platform, "google_meet");
  assert.equal(body.meetingUrl, MEET);
  assert.equal(body.segments[0].speaker, "Sam Lee");
  await until(() => parley.methods("ui.status").some((m) => m.params.state === "done"), tick);
});

test("meeting.started with a Meet URL (auto-join): streams live via live.attach + live.push, no import afterwards", async () => {
  const { world, parley, host, tick } = setup({ live: true, autoJoin: true });
  parley.event("meeting.started", { meetingId: "m_1", startedAt: "2026-12-09T06:00:00Z", app: "Google Chrome", meetingUrl: MEET });
  await until(() => host.sessionFor("bot_1") !== undefined, tick);
  const create = JSON.parse(world.recallCalls("/api/v1/bot/", "POST")[0]!.body);
  assert.equal(create.recording_config.realtime_endpoints[0].url, "https://tunnel.example/recall/realtime");

  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  ev.data.bot!.id = "bot_1";
  // Recall recording started 5 s after Parley's meeting (absolute 06:01:06.2 − relative 61.2 s = 06:00:05).
  await Promise.all([host.handleRealtime(ev), host.handleRealtime(ev)]);
  await flush();

  const attaches = parley.methods("live.attach");
  assert.equal(attaches.length, 1, "attach once even with concurrent events");
  assert.deepEqual(attaches[0].params, { meetingId: "m_1", kind: "transcript", label: "Meet" });
  const pushes = parley.methods("live.push");
  assert.equal(pushes.length, 2);
  assert.equal(pushes[0].id, undefined, "live.push is a notification");
  assert.deepEqual(pushes[0].params, {
    streamId: "s_1",
    segments: [{ startMs: 66200, endMs: 69900, speaker: "Alex Chen", text: "Can you hear me?", isFinal: true }],
  });

  parley.event("meeting.stopped", { meetingId: "m_1" });
  world.finish("bot_1");
  await until(() => parley.methods("ui.status").some((m) => m.params.state === "done"), tick);
  assert.equal(parley.methods("recordings.import").length, 0, "live session already delivered the transcript");
});

test("meeting.started without a Meet URL, or with auto-join off, sends no bot", async () => {
  const { world, parley, tick } = setup({ live: true, autoJoin: true });
  parley.event("meeting.started", { meetingId: "m_2", startedAt: "2026-12-09T06:00:00Z", app: "zoom.us" });
  await tick();
  assert.equal(world.bots.size, 0);

  const off = setup({ live: true, autoJoin: false });
  off.parley.event("meeting.started", { meetingId: "m_3", startedAt: "2026-12-09T06:00:00Z", meetingUrl: MEET });
  await off.tick();
  assert.equal(off.world.bots.size, 0);
});

test("realtime events for unknown bots are ignored", async () => {
  const { parley, host } = setup({ live: true });
  await host.handleRealtime(fixture<RecallRealtimeEvent>("realtime-transcript-data.json"));
  assert.equal(parley.methods("live.attach").length, 0);
});
