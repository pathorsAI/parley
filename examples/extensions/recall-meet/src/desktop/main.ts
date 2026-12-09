// Desktop host entry point. Parley spawns `bin/recall-meet`, which runs this file.
//
// Configuration (environment; protocol v1 has no extension settings yet). Parley
// starts extensions with its own environment, so set these where Parley inherits
// them (for example `launchctl setenv` on macOS), or edit bin/recall-meet.
//   RECALL_API_KEY              required, your own Recall.ai key
//   RECALL_REGION               us-west-2 (default) | us-east-1 | eu-central-1 | ap-northeast-1
//   RECALL_REALTIME_PUBLIC_URL  public https tunnel URL forwarding to the local receiver; enables live transcript
//   RECALL_WEBHOOK_SECRET       Recall workspace verification secret (whsec_...); required for live mode
//   RECALL_REALTIME_PORT        local receiver port (default 8787)
//   RECALL_LANGUAGE             e.g. "en" for Recall's low-latency mode
//   RECALL_AUTO_JOIN            "1" to send a bot for every upcoming draft (draft.upcoming) with a Meet link

import { RecallClient } from "../core/recall.ts";
import { trimTrailingSlashes } from "../core/strings.ts";
import { DesktopHost } from "./host.ts";
import { startRealtimeReceiver } from "./realtime.ts";
import { RpcPeer } from "./rpc.ts";

const log = (m: string) => process.stderr.write(`[recall-meet] ${m}\n`);

async function main(): Promise<void> {
  const env = process.env;

  // Set everything up before reading stdin: stdin stays paused (Parley's messages
  // wait in the pipe) until RpcPeer attaches its reader, so `initialize` cannot
  // arrive before there is a handler for it.
  let realtimeWebhookUrl: string | undefined;
  let closeReceiver = async () => {};
  let onRealtime: (ev: Parameters<DesktopHost["handleRealtime"]>[0]) => Promise<void> = async () => {};
  const publicUrl = env.RECALL_REALTIME_PUBLIC_URL ? trimTrailingSlashes(env.RECALL_REALTIME_PUBLIC_URL) : undefined;
  if (env.RECALL_API_KEY && publicUrl) {
    if (!publicUrl.startsWith("https://")) {
      log("RECALL_REALTIME_PUBLIC_URL must be https; live transcript disabled");
    } else if (env.RECALL_WEBHOOK_SECRET) {
      const port = Number(env.RECALL_REALTIME_PORT ?? 8787);
      try {
        const receiver = await startRealtimeReceiver({
          port,
          secret: env.RECALL_WEBHOOK_SECRET,
          onEvent: (ev) => onRealtime(ev),
          log,
        });
        realtimeWebhookUrl = `${publicUrl}${receiver.path}`;
        closeReceiver = receiver.close;
        log(`realtime receiver listening on 127.0.0.1:${port}`);
      } catch (e) {
        log(`${(e as Error).message}; live transcript disabled`);
      }
    } else {
      log("RECALL_WEBHOOK_SECRET is required for live mode; live transcript disabled");
    }
  }

  const exit = (code: number) => {
    void closeReceiver().finally(() => process.exit(code));
    setTimeout(() => process.exit(code), 1_000).unref(); // Parley kills us after 2 s anyway
  };

  const rpc = new RpcPeer(process.stdin, process.stdout);
  rpc.onClose(() => {
    log("stdin closed, exiting");
    exit(0);
  });

  if (!env.RECALL_API_KEY) {
    // Stay up and say why, instead of crash-looping.
    log("RECALL_API_KEY is not set");
    rpc.onRequest("initialize", () => {
      // The status line is cleared on every start, so set it once we are running.
      setImmediate(() =>
        rpc.notify("ui.status", {
          state: "error",
          text: { en: "Set RECALL_API_KEY to use this extension", "zh-TW": "請先設定 RECALL_API_KEY" },
        }),
      );
      return { extensionId: "recall-meet", live: false };
    });
    rpc.onNotification((method) => {
      if (method === "shutdown") exit(0);
    });
    return;
  }
  if (!realtimeWebhookUrl) log("no live mode: transcripts are imported after the meeting");

  const host = new DesktopHost({
    rpc,
    recall: new RecallClient({ apiKey: env.RECALL_API_KEY, region: env.RECALL_REGION }),
    realtimeWebhookUrl,
    autoJoin: env.RECALL_AUTO_JOIN === "1",
    language: env.RECALL_LANGUAGE,
    log,
  });
  host.onShutdown = () => exit(0);
  onRealtime = (ev) => host.handleRealtime(ev);
}

try {
  await main();
} catch (e) {
  log(`fatal: ${(e as Error).message}`);
  process.exit(1);
}
