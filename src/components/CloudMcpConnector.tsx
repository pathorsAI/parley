import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { isTauri } from "../lib/tauriEvents";
import { CLOUD_MCP_GUIDE_URL, CLOUD_MCP_URL, claudeCodeCommand } from "../lib/mcp/connect";
import { CopyButton } from "./CopyButton";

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

/** A way in: its name, an optional link on the same line, and what to paste. */
function Route({ label, action, children }: Readonly<{ label: string; action?: React.ReactNode; children: React.ReactNode }>) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium">{label}</span>
        {action}
      </div>
      {children}
    </div>
  );
}

/**
 * How to reach Parley's cloud MCP server (the cloud route), for the 連接 AI
 * popover and the first-run guide's hand-off step: one short line on what it
 * does, then the two ways in — the Claude Code command, and the custom
 * connector URL for Claude on the web, desktop and phone, with the full steps
 * behind a link rather than spelled out. The remote server reports no live
 * connection status to the app, so unlike the local panel there is no
 * "waiting for a connection" line.
 */
export function CloudMcpConnector({ lead = true }: Readonly<{ lead?: boolean }>) {
  const { t } = useI18n();
  const command = claudeCodeCommand(CLOUD_MCP_URL);
  return (
    <div className="flex flex-col gap-3">
      {lead && <p className="text-xs text-muted-foreground">{t("mcp.cloud.leadShort")}</p>}
      <Route label={t("mcp.cloud.viaCode")}>
        <CopyLine value={command} title={t("settings.mcp.copyCommand")} />
      </Route>
      <Route
        label={t("mcp.cloud.viaApp")}
        action={
          <button
            type="button"
            onClick={openCloudMcpGuide}
            className="cursor-pointer text-xs text-primary underline-offset-2 transition-colors hover:underline"
          >
            {t("mcp.cloud.guide")}
          </button>
        }
      >
        <CopyLine value={CLOUD_MCP_URL} title={t("mcp.cloud.copyUrl")} />
      </Route>
    </div>
  );
}
