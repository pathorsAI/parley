// Desktop host entry point. Parley spawns `bin/recall-meet`, which runs this file.
//
// Configuration (environment; Parley has no extension-settings mechanism yet):
//   RECALL_API_KEY              required, your own Recall.ai key
//   RECALL_REGION               us-west-2 (default) | us-east-1 | eu-central-1 | ap-northeast-1
//   RECALL_REALTIME_PUBLIC_URL  public https tunnel URL forwarding to the local receiver; enables live transcript
//   RECALL_WEBHOOK_SECRET       Recall workspace verification secret (whsec_...); required for live mode
//   RECALL_REALTIME_PORT        local receiver port (default 8787)
//   RECALL_LANGUAGE             e.g. "en" for Recall's low-latency mode
//   RECALL_AUTO_JOIN            "1" to send a bot on meeting.started when Parley provides a Meet URL

import { RecallClient } from "../core/recall.ts";
import { DesktopHost } from "./host.ts";
import { startRealtimeReceiver } from "./realtime.ts";
import { RpcPeer } from "./rpc.ts";

const log = (m: string) => process.stderr.write(`[recall-meet] ${m}\n`);

async function main(): Promise<void> {
  const env = process.env;
  const rpc = new RpcPeer(process.stdin, process.stdout);
  rpc.onClose(() => {
    log("stdin closed, exiting");
    process.exit(0);
  });

  if (!env.RECALL_API_KEY) {
    // Stay up so Parley can show a status instead of a crash loop.
    log("RECALL_API_KEY is not set");
    rpc.notify("ui.status", {
      state: "error",
      text: { en: "Set RECALL_API_KEY to use this extension", "zh-TW": "請先設定 RECALL_API_KEY" },
    });
    return;
  }

  const recall = new RecallClient({ apiKey: env.RECALL_API_KEY, region: env.RECALL_REGION });
  const publicUrl = env.RECALL_REALTIME_PUBLIC_URL?.replace(/\/+$/, "");

  let realtimeWebhookUrl: string | undefined;
  let host: DesktopHost | undefined;
  if (publicUrl) {
    if (!publicUrl.startsWith("https://")) {
      log("RECALL_REALTIME_PUBLIC_URL must be https; live transcript disabled");
    } else if (!env.RECALL_WEBHOOK_SECRET) {
      log("RECALL_WEBHOOK_SECRET is required for live mode; live transcript disabled");
    } else {
      const port = Number(env.RECALL_REALTIME_PORT ?? 8787);
      try {
        const receiver = await startRealtimeReceiver({
          port,
          secret: env.RECALL_WEBHOOK_SECRET,
          onEvent: (ev) => host?.handleRealtime(ev),
          log,
        });
        realtimeWebhookUrl = `${publicUrl}${receiver.path}`;
        rpc.onClose(() => void receiver.close());
        log(`realtime receiver listening on 127.0.0.1:${port}`);
      } catch (e) {
        log(`${(e as Error).message}; live transcript disabled`);
      }
    }
  }
  if (!realtimeWebhookUrl) log("no live mode: transcripts are imported after the meeting");

  host = new DesktopHost({
    rpc,
    recall,
    realtimeWebhookUrl,
    autoJoin: env.RECALL_AUTO_JOIN === "1",
    language: env.RECALL_LANGUAGE,
    log,
  });
}

main().catch((e) => {
  log(`fatal: ${(e as Error).message}`);
  process.exit(1);
});
