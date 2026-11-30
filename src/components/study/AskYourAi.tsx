import { toast } from "sonner";
import { Plug } from "lucide-react";
import { useI18n } from "../../i18n";
import { log } from "../../lib/log";
import { clientLabel, useMcpActivity } from "../../lib/mcp/activity";
import { claudeCodeCommand, mcpClientConfigJson, useMcpEndpoint, useMcpTarget } from "../../lib/mcp/connect";
import { useHandoff } from "../../lib/onboarding/useHandoff";
import { CopyButton } from "../CopyButton";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { CloudMcpConnector, CopyLine } from "../CloudMcpConnector";

/**
 * 連接 AI, beside 複製: how to put this recording in front of the user's own
 * AI over MCP. Claude Code reads the whole library directly, so nothing is
 * copied and a follow-up can span recordings; Claude Desktop takes a config
 * block. The status line reads the same activity feed as the titlebar chip, so
 * the connection is seen landing without leaving the page, and the questions
 * name this recording so they work as pasted.
 *
 * On the cloud route the connection is Parley's remote server instead: the
 * cloud Claude Code command, and the custom-connector steps that Claude on the
 * web, desktop and phone take. It reports no live status, so there is no
 * status line, only the plain fact that it sees recordings synced to the cloud.
 *
 * Copy-and-paste into a chat (the transcript wrapped in the analysis prompt)
 * stays in the 複製 menu next door.
 */
export function AskYourAi() {
  const { t } = useI18n();
  const { mcpQuestions, mcpLabels } = useHandoff();
  const target = useMcpTarget();
  const endpoint = useMcpEndpoint();
  const { info } = useMcpActivity();
  // The dot on the button is the local server's live status; cloud has none.
  const client = target === "local" ? clientLabel(info?.client) : null;
  const command = claudeCodeCommand(endpoint);

  const copyConfig = async () => {
    try {
      await navigator.clipboard.writeText(mcpClientConfigJson(endpoint));
      toast.success(t("settings.mcp.copied"));
    } catch (e) {
      log.warn("study: MCP config copy failed", { error: String(e) });
      toast.error(t("common.copyFailed"));
    }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5">
          <Plug className="size-3.5" />
          {t("study.ai")}
          {client && <span aria-hidden className="size-1.5 rounded-full bg-success-foreground" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-[360px] flex-col gap-3 p-4">
        <h2 className="text-sm font-semibold">{t("study.ai")}</h2>
        {target === "cloud" ? (
          <CloudMcpConnector />
        ) : (
          <>
            <p className="text-xs text-muted-foreground">{t("study.handoff.mcpLead")}</p>
            <CopyLine value={command} title={t("settings.mcp.copyCommand")} />
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    client ? "bg-success-foreground" : "animate-pulse bg-muted-foreground/40"
                  )}
                />
                {client ? t("study.handoff.connected", { client }) : t("study.handoff.waiting")}
              </p>
              <button
                type="button"
                onClick={() => void copyConfig()}
                className="cursor-pointer text-xs text-primary underline-offset-2 transition-colors hover:underline"
              >
                {t("study.handoff.desktopConfig")}
              </button>
            </div>
          </>
        )}

        {/* The questions name this recording in full when copied; the list shows
            a few words each, so the popover isn't the same title three times. */}
        <div className="mt-1 flex flex-col gap-1 border-t border-border pt-3">
          <h3 className="text-xs font-medium">{t("study.handoff.tryAsking")}</h3>
          <ul className="flex flex-col">
            {mcpQuestions.map((q, i) => (
              <li key={q} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={q}>
                  {mcpLabels[i] ?? q}
                </span>
                <CopyButton
                  iconOnly
                  value={q}
                  title={t("study.handoff.copyQuestion")}
                  className="size-7 shrink-0 text-muted-foreground"
                />
              </li>
            ))}
          </ul>
        </div>
      </PopoverContent>
    </Popover>
  );
}
