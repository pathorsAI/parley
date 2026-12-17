import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useI18n } from "../i18n";
import { isMeetingActive, useLiveStore } from "../lib/store";
import { dismissUpdateRequired, useUpdateRequired } from "../lib/cloud/updateRequired";
import { hasSigningKey } from "../lib/cloud/signature";
import { forceUpdate } from "../lib/update";
import { log } from "../lib/log";
import { Button } from "@/components/ui/button";

/** What the dialog says under its text after the button ran: the install
 *  finished but the relaunch did not, or nothing worked. */
export type UpdateRequiredNotice = "reopen" | "error" | null;

export interface UpdateRequiredViewProps {
  /** Offer "Later": only a build without a signing key, which can still run on
   *  the user's own keys. */
  canDismiss: boolean;
  busy: boolean;
  /** Download progress while busy, once the size is known. */
  pct: number | null;
  notice: UpdateRequiredNotice;
  onUpdate: () => void;
  onLater: () => void;
}

/**
 * The "update required" modal itself. It says only that this version must be
 * updated: never why. No close button, and the backdrop and Escape do nothing;
 * the only way out without updating is "Later", when offered.
 */
export function UpdateRequiredView({ canDismiss, busy, pct, notice, onUpdate, onLater }: Readonly<UpdateRequiredViewProps>) {
  const { t } = useI18n();
  const progress = pct === null ? t("update.updating") : t("update.downloadingPct", { pct });
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="update-required-title"
        aria-describedby="update-required-body"
        className="relative w-full max-w-sm rounded-xl border bg-background p-4 shadow-xl"
      >
        <h2 id="update-required-title" className="text-sm font-semibold text-foreground">
          {t("updateRequired.title")}
        </h2>
        <p id="update-required-body" className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {t("updateRequired.body")}
        </p>
        {notice && (
          <p role="alert" className="mt-2 text-xs leading-relaxed text-destructive">
            {t(notice === "reopen" ? "update.reopen" : "update.failed")}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          {canDismiss && (
            <Button variant="outline" size="sm" className="h-8" disabled={busy} onClick={onLater}>
              {t("updateRequired.later")}
            </Button>
          )}
          <Button size="sm" className="h-8" disabled={busy} onClick={onUpdate} autoFocus>
            {busy && <Loader2 className="animate-spin" />}
            {busy ? progress : t("updateRequired.update")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Whether "Later" is offered: false until the signing-key answer arrives,
 *  so an official build never flashes a way out. */
function useCanDismiss(): boolean {
  const [canDismiss, setCanDismiss] = useState(false);
  useEffect(() => {
    let live = true;
    hasSigningKey().then((has) => {
      if (live) setCanDismiss(!has);
    });
    return () => {
      live = false;
    };
  }, []);
  return canDismiss;
}

/**
 * The button's work: update in place, else open the download page
 * (lib/update `forceUpdate`). Resolves to what to show under the text, null
 * when nothing needs saying (relaunching, or the browser opened). Never throws.
 */
export async function runForceUpdate(onPct: (pct: number) => void): Promise<UpdateRequiredNotice> {
  try {
    const result = await forceUpdate(onPct);
    return result === "reopen" || result === "error" ? result : null;
  } catch (error) {
    log.warn("update-required: update failed", { error: String(error) });
    return "error";
  }
}

function UpdateRequiredPrompt() {
  const canDismiss = useCanDismiss();
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState<number | null>(null);
  const [notice, setNotice] = useState<UpdateRequiredNotice>(null);

  const update = useCallback(() => {
    setBusy(true);
    setPct(null);
    setNotice(null);
    runForceUpdate(setPct)
      .then(setNotice)
      .finally(() => setBusy(false));
  }, []);

  return (
    <UpdateRequiredView
      canDismiss={canDismiss}
      busy={busy}
      pct={pct}
      notice={notice}
      onUpdate={update}
      onLater={dismissUpdateRequired}
    />
  );
}

/**
 * Main window only. Held back while a meeting records or is being saved, so
 * the dialog never sits between the user and Stop, and the update's relaunch
 * can never cut a recording short; it opens the moment the save is done.
 */
export function UpdateRequiredDialog() {
  const open = useUpdateRequired((s) => s.required && !s.dismissed);
  const meetingBusy = useLiveStore((s) => isMeetingActive(s.meetingStatus) || s.isFinalizingMeeting);
  if (!open || meetingBusy) return null;
  return <UpdateRequiredPrompt />;
}
