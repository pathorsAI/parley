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
  const res = await parley.request("initialize", {
    protocolVersion: 1,
    parley: { version: "0.37.14", platform: "macos" },
    extension: { id: "recall-meet", dataDir: "/tmp/recall-meet", grantedScopes: [], events: [] },
  });
  assert.deepEqual(res.result, { extensionId: "recall-meet", live: true });
});

test("send-bot action on a draft: creates a bot, sets status, imports after the meeting via recordings.import", async () => {
  const { world, parley, tick } = setup();
  parley.event("action.invoked", {
    actionId: "send-bot",
    on: "draft",
    draft: { id: "d_1", title: "Weekly sync", startsAt: null, endsAt: null, meetingUrl: `${MEET}?authuser=0` },
  });
  await until(() => world.bots.size === 1, tick);

  const create = JSON.parse(world.recallCalls("/api/v1/bot/", "POST")[0]!.body);
  assert.equal(create.meeting_url, MEET);
  assert.equal(create.metadata.draftId, "d_1");
  assert.equal(create.recording_config.realtime_endpoints, undefined, "no live without a public URL");
  for (const m of parley.methods("ui.status")) {
    assert.deepEqual(Object.keys(m.params).sort(), ["state", "text"], "ui.status carries only text and state");
    assert.ok(["ok", "busy", "error"].includes(m.params.state));
  }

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
  await until(() => parley.methods("ui.status").some((m) => m.params.text.en === "Imported into Parley"), tick);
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
  assert.deepEqual(attaches[0].params, { meetingId: "m_1", kind: "transcript", label: "Google Meet bot" });
  const pushes = parley.methods("live.push");
  assert.equal(pushes.length, 2);
  assert.equal(pushes[0].id, undefined, "live.push is a notification");
  assert.deepEqual(pushes[0].params, {
    streamId: "s_1",
    segments: [{ startMs: 66200, endMs: 69900, speaker: "Alex Chen", text: "Can you hear me?", isFinal: true }],
  });

  parley.event("meeting.stopped", { meetingId: "m_1", startedAt: "2026-12-09T06:00:00Z", stoppedAt: "2026-12-09T06:45:00Z", cancelled: false });
  world.finish("bot_1");
  await until(() => parley.methods("ui.status").some((m) => m.params.text.en === "Bot finished"), tick);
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

test("send-bot from a draft while Parley records the meeting: streams into that meeting", async () => {
  const { world, parley, host, tick } = setup({ live: true });
  parley.event("meeting.started", { meetingId: "m_9", startedAt: "2026-12-09T06:00:05Z", app: "Google Chrome" });
  parley.event("action.invoked", { actionId: "send-bot", on: "draft", draft: { id: "d_9", title: "Sync", meetingUrl: MEET } });
  await until(() => host.sessionFor("bot_1") !== undefined, tick);
  const create = JSON.parse(world.recallCalls("/api/v1/bot/", "POST")[0]!.body);
  assert.ok(create.recording_config.realtime_endpoints, "real-time requested whenever a receiver exists");

  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  ev.data.bot!.id = "bot_1";
  await host.handleRealtime(ev);
  await flush();
  assert.deepEqual(parley.methods("live.attach")[0].params, { meetingId: "m_9", kind: "transcript", label: "Google Meet bot" });
  // Recall recording started at 06:00:05, the same moment as Parley's meeting: no offset.
  assert.equal(parley.methods("live.push")[0].params.segments[0].startMs, 61200);

  // After the meeting stops, its stream is closed: nothing more is pushed.
  parley.event("meeting.stopped", { meetingId: "m_9", startedAt: "2026-12-09T06:00:05Z", stoppedAt: "2026-12-09T06:30:00Z", cancelled: false });
  await tick();
  await host.handleRealtime(ev);
  await flush();
  assert.equal(parley.methods("live.push").length, 1);
});

test("send-bot with nothing recording in Parley: no live stream, imported afterwards", async () => {
  const { world, parley, host, tick } = setup({ live: true });
  parley.event("action.invoked", { actionId: "send-bot", on: "draft", draft: { id: "d_8", title: "Sync", meetingUrl: MEET } });
  await until(() => host.sessionFor("bot_1") !== undefined, tick);
  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  ev.data.bot!.id = "bot_1";
  await host.handleRealtime(ev);
  assert.equal(parley.methods("live.attach").length, 0);
  world.finish("bot_1");
  await until(() => parley.methods("recordings.import").length === 1, tick);
});

test("draft.upcoming ({ draft }) sends a bot only with auto-join on", async () => {
  const on = setup({ autoJoin: true });
  on.parley.event("draft.upcoming", { draft: { id: "d_7", title: "Planning", startsAt: null, endsAt: null, meetingUrl: MEET } });
  await until(() => on.world.bots.size === 1, on.tick);
  assert.equal(JSON.parse(on.world.recallCalls("/api/v1/bot/", "POST")[0]!.body).metadata.draftId, "d_7");

  const off = setup({ autoJoin: false });
  off.parley.event("draft.upcoming", { draft: { id: "d_7", meetingUrl: MEET } });
  await off.tick();
  assert.equal(off.world.bots.size, 0);
});

test("shutdown is a notification: the host stops and asks the process to exit", async () => {
  const { parley, host, tick } = setup();
  let exited = false;
  host.onShutdown = () => {
    exited = true;
  };
  parley.notify("shutdown", {});
  await tick();
  assert.ok(exited);
  assert.equal(parley.received.filter((m) => m.method === undefined).length, 0, "no reply to a notification");
});
