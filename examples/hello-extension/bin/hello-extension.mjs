#!/usr/bin/env node
// A minimal Parley desktop extension with no dependencies.
//
// Parley starts this program and speaks JSON-RPC 2.0 with it over stdio, one
// JSON message per line. stdout carries protocol messages ONLY; everything
// meant for a human goes to stderr, which Parley writes to the extension's log.
//
// See docs/design/extension-protocol.md for the protocol.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const EXTENSION_ID = process.env.PARLEY_EXTENSION_ID ?? "hello-extension";
const AUDIO_WAV = process.env.HELLO_AUDIO_WAV;
const PUSH_EVERY_MS = 2000;
const SPEAKERS = ["Alex Chen", "Mei Lin"];
const LINES = [
  "Hello from the sample extension.",
  "This line arrives over live.push.",
  "Each segment carries a speaker name.",
  "Timestamps count from the start of the meeting.",
];

// ------------------------------------------------------------------ logging

function log(...parts) {
  process.stderr.write(`[hello] ${parts.join(" ")}\n`);
}

// ------------------------------------------------------------------ wire

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

let nextId = 1;
const pending = new Map();

/** Call a Parley method and resolve with its result (reject on an error reply). */
function call(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
  });
}

function reply(id, result) {
  send({ id, result });
}

function replyError(id, code, message) {
  send({ id, error: { code, message } });
}

// ------------------------------------------------------------------ state

/** The meeting that is recording, while this extension is feeding it. */
let meeting = null;

function setStatus(en, zh, state = "ok") {
  call("ui.status", { text: { "zh-TW": zh, en }, state }).catch((e) =>
    log("ui.status failed:", e.message),
  );
}

// ------------------------------------------------------------------ meeting

async function onMeetingStarted(data) {
  stopFeeding();
  const startedAtMs = Date.parse(data.startedAt);
  meeting = {
    id: data.meetingId,
    startedAtMs: Number.isNaN(startedAtMs) ? Date.now() : startedAtMs,
    streamId: null,
    timer: null,
    socket: null,
    count: 0,
  };
  const current = meeting;
  log(`meeting.started ${data.meetingId} (app: ${data.app ?? "unknown"})`);

  const kind = AUDIO_WAV ? "audio" : "transcript";
  let attached;
  try {
    attached = await call("live.attach", { meetingId: data.meetingId, kind, label: "Hello" });
  } catch (e) {
    log("live.attach failed:", e.message);
    setStatus("Could not attach to the meeting", "無法接上這場會議", "error");
    return;
  }
  if (meeting !== current) return; // the meeting ended while we waited
  current.streamId = attached.streamId;
  log(`attached ${kind} stream ${attached.streamId} as ${attached.source}`);
  setStatus("Feeding the meeting", "正在送進會議", "busy");

  if (kind === "audio") {
    streamWav(current, attached);
  } else {
    current.timer = setInterval(() => pushNext(current), PUSH_EVERY_MS);
  }
}

/** Milliseconds since the meeting started: the timeline live.push uses. */
function meetingClock(m) {
  return Math.max(0, Date.now() - m.startedAtMs);
}

/**
 * Push one final segment every tick. Every third tick first sends a tentative
 * (isFinal: false) segment with an id, then finalizes it under the same id a
 * second later, which replaces the tentative line in place.
 */
function pushNext(m) {
  const n = m.count++;
  const speaker = SPEAKERS[n % SPEAKERS.length];
  const text = LINES[n % LINES.length];
  const endMs = meetingClock(m);
  const startMs = Math.max(0, endMs - 1500);

  if (n % 3 === 2) {
    const id = `u${n}`;
    pushSegments(m, [{ id, startMs, endMs, speaker, text: text.slice(0, 12) + "…", isFinal: false }]);
    setTimeout(() => {
      if (meeting === m) {
        pushSegments(m, [{ id, startMs, endMs: meetingClock(m), speaker, text, isFinal: true }]);
      }
    }, 1000);
    return;
  }
  pushSegments(m, [{ startMs, endMs, speaker, text, isFinal: true }]);
}

function pushSegments(m, segments) {
  call("live.push", { streamId: m.streamId, segments }).catch((e) =>
    log("live.push failed:", e.message),
  );
}

function stopFeeding() {
  if (!meeting) return;
  clearInterval(meeting.timer);
  if (meeting.socket) {
    try {
      meeting.socket.close();
    } catch {
      // already closed
    }
  }
  meeting = null;
}

function onMeetingStopped(data) {
  log(`meeting.stopped ${data.meetingId} (cancelled: ${data.cancelled})`);
  // Parley has already closed every live stream of this meeting.
  stopFeeding();
  setStatus("Idle", "待命中");
}

// ------------------------------------------------------------------ audio

/** The PCM payload of a 16 kHz mono 16-bit PCM WAV file. */
function readWavPcm(path) {
  const buf = readFileSync(path);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let offset = 12;
  let format = null;
  while (offset + 8 <= buf.length) {
    const chunk = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunk === "fmt ") {
      format = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (chunk === "data") {
      if (!format) throw new Error("WAV data before its fmt chunk");
      const ok =
        format.audioFormat === 1 &&
        format.channels === 1 &&
        format.sampleRate === 16000 &&
        format.bits === 16;
      if (!ok) throw new Error("the WAV must be 16 kHz mono 16-bit PCM");
      return buf.subarray(body, Math.min(buf.length, body + size));
    }
    offset = body + size + (size % 2);
  }
  throw new Error("the WAV has no data chunk");
}

/**
 * Stream the WAV's PCM over the stream's WebSocket in real time (100 ms per
 * frame). Closing the socket ends the stream.
 */
function streamWav(m, attached) {
  if (typeof WebSocket !== "function") {
    log("audio needs a global WebSocket (Node.js 22 or later)");
    return;
  }
  let pcm;
  try {
    pcm = readWavPcm(AUDIO_WAV);
  } catch (e) {
    log(`cannot read ${AUDIO_WAV}: ${e.message}`);
    return;
  }
  const bytesPerFrame = (attached.sampleRate * attached.channels * 2) / 10; // 100 ms
  const socket = new WebSocket(`${attached.url}?token=${encodeURIComponent(attached.token)}`);
  socket.binaryType = "arraybuffer";
  m.socket = socket;
  let at = 0;
  socket.addEventListener("open", () => {
    log(`audio socket open; streaming ${pcm.length} bytes`);
    m.timer = setInterval(() => {
      if (at >= pcm.length || socket.readyState !== WebSocket.OPEN) {
        clearInterval(m.timer);
        socket.close();
        return;
      }
      socket.send(pcm.subarray(at, at + bytesPerFrame));
      at += bytesPerFrame;
    }, 100);
  });
  socket.addEventListener("close", () => {
    clearInterval(m.timer);
    log("audio socket closed; the stream has ended");
  });
  socket.addEventListener("error", () => log("audio socket error"));
}

// ------------------------------------------------------------------ actions

async function onAction(data) {
  log(`action.invoked ${data.actionId} on ${data.on} (recording ${data.recordingId ?? "-"})`);
  if (data.actionId !== "import-sample") return;
  setStatus("Importing the sample transcript", "正在匯入範例逐字稿", "busy");
  try {
    const result = await call("recordings.import", sampleRecording());
    log(`imported ${result.id}${result.duplicate ? " (already imported before)" : ""}`);
    setStatus(
      result.duplicate ? "The sample was already imported" : "Imported the sample transcript",
      result.duplicate ? "範例逐字稿之前已匯入" : "已匯入範例逐字稿",
    );
  } catch (e) {
    log("recordings.import failed:", e.message);
    setStatus("Import failed", "匯入失敗", "error");
  }
}

/** A small, valid recordings.import body. Re-importing it is deduplicated by externalId. */
function sampleRecording() {
  return {
    externalId: "hello-sample-1",
    title: "Hello extension sample",
    startedAt: "2026-12-09T06:00:00Z",
    durationMs: 12000,
    participants: [{ name: "Alex Chen" }, { name: "Mei Lin" }],
    segments: [
      { startMs: 0, endMs: 3800, speaker: "Alex Chen", text: "Thanks for joining. Shall we start?" },
      { startMs: 4000, endMs: 7600, speaker: "Mei Lin", text: "Yes. First, last week's numbers." },
      { startMs: 7800, endMs: 12000, speaker: "Alex Chen", text: "Great, I will share my screen." },
    ],
  };
}

// ------------------------------------------------------------------ dispatch

function onEvent({ type, data }) {
  switch (type) {
    case "meeting.started":
      onMeetingStarted(data);
      break;
    case "meeting.stopped":
      onMeetingStopped(data);
      break;
    case "recording.saved":
      log(`recording.saved ${data.recordingId} "${data.title}" (${data.source}, ${data.durationMs} ms)`);
      break;
    case "action.invoked":
      onAction(data);
      break;
    default:
      log(`ignoring event ${type}`);
  }
}

function onRequest(msg) {
  switch (msg.method) {
    case "initialize": {
      const { parley, extension } = msg.params ?? {};
      log(
        `initialize: Parley ${parley?.version} on ${parley?.platform}, ` +
          `scopes ${extension?.grantedScopes?.join(",")}`,
      );
      reply(msg.id, { name: EXTENSION_ID, version: "0.1.0" });
      setStatus("Idle", "待命中");
      break;
    }
    default:
      replyError(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

function onNotification(msg) {
  switch (msg.method) {
    case "event":
      onEvent(msg.params);
      break;
    case "shutdown":
      log("shutdown");
      quit();
      break;
    default:
      log(`ignoring notification ${msg.method}`);
  }
}

function onResponse(msg) {
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.error) {
    const err = new Error(`${waiter.method}: ${msg.error.message} (${msg.error.code})`);
    err.code = msg.error.code;
    waiter.reject(err);
  } else {
    waiter.resolve(msg.result);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log("unparseable line from Parley");
    return;
  }
  if (typeof msg.method === "string") {
    if (msg.id !== undefined && msg.id !== null) onRequest(msg);
    else onNotification(msg);
  } else {
    onResponse(msg);
  }
});
// Parley closed our stdin: it is gone, so are we.
lines.on("close", () => stopFeeding());

/**
 * Stop timers and stop reading, then let Node exit on its own once stdout has
 * drained (process.exit() could cut off a line still being written).
 */
function quit() {
  stopFeeding();
  lines.close();
  process.stdin.destroy();
}

log(`started (pid ${process.pid}, data dir ${process.env.PARLEY_EXTENSION_DATA_DIR ?? "-"})`);
