import { useEffect, useState } from "react";
import { FileUp, FolderOpen, Loader2, Puzzle, ScrollText, Trash2 } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import * as ipc from "../../lib/ipc/commands";
import type { ExtensionInfo, ExtensionsList } from "../../lib/ipc/commands";
import { EXTENSIONS_CHANGED_EVENT, listenIfTauri } from "../../lib/ipc/events";
import { localized, useExtensions } from "../../lib/extensions/store";
import { scopeShortKey } from "../../lib/extensions/consent";
import { isTauri } from "../../lib/platform";
import { log } from "../../lib/log";
import { useI18n } from "../../i18n";
import { ExtensionConsentSheet, type PendingInstall } from "../../components/extensions/ExtensionConsentSheet";
import { Section } from "../fields";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Settings › Extensions: what is installed and how it is doing, installing a
 * signed package (or, in developer mode, a local folder) through the consent
 * sheet, and developer mode itself. This window keeps its own copy of the
 * list fresh: the main window's subscription does not reach it.
 */
export function ExtensionsCategory() {
  const { t } = useI18n();
  const extensions = useExtensions((s) => s.extensions);
  const developerMode = useExtensions((s) => s.developerMode);
  const [pending, setPending] = useState<PendingInstall | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [error, setError] = useState<{ message: string; detail: string } | null>(null);

  useEffect(() => {
    useExtensions.getState().refresh().catch(() => {});
    const off = listenIfTauri(EXTENSIONS_CHANGED_EVENT, () => {
      useExtensions.getState().refresh().catch(() => {});
    });
    return () => {
      off.then((un) => un()).catch(() => {});
    };
  }, []);

  /** Run a command that answers with the new list; show its error inline. */
  async function run(label: string, command: () => Promise<ExtensionsList>) {
    setError(null);
    try {
      useExtensions.getState().apply(await command());
    } catch (e) {
      log.warn(`extensions: ${label} failed`, { error: String(e) });
      setError({ message: t("settings.extensions.failed", { error: errorText(e) }), detail: "" });
    }
  }

  async function pickAndInspect(directory: boolean) {
    setError(null);
    let path: string | null;
    try {
      const picked = await open(
        directory
          ? { directory: true, multiple: false, title: t("settings.extensions.pickFolder") }
          : {
              directory: false,
              multiple: false,
              title: t("settings.extensions.pickFile"),
              filters: [{ name: t("settings.extensions.fileFilter"), extensions: ["parleyext"] }],
            },
      );
      path = typeof picked === "string" ? picked : null;
    } catch (e) {
      log.warn("extensions: picker failed", { error: String(e) });
      return;
    }
    if (!path) return;
    setInspecting(true);
    try {
      const inspected = await ipc.extensionInspect({ path });
      setPending({ path, inspected });
    } catch (e) {
      log.warn("extensions: inspect failed", { error: String(e) });
      setError({ message: t("settings.extensions.inspectFailed"), detail: errorText(e) });
    } finally {
      setInspecting(false);
    }
  }

  return (
    <Section title={t("settings.extensions.title")} info={t("settings.extensions.description")}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!isTauri() || inspecting}
          onClick={() => void pickAndInspect(false)}
        >
          {inspecting ? <Loader2 className="size-3.5 animate-spin" /> : <FileUp className="size-3.5" />}
          {t("settings.extensions.installFile")}
        </Button>
        {developerMode && (
          <Button
            size="sm"
            variant="outline"
            disabled={!isTauri() || inspecting}
            onClick={() => void pickAndInspect(true)}
          >
            <FolderOpen className="size-3.5" />
            {t("settings.extensions.loadFolder")}
          </Button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <p>{error.message}</p>
          {error.detail && <p className="mt-1 font-mono text-[11px] break-all opacity-80">{error.detail}</p>}
        </div>
      )}

      {extensions && extensions.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {extensions.map((ext) => (
            <ExtensionRow key={ext.id} ext={ext} run={run} />
          ))}
        </ul>
      ) : (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {t("settings.extensions.empty")}
        </p>
      )}

      <div className="flex flex-col gap-1 border-t pt-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-3.5 accent-primary"
            checked={developerMode}
            disabled={!isTauri()}
            onChange={(e) => {
              const enabled = e.target.checked;
              void run("developer mode", () => ipc.extensionsSetDeveloperMode({ enabled }));
            }}
          />
          {t("settings.extensions.developerMode")}
        </label>
        <p className="pl-5.5 text-[11px] text-muted-foreground">{t("settings.extensions.developerModeHelp")}</p>
      </div>

      <ExtensionConsentSheet pending={pending} onClose={() => setPending(null)} />
    </Section>
  );
}

function ExtensionRow({
  ext,
  run,
}: Readonly<{ ext: ExtensionInfo; run: (label: string, command: () => Promise<ExtensionsList>) => Promise<void> }>) {
  const { t, language } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const name = localized(ext.name, language);
  const statusText = ext.status ? localized(ext.status.text, language) : "";
  const permissions = ext.scopes.map((s) => {
    const key = scopeShortKey(s);
    return key ? t(key) : s;
  });

  return (
    <li className="flex flex-col gap-1.5 px-3 py-3">
      <div className="flex items-start gap-2.5">
        <Puzzle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium">{name}</span>
            {ext.version && <span className="text-[11px] text-muted-foreground">{ext.version}</span>}
            <span
              className={cn(
                "rounded-full border px-1.5 text-[10px] leading-4",
                ext.origin === "folder"
                  ? "border-warning-border bg-warning text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              {t(ext.origin === "folder" ? "extensions.origin.folder" : "extensions.origin.signed")}
            </span>
            <RunState ext={ext} />
          </div>
          {ext.publisher && (
            <div className="text-[11px] text-muted-foreground">
              {t("extensions.publisher", { publisher: ext.publisher })}
            </div>
          )}
        </div>
        <input
          type="checkbox"
          role="switch"
          className="mt-1 size-3.5 shrink-0 accent-primary"
          aria-label={t("settings.extensions.enable", { name })}
          checked={ext.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            void run("enable", () => ipc.extensionSetEnabled({ id: ext.id, enabled }));
          }}
        />
      </div>

      <div className="flex flex-col gap-1 pl-6.5 text-xs">
        {statusText && (
          <p className={ext.status?.state === "error" ? "text-destructive" : "text-muted-foreground"}>{statusText}</p>
        )}
        {ext.lastError && (
          <p className="break-words text-destructive">{t("settings.extensions.lastError", { error: ext.lastError })}</p>
        )}
        <p className="text-[11px] text-muted-foreground">
          {permissions.length > 0
            ? t("settings.extensions.permissions", { list: permissions.join(t("extensions.listSeparator")) })
            : t("settings.extensions.noPermissions")}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            onClick={async () => {
              try {
                await revealItemInDir(ext.logPath);
              } catch (e) {
                log.warn("extensions: reveal log failed", { id: ext.id, error: String(e) });
              }
            }}
          >
            <ScrollText className="size-3" />
            {t("settings.extensions.openLog")}
          </Button>
          {confirming ? (
            <>
              <span className="text-[11px]">{t("settings.extensions.uninstallConfirm", { name })}</span>
              <Button
                size="xs"
                variant="destructive"
                onClick={() => {
                  setConfirming(false);
                  void run("uninstall", () => ipc.extensionUninstall({ id: ext.id }));
                }}
              >
                {t("settings.extensions.uninstall")}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirming(false)}>
                {t("common.cancel")}
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => setConfirming(true)}
            >
              <Trash2 className="size-3" />
              {t("settings.extensions.uninstall")}
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}

const STATE_DOT: Record<ExtensionInfo["state"], string> = {
  starting: "bg-warning-foreground",
  running: "bg-success-foreground",
  restarting: "bg-warning-foreground",
  crashed: "bg-destructive",
  stopped: "bg-muted-foreground/50",
};

function RunState({ ext }: Readonly<{ ext: ExtensionInfo }>) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[ext.state])} />
      {t(`extensions.state.${ext.state}`)}
    </span>
  );
}
