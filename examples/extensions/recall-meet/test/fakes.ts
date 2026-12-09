// In-memory fakes of Recall.ai and Parley, shared by the tests.

import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { RecallBot, RecallTranscriptBlock } from "../src/core/recall.ts";

export function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Fake fetch: Recall API (`*.recall.ai`), Recall media download URLs and an
 * audio upload target. Hosts that talk to other services can wrap `fetch`.
 */
export class FakeWorld {
  calls: Call[] = [];
  bots = new Map<string, RecallBot>();
  transcript: RecallTranscriptBlock[] | null = fixture<RecallTranscriptBlock[]>("recall-transcript.json");
  audio = true;
  nextBotId = 1;
  audioPuts: { url: string; bytes: number }[] = [];

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    let body = "";
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof URLSearchParams) body = init.body.toString();
    else if (init?.body) body = `<stream ${(await new Response(init.body as BodyInit).arrayBuffer()).byteLength}>`;
    this.calls.push({ method, url, headers, body });
    const u = new URL(url);

    if (u.hostname.endsWith("recall.ai")) return this.recall(method, u, body);
    if (u.hostname === "media.recall.test") {
      if (u.pathname.endsWith(".json")) return Response.json(this.transcript);
      return new Response(new Uint8Array(1024), { headers: { "Content-Type": "audio/mpeg" } });
    }
    if (u.hostname === "upload.parley.test" && method === "PUT") {
      this.audioPuts.push({ url, bytes: Number(body.match(/\d+/)?.[0] ?? 0) });
      return new Response(null, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  private recall(method: string, u: URL, body: string): Response {
    if (method === "POST" && u.pathname === "/api/v1/bot/") {
      const req = JSON.parse(body);
      const id = `bot_${this.nextBotId++}`;
      const bot: RecallBot = {
        id,
        meeting_url: req.meeting_url,
        metadata: req.metadata ?? {},
        join_at: req.join_at ?? null,
        status_changes: [{ code: "ready", created_at: "2026-12-09T05:59:00Z" }],
        recordings: [],
      };
      this.bots.set(id, bot);
      return Response.json(bot, { status: 201 });
    }
    const m = u.pathname.match(/^\/api\/v1\/bot\/([^/]+)\/$/);
    if (method === "GET" && m) {
      const bot = this.bots.get(decodeURIComponent(m[1]!));
      return bot ? Response.json(bot) : new Response("{}", { status: 404 });
    }
    if (method === "GET" && u.pathname === "/api/v1/audio_mixed/") {
      return Response.json({ results: [] });
    }
    if (method === "GET" && u.pathname === "/api/v1/transcript/") {
      return Response.json({ results: [] });
    }
    return new Response("{}", { status: 404 });
  }

  /** Move a bot to `done` with a finished recording, transcript and audio. */
  finish(botId: string): void {
    const bot = this.bots.get(botId)!;
    bot.status_changes.push(
      { code: "in_call_recording", created_at: "2026-12-09T06:00:00Z" },
      { code: "call_ended", created_at: "2026-12-09T06:45:12Z" },
      { code: "done", created_at: "2026-12-09T06:46:00Z" },
    );
    bot.recordings = [
      {
        id: "rec_1",
        started_at: "2026-12-09T06:00:00Z",
        completed_at: "2026-12-09T06:45:12Z",
        media_shortcuts: {
          transcript: { status: { code: "done" }, data: { download_url: "https://media.recall.test/t/rec_1.json" } },
          audio_mixed: this.audio ? { status: { code: "done" }, data: { download_url: "https://media.recall.test/a/rec_1.mp3" } } : null,
        },
      },
    ];
  }

  recallCalls(path: string, method = "GET"): Call[] {
    return this.calls.filter((c) => c.method === method && c.url.includes(path));
  }
}

/**
 * Fake Parley desktop: talks to an RpcPeer over in-memory streams, records every
 * message the extension writes, and answers live.attach / recordings.import.
 */
export class FakeParleyDesktop {
  readonly toExt = new PassThrough();
  readonly fromExt = new PassThrough();
  readonly received: any[] = [];
  private buf = "";
  private nextId = 1000;
  private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];

  constructor() {
    this.fromExt.on("data", (c: Buffer) => {
      this.buf += c.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const msg = JSON.parse(line);
        this.received.push(msg);
        this.autoReply(msg);
        this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
      }
    });
  }

  private autoReply(msg: any): void {
    if (msg.id === undefined || !msg.method) return;
    if (msg.method === "live.attach") this.reply(msg.id, { streamId: "s_1" });
    else if (msg.method === "recordings.import") {
      this.reply(msg.id, { id: "rec_local_1", source: "extension", extensionId: "recall-meet", duplicate: false });
    }
    else this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
  }

  send(msg: unknown): void {
    this.toExt.write(`${JSON.stringify(msg)}\n`);
  }

  reply(id: unknown, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  event(type: string, data: unknown): void {
    this.notify("event", { type, data });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    const p = this.waitFor((m) => m.id === id && m.method === undefined);
    this.send({ jsonrpc: "2.0", id, method, params });
    return p;
  }

  waitFor(pred: (m: any) => boolean): Promise<any> {
    const hit = this.received.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }

  methods(name: string): any[] {
    return this.received.filter((m) => m.method === name);
  }
}


export function flush(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}
