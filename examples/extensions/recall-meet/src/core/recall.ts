// Minimal Recall.ai client (https://docs.recall.ai), runtime-agnostic: it only
// needs `fetch`, so it runs in Node and in edge runtimes alike.

export type RecallRegion = "us-east-1" | "us-west-2" | "eu-central-1" | "ap-northeast-1";

export interface RecallTimestamp {
  relative: number; // seconds since recording start
  absolute?: string | null; // ISO 8601; null for async transcripts
}

export interface RecallWord {
  text: string;
  start_timestamp: RecallTimestamp;
  end_timestamp: RecallTimestamp | null;
}

export interface RecallParticipant {
  id: number;
  name: string | null;
  is_host?: boolean | null;
  platform?: string | null;
  extra_data?: Record<string, unknown> | null;
  email?: string | null;
}

/** One block of the downloaded transcript JSON: one participant, consecutive words. */
export interface RecallTranscriptBlock {
  participant: RecallParticipant;
  language_code?: string;
  words: RecallWord[];
}

export interface RecallStatusChange {
  code: string;
  message?: string | null;
  sub_code?: string | null;
  created_at: string;
}

export interface RecallMediaShortcut {
  id?: string;
  status?: { code: string };
  data?: { download_url?: string | null } | null;
}

export interface RecallRecording {
  id: string;
  started_at?: string | null;
  completed_at?: string | null;
  status?: { code: string };
  media_shortcuts?: {
    transcript?: RecallMediaShortcut | null;
    audio_mixed?: RecallMediaShortcut | null;
    video_mixed?: RecallMediaShortcut | null;
    participant_events?: RecallMediaShortcut | null;
    meeting_metadata?: RecallMediaShortcut | null;
  } | null;
}

export interface RecallBot {
  id: string;
  meeting_url: unknown; // object or string depending on API version; cleared days after the call
  bot_name?: string;
  join_at?: string | null;
  metadata?: Record<string, string>;
  status_changes: RecallStatusChange[];
  recordings: RecallRecording[];
}

export interface CreateBotOptions {
  meetingUrl: string;
  botName?: string;
  /** ISO time. Recall only guarantees a join when scheduled >= 10 min ahead. */
  joinAt?: string | null;
  /** String map echoed back in every webhook; used to route results. */
  metadata?: Record<string, string>;
  /** Public URL Recall POSTs real-time transcript events to (webhook-type realtime endpoint). */
  realtimeWebhookUrl?: string;
  includePartials?: boolean;
  /**
   * BCP-47 language. Recall's low-latency streaming mode is English-only; other
   * languages run in accuracy mode, where real-time events can lag minutes.
   */
  language?: string;
  /** Ask Recall for a mixed MP3 so we can upload audio to Parley. */
  audio?: boolean;
}

export class RecallError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export type FetchLike = typeof fetch;

export interface RecallClientOptions {
  apiKey: string;
  region?: RecallRegion | string;
  /** Override the base URL (tests, proxies). */
  baseUrl?: string;
  fetch?: FetchLike;
}

export class RecallClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: RecallClientOptions) {
    if (!opts.apiKey) throw new Error("Recall API key is required");
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? `https://${opts.region ?? "us-west-2"}.recall.ai`).replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async createBot(opts: CreateBotOptions): Promise<RecallBot> {
    return this.request<RecallBot>("POST", "/api/v1/bot/", buildCreateBotBody(opts), {
      // 507 = no ad-hoc bot available right now; Recall says retry every 30 s.
      retryOn507: true,
    });
  }

  getBot(botId: string): Promise<RecallBot> {
    return this.request<RecallBot>("GET", `/api/v1/bot/${encodeURIComponent(botId)}/`);
  }

  /** Download the finished transcript for a bot's first recording, or null if not ready. */
  async fetchTranscript(bot: RecallBot): Promise<RecallTranscriptBlock[] | null> {
    const rec = bot.recordings[0];
    if (!rec) return null;
    let url = rec.media_shortcuts?.transcript?.data?.download_url ?? null;
    if (!url) {
      const list = await this.request<{ results: RecallMediaShortcut[] }>(
        "GET",
        `/api/v1/transcript/?recording_id=${encodeURIComponent(rec.id)}&status_code=done`,
      );
      url = list.results[0]?.data?.download_url ?? null;
    }
    if (!url) return null;
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new RecallError(res.status, await res.text(), `transcript download failed: ${res.status}`);
    return (await res.json()) as RecallTranscriptBlock[];
  }

  /** Signed URL of the mixed MP3 for a bot's first recording, or null. */
  async audioDownloadUrl(bot: RecallBot): Promise<string | null> {
    const rec = bot.recordings[0];
    if (!rec) return null;
    const short = rec.media_shortcuts?.audio_mixed?.data?.download_url;
    if (short) return short;
    const list = await this.request<{ results: (RecallMediaShortcut & { format?: string })[] }>(
      "GET",
      `/api/v1/audio_mixed/?recording_id=${encodeURIComponent(rec.id)}`,
    );
    const done = list.results.find((r) => r.status?.code === "done" && r.data?.download_url);
    return done?.data?.download_url ?? null;
  }

  async downloadAudio(url: string): Promise<Response> {
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new RecallError(res.status, "", `audio download failed: ${res.status}`);
    return res;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { retryOn507?: boolean } = {},
  ): Promise<T> {
    const attempts = opts.retryOn507 ? 10 : 1;
    for (let i = 0; ; i++) {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Token ${this.apiKey}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 507 && i + 1 < attempts) {
        await sleep(30_000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        throw new RecallError(res.status, text, `Recall ${method} ${path} failed: ${res.status}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    }
  }
}

export function buildCreateBotBody(opts: CreateBotOptions): Record<string, unknown> {
  const english = (opts.language ?? "").toLowerCase().startsWith("en");
  const streaming: Record<string, unknown> = english
    ? { mode: "prioritize_low_latency", language_code: "en" }
    : { mode: "prioritize_accuracy", ...(opts.language ? { language_code: opts.language } : {}) };

  const recording_config: Record<string, unknown> = {
    transcript: {
      provider: { recallai_streaming: streaming },
      // Per-participant streams give real names in Meet (costs more on Recall's side).
      diarization: { use_separate_streams_when_available: true },
    },
  };
  if (opts.realtimeWebhookUrl) {
    recording_config.realtime_endpoints = [
      {
        type: "webhook",
        url: opts.realtimeWebhookUrl,
        events: opts.includePartials ? ["transcript.data", "transcript.partial_data"] : ["transcript.data"],
      },
    ];
  }
  if (opts.audio) recording_config.audio_mixed_mp3 = {};

  return {
    meeting_url: opts.meetingUrl,
    bot_name: opts.botName ?? "Parley Notetaker",
    ...(opts.joinAt ? { join_at: opts.joinAt } : {}),
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
    recording_config,
  };
}

/** Latest status code of a bot ("joining_call", "in_call_recording", "call_ended", "done", "fatal", ...). */
export function latestStatus(bot: RecallBot): string | null {
  const last = bot.status_changes[bot.status_changes.length - 1];
  return last?.code ?? null;
}

/** Statuses after which no more media will arrive. */
export function isTerminal(code: string | null): boolean {
  return code === "done" || code === "fatal" || code === "analysis_done";
}

/** Recall only guarantees a join for bots scheduled at least 10 minutes ahead. */
export function joinAtFor(startsAt: string | undefined, now: Date): string | null {
  if (!startsAt) return null;
  const t = Date.parse(startsAt);
  if (Number.isNaN(t)) return null;
  return t - now.getTime() >= 10 * 60_000 ? new Date(t).toISOString() : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
