import { Plug } from "lucide-react";
import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { isTauri } from "../lib/tauriEvents";
import { clientLabel, useMcpActivity } from "../lib/mcp/activity";
import {
  CLOUD_MCP_GUIDE_URL,
  CLOUD_MCP_URL,
  DEFAULT_MCP_ENDPOINT,
  claudeConnectorUrl,
  useMcpEndpoint,
  useMcpTarget,
} from "../lib/mcp/connect";
import { CopyButton } from "./CopyButton";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/** Open the public connect-Claude guide in the user's browser (the system
 *  opener under Tauri; a new tab in plain-browser dev). */
export function openCloudMcpGuide(): void {
  if (!isTauri()) {
    globalThis.open(CLOUD_MCP_GUIDE_URL, "_blank", "noopener");
    return;
  }
  import("@tauri-apps/plugin-opener")
    .then(({ openUrl }) => openUrl(CLOUD_MCP_GUIDE_URL))
    .catch((error) => log.warn("mcp: open cloud guide failed", { error: String(error) }));
}

/**
 * One string to paste, in a bordered mono field with its copy button. A field
 * rather than a tinted strip: the border and the page-coloured fill keep it
 * reading as a box to copy from in dark mode, where a light wash disappeared
 * into the popover.
 */
export function CopyLine({ value, title }: Readonly<{ value: string; title: string }>) {
  return (
    <div className="flex items-center gap-1 rounded-md border border-input bg-background py-0.5 pr-0.5 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={value}>
        {value}
      </code>
      <CopyButton iconOnly value={value} title={title} className="size-7 shrink-0 text-muted-foreground" />
    </div>
  );
}

/** The Claude mark (Simple Icons "claude", CC0); takes the text colour. */
function ClaudeMark({ className }: Readonly<{ className?: string }>) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <path fill="currentColor" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z" />
    </svg>
  );
}

/** Open a page in the user's browser (the system opener under Tauri). */
function openExternal(url: string): void {
  if (!isTauri()) {
    globalThis.open(url, "_blank", "noopener");
    return;
  }
  import("@tauri-apps/plugin-opener")
    .then(({ openUrl }) => openUrl(url))
    .catch((error) => log.warn("mcp: open external failed", { error: String(error) }));
}

/**
 * 連接 AI (#810), as on the phones: connecting an AI is about the whole
 * library, not one recording.
 *
 * Cloud route — "Add to Claude", which opens claude.ai's add-custom-connector
 * form with Parley's name and the cloud server filled in, so the user only
 * presses Connect there; and the server address with a copy button for any
 * other AI. Local route — the built-in server's address (claude.ai can't reach
 * this computer, so no Add to Claude) and whether a client has connected.
 * No Claude Code command and no sample questions.
 */
export function ConnectAiPanel() {
  const { t } = useI18n();
  const target = useMcpTarget();
  const endpoint = useMcpEndpoint() ?? DEFAULT_MCP_ENDPOINT;
  const { info } = useMcpActivity();
  const client = target === "local" ? clientLabel(info?.client) : null;

  if (target === "cloud") {
    return (
      <div className="flex flex-col gap-4">
        <button
          type="button"
          onClick={() => openExternal(claudeConnectorUrl())}
          className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-[#B85535] text-sm font-medium text-white transition-colors hover:bg-[#A84C2D] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B85535]/40"
        >
          <ClaudeMark className="size-4 shrink-0" />
          {t("connectAi.addToClaude")}
        </button>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">{t("connectAi.otherAi")}</span>
          <CopyLine value={CLOUD_MCP_URL} title={t("mcp.cloud.copyUrl")} />
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">{t("connectAi.serverAddress")}</span>
      <CopyLine value={endpoint} title={t("mcp.cloud.copyUrl")} />
      <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            client ? "bg-success-foreground" : "animate-pulse bg-muted-foreground/40",
          )}
        />
        {client ? t("study.handoff.connected", { client }) : t("study.handoff.waiting")}
      </p>
    </div>
  );
}

/**
 * 連接 AI in the titlebar, beside 直接錄音 — the app-wide door, on every page.
 * The dot is the local server's live status; the cloud server reports none.
 */
export function ConnectAiButton() {
  const { t } = useI18n();
  const target = useMcpTarget();
  const { info } = useMcpActivity();
  const client = target === "local" ? clientLabel(info?.client) : null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 rounded-[10px]">
          <Plug className="size-3.5" />
          {t("study.ai")}
          {client && <span aria-hidden className="size-1.5 rounded-full bg-success-foreground" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-[340px] flex-col gap-3 p-4">
        <h2 className="text-sm font-semibold">{t("study.ai")}</h2>
        <ConnectAiPanel />
      </PopoverContent>
    </Popover>
  );
}
