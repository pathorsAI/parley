import { test } from "node:test";
import assert from "node:assert/strict";
import { buildImportBody, realtimeEventToSegment, transcriptToSegments, type RecallRealtimeEvent } from "../src/core/convert.ts";
import { normalizeMeetUrl } from "../src/core/meet.ts";
import { buildCreateBotBody, joinAtFor, type RecallBot, type RecallTranscriptBlock } from "../src/core/recall.ts";
import { fixture } from "./fakes.ts";

const blocks = fixture<RecallTranscriptBlock[]>("recall-transcript.json");

test("transcript blocks become time-sorted Parley segments with participant names", () => {
  const segs = transcriptToSegments(blocks);
  assert.deepEqual(
    segs.map((s) => [s.startMs, s.endMs, s.speaker, s.text]),
    [
      [500, 2200, "Sam Lee", "Morning everyone, let's start."],
      [3000, 3600, "Alex Chen", "Sounds good"],
      [4000, 4200, "Participant 102", "Hi"],
      [10000, 11000, "Sam Lee", "我們先看數字。"],
      // > 1.5 s gap splits the block; a null end_timestamp falls back to the start.
      [15000, 15400, "Sam Lee", "然後討論"],
    ],
  );
  assert.ok(segs.every((s) => s.isFinal === true));
});

test("realtime transcript.data maps to a final live.push segment, shifted by the offset", () => {
  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  assert.deepEqual(realtimeEventToSegment(ev), {
    startMs: 61200,
    endMs: 64900,
    speaker: "Alex Chen",
    text: "Can you hear me?",
    isFinal: true,
  });
  assert.equal(realtimeEventToSegment(ev, 5000)?.startMs, 66200);
});

test("realtime partial data is not final; other events are ignored", () => {
  const ev = fixture<RecallRealtimeEvent>("realtime-transcript-data.json");
  assert.equal(realtimeEventToSegment({ ...ev, event: "transcript.partial_data" })?.isFinal, false);
  assert.equal(realtimeEventToSegment({ ...ev, event: "participant_events.join" }), null);
  assert.equal(realtimeEventToSegment({ ...ev, data: { ...ev.data, data: { ...ev.data.data, words: [] } } }), null);
});

test("import body uses the bot id as externalId and matches the documented shape", () => {
  const bot: RecallBot = {
    id: "bot_8f2c",
    meeting_url: {},
    metadata: { title: "Weekly sync", draftId: "d_1" },
    status_changes: [{ code: "done", created_at: "2026-12-09T06:46:00Z" }],
    recordings: [{ id: "rec_1", started_at: "2026-12-09T06:00:00Z", completed_at: "2026-12-09T06:45:12Z" }],
  };
  const body = buildImportBody(bot, blocks, { meetingUrl: "https://meet.google.com/abc-defg-hij", withAudio: true });
  assert.equal(body.externalId, "bot_8f2c");
  assert.equal(body.title, "Weekly sync");
  assert.equal(body.draftId, "d_1");
  assert.equal(body.startedAt, "2026-12-09T06:00:00Z");
  assert.equal(body.durationMs, 2712000);
  assert.equal(body.platform, "google_meet");
  assert.deepEqual(body.audio, { upload: true });
  assert.deepEqual(body.participants, [
    { name: "Sam Lee", email: "sam@example.com" },
    { name: "Alex Chen" },
    { name: "Participant 102" },
  ]);
  // Import segments carry no isFinal (the documented import shape has none).
  assert.ok(body.segments.every((s) => !("isFinal" in s)));
  assert.deepEqual(Object.keys(body.segments[0]!).sort(), ["endMs", "speaker", "startMs", "text"]);
});

test("Meet URL normalization", () => {
  assert.equal(normalizeMeetUrl("https://meet.google.com/abc-defg-hij?authuser=0"), "https://meet.google.com/abc-defg-hij");
  assert.equal(normalizeMeetUrl("meet.google.com/ABC-DEFG-HIJ/"), "https://meet.google.com/abc-defg-hij");
  assert.equal(normalizeMeetUrl("https://zoom.us/j/123"), null);
  assert.equal(normalizeMeetUrl("https://meet.google.com/landing"), null);
  assert.equal(normalizeMeetUrl(undefined), null);
});

test("create-bot body: realtime endpoint, partials, audio, low-latency only for English", () => {
  const b = buildCreateBotBody({
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    realtimeWebhookUrl: "https://t.example/recall/realtime",
    includePartials: true,
    audio: true,
    language: "en",
  }) as any;
  assert.deepEqual(b.recording_config.realtime_endpoints[0].events, ["transcript.data", "transcript.partial_data"]);
  assert.equal(b.recording_config.transcript.provider.recallai_streaming.mode, "prioritize_low_latency");
  assert.deepEqual(b.recording_config.audio_mixed_mp3, {});
  const zh = buildCreateBotBody({ meetingUrl: "x", language: "zh-TW" }) as any;
  assert.equal(zh.recording_config.transcript.provider.recallai_streaming.mode, "prioritize_accuracy");
  assert.equal(zh.recording_config.realtime_endpoints, undefined);
});

test("join_at only when the meeting is at least 10 minutes away", () => {
  const now = new Date("2026-12-09T06:00:00Z");
  assert.equal(joinAtFor("2026-12-09T06:30:00Z", now), "2026-12-09T06:30:00.000Z");
  assert.equal(joinAtFor("2026-12-09T06:05:00Z", now), null);
  assert.equal(joinAtFor(undefined, now), null);
});
