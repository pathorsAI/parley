// Local HTTP receiver for Recall real-time transcript events.
//
// Recall always calls OUT to a public URL, so in practice this sits behind a
// tunnel (cloudflared, ngrok). Anything that can reach the tunnel can reach this
// server, so it is locked down:
//   - every request must carry a valid Recall signature (no unverified mode);
//   - the path contains a random per-process token, so the URL is not guessable;
//   - bodies are size-capped and only POST to that exact path is accepted;
//   - it binds to 127.0.0.1 only.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { verifyRecallWebhook } from "../core/signature.ts";
import type { RecallRealtimeEvent } from "../core/convert.ts";

export const MAX_BODY_BYTES = 256 * 1024;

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
  if (!opts.secret?.startsWith("whsec_")) {
    return Promise.reject(new Error("a Recall verification secret (whsec_...) is required for the realtime receiver"));
  }
  const token = opts.token ?? randomBytes(24).toString("hex");
  const path = `/recall/realtime/${token}`;
  const log = opts.log ?? (() => {});

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== path) {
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
    const v = await verifyRecallWebhook(opts.secret, { get: (n) => (req.headers[n] as string | undefined) ?? null }, raw);
    if (!v.ok) {
      log(`rejected realtime event: ${v.reason}`);
      res.writeHead(401).end();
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
  });

  return new Promise((resolve) =>
    server.listen(opts.port, "127.0.0.1", () =>
      resolve({ server, path, close: () => new Promise<void>((r) => server.close(() => r())) }),
    ),
  );
}
