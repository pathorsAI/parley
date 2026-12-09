import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, Puzzle, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import * as ipc from "../../lib/ipc/commands";
import type { ExtensionInspected } from "../../lib/ipc/commands";
import { localized, useExtensions } from "../../lib/extensions/store";
import { PLACE_LABEL, permissionLines } from "../../lib/extensions/consent";
import { log } from "../../lib/log";
import { useI18n } from "../../i18n";

/** What the sheet is asking about: the inspected package and where it lives. */
export interface PendingInstall {
  path: string;
  inspected: ExtensionInspected;
}

/**
 * The install consent sheet: who made the extension, whether it is signed,
 * and — one plain sentence each — everything it will be allowed to do and the
 * buttons it adds. Nothing is installed until "Allow and install".
 */
export function ExtensionConsentSheet({
  pending,
  onClose,
}: Readonly<{ pending: PendingInstall | null; onClose: () => void }>) {
  const { t, language } = useI18n();
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new package starts clean.
  useEffect(() => {
    setInstalling(false);
    setError(null);
  }, [pending]);

  const manifest = pending?.inspected.manifest;
  const folder = pending?.inspected.origin === "folder";
  const lines = manifest ? permissionLines(manifest.scopes, manifest.events) : [];

  async function install() {
    if (!pending) return;
    setInstalling(true);
    setError(null);
    try {
      const list = await ipc.extensionInstall({ path: pending.path });
      useExtensions.getState().apply(list);
      onClose();
    } catch (e) {
      log.warn("extensions: install failed", { error: String(e) });
      setError(e instanceof Error ? e.message : String(e));
      setInstalling(false);
    }
  }

  return (
    <Sheet open={!!pending} onOpenChange={(open) => !open && !installing && onClose()}>
      {manifest && (
        <SheetContent
          title={t("extensions.consent.title")}
          closeLabel={t("common.close")}
          footer={
            <>
              <Button size="sm" variant="ghost" disabled={installing} onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" disabled={installing} onClick={install}>
                {installing && <Loader2 className="size-3.5 animate-spin" />}
                {t("extensions.consent.allow")}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4 px-4 py-4 text-sm">
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-muted/50">
                <Puzzle className="size-4 text-muted-foreground" />
              </span>
              <div className="min-w-0">
                <div className="font-semibold">{localized(manifest.name, language)}</div>
                <div className="text-xs text-muted-foreground">
                  {[
                    manifest.publisher ? t("extensions.publisher", { publisher: manifest.publisher }) : null,
                    manifest.version ? t("extensions.version", { version: manifest.version }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </div>
            </div>
            {manifest.description && (
              <p className="text-muted-foreground">{localized(manifest.description, language)}</p>
            )}

            {folder ? (
              <p className="flex items-start gap-2 rounded-md border border-warning-border bg-warning px-3 py-2 text-xs text-warning-foreground">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                {t("extensions.consent.unsigned")}
              </p>
            ) : (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
                {t("extensions.consent.signed")}
              </p>
            )}
            {pending?.inspected.replaces && (
              <p className="text-xs text-muted-foreground">{t("extensions.consent.upgrade")}</p>
            )}

            <div className="flex flex-col gap-1.5">
              <p className="text-xs text-muted-foreground">{t("extensions.consent.runs")}</p>
              {lines.length === 0 ? (
                <p>{t("extensions.consent.nothing")}</p>
              ) : (
                <>
                  <p className="font-medium">{t("extensions.consent.mayDo")}</p>
                  <ul className="list-disc space-y-1 pl-5">
                    {lines.map((line) => (
                      <li key={`${line.key}-${line.vars ? Object.values(line.vars).join() : ""}`}>
                        {t(line.key, line.vars)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>

            {manifest.actions.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <p className="font-medium">{t("extensions.consent.actions")}</p>
                <ul className="list-disc space-y-1 pl-5">
                  {manifest.actions.map((action) => (
                    <li key={action.id}>
                      {t("extensions.consent.actionAt", {
                        label: localized(action.label, language),
                        place: t(PLACE_LABEL[action.on]),
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {error && (
              <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {t("extensions.consent.failed", { error })}
              </p>
            )}
          </div>
        </SheetContent>
      )}
    </Sheet>
  );
}
