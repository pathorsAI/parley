// Desktop host logic: Parley events in, Recall bots out, transcript streamed back
// into the running Parley meeting with live.attach / live.push. Transport-agnostic
// (takes an RpcPeer) so tests can drive it with in-memory streams.

import type { ImportBody, ImportResult, MeetingStoppedData, ParleyEvent, Segment } from "../core/parley.ts";
import { EXTENSION_ID } from "../core/parley.ts";
import { botMetadata, decide, type BotPlan } from "../core/decide.ts";
import { realtimeEventToSegment, type RecallRealtimeEvent } from "../core/convert.ts";
import { importBot, type ImportSink } from "../core/importer.ts";
import { isTerminal, latestStatus, type RecallClient } from "../core/recall.ts";
import type { RpcPeer } from "./rpc.ts";

export interface DesktopHostOptions {
  rpc: RpcPeer;
  recall: RecallClient;
  /** Public URL (e.g. a tunnel) that forwards to the local realtime receiver. Without it there is no live stream. */
  realtimeWebhookUrl?: string;
  /** Auto-send a bot when Parley reports a Meet meeting started. Default false: only the button sends bots. */
  autoJoin?: boolean;
  language?: string;
  botName?: string;
  /** How often to check a bot that has no live stream, waiting to import. Recall discourages tight polling. */
  pollIntervalMs?: number;
  maxPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (msg: string) => void;
}

interface BotSession {
  botId: string;
  plan: BotPlan;
  streamId?: string;
  attaching?: Promise<string | undefined>;
  /** Shifts Recall's recording-relative time onto the Parley meeting's clock. */
  offsetMs: number;
  pushed: number;
  done: boolean;
}

export class DesktopHost {
  private readonly o: Required<Omit<DesktopHostOptions, "realtimeWebhookUrl" | "language">> &
    Pick<DesktopHostOptions, "realtimeWebhookUrl" | "language">;
  private readonly sessions = new Map<string, BotSession>();
  private readonly watchers = new Set<Promise<void>>();
  private stopped = false;

  constructor(opts: DesktopHostOptions) {
    this.o = {
      autoJoin: false,
      botName: "Parley Notetaker",
      pollIntervalMs: 60_000,
      maxPollMs: 4 * 60 * 60_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => new Date(),
      log: (m) => process.stderr.write(`[recall-meet] ${m}\n`),
      ...opts,
    };
    const { rpc } = this.o;
    rpc.onRequest("initialize", () => ({
      extensionId: EXTENSION_ID,
      live: Boolean(this.o.realtimeWebhookUrl),
    }));
    rpc.onRequest("shutdown", () => {
      this.stopped = true;
      return null;
    });
    rpc.onNotification(async (method, params) => {
      if (method === "event") await this.handleEvent(params as ParleyEvent);
      else this.o.log(`ignored notification ${method}`);
    });
  }

  /** Resolves when all background watchers finish (tests). */
  async idle(): Promise<void> {
    while (this.watchers.size) await Promise.all([...this.watchers]);
  }

  sessionFor(botId: string): Readonly<BotSession> | undefined {
    return this.sessions.get(botId);
  }

  async handleEvent(event: ParleyEvent): Promise<void> {
    if (event.type === "meeting.stopped") return this.onMeetingStopped(event.data as unknown as MeetingStoppedData);
    if (event.type === "recording.analyzed") {
      // Log ids only: event data can contain meeting content.
      const d = event.data as { recordingId?: unknown; meetingId?: unknown };
      this.o.log(`recording analyzed: ${String(d.recordingId ?? d.meetingId ?? "?")}`);
      return;
    }
    const decision = decide(event, { autoJoin: this.o.autoJoin, now: this.o.now() });
    if (decision.kind === "ignore") {
      this.o.log(`${event.type}: ${decision.reason}`);
      return;
    }
    await this.sendBot(decision.plan);
  }

  private async sendBot(plan: BotPlan): Promise<void> {
    // Live streaming needs a running Parley meeting to attach to and a public receiver.
    const live = Boolean(plan.meetingId && this.o.realtimeWebhookUrl);
    this.status(plan, { en: "Sending bot to Google Meet…", "zh-TW": "正在派 bot 進 Google Meet…" }, "working");
    let botId: string;
    try {
      const bot = await this.o.recall.createBot({
        meetingUrl: plan.meetingUrl,
        botName: this.o.botName,
        joinAt: plan.joinAt,
        metadata: botMetadata(plan),
        realtimeWebhookUrl: live ? this.o.realtimeWebhookUrl : undefined,
        language: this.o.language,
        audio: true,
      });
      botId = bot.id;
    } catch (e) {
      this.o.log(`create bot failed: ${(e as Error).message}`);
      this.status(plan, { en: "Could not send the bot", "zh-TW": "bot 派送失敗" }, "error");
      return;
    }
    this.sessions.set(botId, { botId, plan, offsetMs: 0, pushed: 0, done: false });
    this.status(
      plan,
      plan.joinAt
        ? { en: `Bot scheduled for ${plan.joinAt}`, "zh-TW": `bot 已排定 ${plan.joinAt} 進場` }
        : { en: "Bot is joining the meeting", "zh-TW": "bot 正在進入會議" },
      "working",
    );
    this.watch(botId);
  }

  /** Called by the realtime receiver for each verified Recall real-time event. */
  async handleRealtime(ev: RecallRealtimeEvent): Promise<void> {
    const botId = ev.data?.bot?.id;
    const session = botId ? this.sessions.get(botId) : undefined;
    if (!session || !session.plan.meetingId) return;

    const first = ev.data.data?.words?.[0];
    if (session.pushed === 0 && first?.start_timestamp.absolute && session.plan.meetingStartedAt) {
      // absolute − relative = Recall recording start; minus Parley meeting start = offset.
      const recStart = Date.parse(first.start_timestamp.absolute) - first.start_timestamp.relative * 1000;
      const offset = Math.round(recStart - Date.parse(session.plan.meetingStartedAt));
      if (Number.isFinite(offset)) session.offsetMs = offset;
    }
    const segment = realtimeEventToSegment(ev, session.offsetMs);
    if (!segment) return;

    const streamId = await this.ensureAttached(session);
    if (!streamId) return;
    this.push(streamId, [segment]);
    session.pushed++;
  }

  private ensureAttached(session: BotSession): Promise<string | undefined> {
    if (session.streamId) return Promise.resolve(session.streamId);
    session.attaching ??= this.o.rpc
      .request<{ streamId: string }>(
        "live.attach",
        { meetingId: session.plan.meetingId, kind: "transcript", label: "Meet" },
        { timeoutMs: 30_000 },
      )
      .then((r) => {
        session.streamId = r.streamId;
        this.status(session.plan, { en: "Bot is transcribing live", "zh-TW": "bot 即時轉錄中" }, "live");
        return r.streamId;
      })
      .catch((e: Error) => {
        this.o.log(`live.attach failed: ${e.message}`);
        session.attaching = undefined;
        return undefined;
      });
    return session.attaching;
  }

  private push(streamId: string, segments: Segment[]): void {
    this.o.rpc.notify("live.push", { streamId, segments });
  }

  private onMeetingStopped(data: MeetingStoppedData): void {
    for (const s of this.sessions.values()) {
      if (s.plan.meetingId === data.meetingId && !s.done) {
        this.status(s.plan, { en: "Meeting ended; waiting for the bot", "zh-TW": "會議結束，等待 bot 收尾" }, "working");
      }
    }
  }

  /** Wait for the bot to finish; import if nothing was streamed live. */
  private watch(botId: string): void {
    const p = (async () => {
      const deadline = this.o.now().getTime() + this.o.maxPollMs;
      while (!this.stopped && this.o.now().getTime() < deadline) {
        await this.o.sleep(this.o.pollIntervalMs);
        const session = this.sessions.get(botId);
        if (!session || this.stopped) return;
        let bot;
        try {
          bot = await this.o.recall.getBot(botId);
        } catch (e) {
          this.o.log(`get bot ${botId} failed: ${(e as Error).message}`);
          continue;
        }
        const code = latestStatus(bot);
        if (!isTerminal(code)) continue;
        session.done = true;
        if (code === "fatal") {
          this.status(session.plan, { en: "The bot could not record this meeting", "zh-TW": "bot 無法錄這場會" }, "error");
          return;
        }
        if (session.streamId) {
          // Parley already has the transcript from the live source.
          this.status(session.plan, { en: "Bot finished", "zh-TW": "bot 已完成" }, "done");
          return;
        }
        const outcome = await importBot(this.o.recall, this.sink(), bot, {
          title: session.plan.title,
          meetingUrl: session.plan.meetingUrl,
          draftId: session.plan.draftId ?? null,
        }).catch((e: Error) => ({ kind: "not-ready" as const, reason: e.message }));
        if (outcome.kind === "imported") {
          this.status(session.plan, { en: "Imported into Parley", "zh-TW": "已匯入 Parley" }, "done");
          return;
        }
        this.o.log(`import of ${botId} not ready: ${outcome.reason}`);
        session.done = false; // transcript may still be processing; keep waiting
      }
    })().finally(() => {
      this.watchers.delete(p);
      this.sessions.delete(botId);
    });
    this.watchers.add(p);
  }

  private sink(): ImportSink {
    return {
      // externalId (the Recall bot id) lets Parley de-duplicate retries.
      importRecording: (body: ImportBody) => this.o.rpc.request<ImportResult>("recordings.import", body, { timeoutMs: 120_000 }),
    };
  }

  private status(plan: BotPlan, text: { en: string; "zh-TW": string }, state: string): void {
    this.o.rpc.notify("ui.status", {
      ...(plan.meetingId ? { meetingId: plan.meetingId } : {}),
      ...(plan.draftId ? { draftId: plan.draftId } : {}),
      state,
      text,
    });
  }
}
