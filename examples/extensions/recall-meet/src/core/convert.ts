// Recall.ai transcript -> Parley segments and import body.

import type { ImportBody, Participant, Segment } from "./parley.ts";
import type { RecallBot, RecallParticipant, RecallTranscriptBlock, RecallWord } from "./recall.ts";
import { MEET_PLATFORM } from "./meet.ts";

/** Split a participant block into a new segment when the gap between words exceeds this. */
const MAX_GAP_MS = 1500;

export function speakerName(p: RecallParticipant | null | undefined): string {
  const name = p?.name?.trim();
  return name ? name : p ? `Participant ${p.id}` : "Unknown";
}

function wordEndMs(w: RecallWord): number {
  const end = w.end_timestamp?.relative ?? w.start_timestamp.relative;
  return Math.round(end * 1000);
}

/** CJK text has no spaces between words; Latin text does. */
function joinWords(words: string[]): string {
  let out = "";
  for (const w of words) {
    const t = w.trim();
    if (!t) continue;
    const cjk = /[　-鿿＀-￯]$/.test(out) && /^[　-鿿＀-￯]/.test(t);
    out += out && !cjk && !/^[,.!?;:，。！？；：]/.test(t) ? ` ${t}` : t;
  }
  return out;
}

/** Downloaded transcript (array of participant blocks) -> final segments sorted by time. */
export function transcriptToSegments(blocks: RecallTranscriptBlock[]): Segment[] {
  const segments: Segment[] = [];
  for (const block of blocks) {
    const speaker = speakerName(block.participant);
    let current: RecallWord[] = [];
    const flush = () => {
      const first = current[0];
      const last = current[current.length - 1];
      if (!first || !last) return;
      const text = joinWords(current.map((w) => w.text));
      if (text) {
        segments.push({
          startMs: Math.round(first.start_timestamp.relative * 1000),
          endMs: wordEndMs(last),
          speaker,
          text,
          isFinal: true,
        });
      }
      current = [];
    };
    for (const w of block.words) {
      const prev = current[current.length - 1];
      if (prev && Math.round(w.start_timestamp.relative * 1000) - wordEndMs(prev) > MAX_GAP_MS) flush();
      current.push(w);
    }
    flush();
  }
  return segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/** Recall real-time event (`transcript.data` / `transcript.partial_data`) envelope. */
export interface RecallRealtimeEvent {
  event: string;
  data: {
    data: { words: RecallWord[]; participant: RecallParticipant; language_code?: string };
    bot?: { id: string; metadata?: Record<string, string> };
    recording?: { id: string; metadata?: Record<string, string> };
    transcript?: { id: string };
  };
}

/**
 * One real-time event -> one segment for `live.push`.
 * `offsetMs` shifts Recall's recording-relative time onto Parley's meeting clock
 * (Parley meeting start -> Recall recording start). Parley does not define the
 * time base of live segments yet; we assume the meeting start.
 */
export function realtimeEventToSegment(ev: RecallRealtimeEvent, offsetMs = 0): Segment | null {
  if (ev.event !== "transcript.data" && ev.event !== "transcript.partial_data") return null;
  const words = ev.data?.data?.words ?? [];
  const first = words[0];
  const last = words[words.length - 1];
  if (!first || !last) return null;
  const text = joinWords(words.map((w) => (typeof w.text === "string" ? w.text : "")));
  if (!text) return null;
  if (!Number.isFinite(first.start_timestamp?.relative) || !Number.isFinite(wordEndMs(last))) return null;
  return {
    startMs: Math.max(0, Math.round(first.start_timestamp.relative * 1000) + offsetMs),
    endMs: Math.max(0, wordEndMs(last) + offsetMs),
    speaker: speakerName(ev.data.data.participant),
    text,
    isFinal: ev.event === "transcript.data",
  };
}

export function participantsOf(blocks: RecallTranscriptBlock[]): Participant[] {
  const seen = new Map<string, Participant>();
  for (const b of blocks) {
    const name = speakerName(b.participant);
    if (!seen.has(name)) seen.set(name, b.participant.email ? { name, email: b.participant.email } : { name });
  }
  return [...seen.values()];
}

export interface ImportContext {
  title?: string;
  meetingUrl?: string;
  draftId?: string | null;
  folderId?: string | null;
  orgId?: string | null;
  withAudio?: boolean;
}

/** Build the shared import body. `externalId` = Recall bot id, so retries are idempotent. */
export function buildImportBody(bot: RecallBot, blocks: RecallTranscriptBlock[], ctx: ImportContext = {}): ImportBody {
  const segments = transcriptToSegments(blocks);
  const rec = bot.recordings[0];
  const startedAt =
    rec?.started_at ??
    bot.status_changes.find((s) => s.code === "in_call_recording")?.created_at ??
    bot.status_changes[0]?.created_at ??
    new Date(0).toISOString();
  const lastEnd = segments.reduce((m, s) => Math.max(m, s.endMs), 0);
  const durationMs =
    rec?.started_at && rec.completed_at
      ? Math.max(lastEnd, Date.parse(rec.completed_at) - Date.parse(rec.started_at))
      : lastEnd;
  return {
    externalId: bot.id,
    title: ctx.title ?? bot.metadata?.title ?? "Google Meet",
    startedAt,
    durationMs,
    platform: MEET_PLATFORM,
    ...(ctx.meetingUrl ? { meetingUrl: ctx.meetingUrl } : {}),
    draftId: ctx.draftId ?? bot.metadata?.draftId ?? null,
    folderId: ctx.folderId ?? null,
    orgId: ctx.orgId ?? null,
    participants: participantsOf(blocks),
    segments: segments.map(({ isFinal: _f, ...s }) => s),
    ...(ctx.withAudio ? { audio: { upload: true as const } } : {}),
  };
}
