// Local HTTP receiver for Recall real-time transcript events.
//
// Recall always calls OUT to a public URL, so in practice this sits behind a
// tunnel (cloudflared, ngrok). Anything that can reach the tunnel can reach this
// server, so it is locked down:
//   - every request must carry a valid Recall signature (no unverified mode),
//     and each signed message is accepted once (replays are dropped);
//   - the path contains a random per-process token, so the URL is not guessable;
//   - bodies are size-capped and only POST to that exact path is accepted;
//   - it binds to 127.0.0.1 only.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { recallKeyBytes, safeEqual, verifyRecallWebhook } from "../core/signature.ts";
import type { RecallRealtimeEvent } from "../core/convert.ts";

export const MAX_BODY_BYTES = 256 * 1024;
const REPLAY_WINDOW_MS = 10 * 60_000; // > the 5-minute signature tolerance
const MAX_SEEN_IDS = 10_000;

export interface RealtimeReceiverOptions {
  port: number;
  /** Recall workspace verification secret (`whsec_...`). Required. */
  secret: string;
  onEvent: (ev: RecallRealtimeEvent) => Promise<void> | void;
  /** Path token; random by default. Exposed for tests. */
  token?: string;
  log?: (m: string) => void;
}

export interface RealtimeReceiver {
  server: Server;
  /** Path to append to the public tunnel URL, e.g. `/recall/realtime/3f9c…`. */
  path: string;
  close(): Promise<void>;
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function startRealtimeReceiver(opts: RealtimeReceiverOptions): Promise<RealtimeReceiver> {
  try {
    recallKeyBytes(opts.secret ?? "");
  } catch (e) {
    return Promise.reject(new Error(`realtime receiver needs a valid Recall verification secret: ${(e as Error).message}`));
  }
  const token = opts.token ?? randomBytes(24).toString("hex");
  const path = `/recall/realtime/${token}`;
  const log = opts.log ?? (() => {});
  // webhook-id -> first seen (ms). Map keeps insertion order, so the oldest is first.
  const seen = new Map<string, number>();
  const firstTime = (id: string): boolean => {
    const now = Date.now();
    for (const [k, t] of seen) {
      if (now - t <= REPLAY_WINDOW_MS && seen.size < MAX_SEEN_IDS) break;
      seen.delete(k);
    }
    if (seen.has(id)) return false;
    seen.set(id, now);
    return true;
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`realtime request failed: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(400).end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || !req.url || !safeEqual(req.url, path)) {
      res.writeHead(404).end();
      return;
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      res.writeHead(413).end();
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, MAX_BODY_BYTES);
    } catch (e) {
      if (!res.headersSent) res.writeHead(e instanceof BodyTooLarge ? 413 : 400).end();
      return;
    }
    const header = (n: string) => {
      const v = req.headers[n];
      return typeof v === "string" ? v : null;
    };
    const v = await verifyRecallWebhook(opts.secret, { get: header }, raw);
    if (!v.ok) {
      log(`rejected realtime event: ${v.reason}`);
      res.writeHead(401).end();
      return;
    }
    const msgId = header("webhook-id") ?? header("svix-id") ?? "";
    if (!firstTime(msgId)) {
      // Already handled (a Recall retry or a replay): acknowledge, don't forward.
      res.writeHead(200).end();
      return;
    }
    let ev: RecallRealtimeEvent;
    try {
      ev = JSON.parse(raw) as RecallRealtimeEvent;
    } catch {
      res.writeHead(400).end();
      return;
    }
    // Ack first; Recall waits on us and a slow handler delays later events.
    res.writeHead(200).end();
    try {
      await opts.onEvent(ev);
    } catch (e) {
      log(`realtime handler failed: ${(e as Error).message}`);
    }
  }

  return new Promise((resolve, reject) => {
    server.once("error", (e) => reject(new Error(`realtime receiver could not listen on 127.0.0.1:${opts.port}: ${e.message}`)));
    server.listen(opts.port, "127.0.0.1", () => resolve({ server, path, close: () => closeServer(server) }));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
