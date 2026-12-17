import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";
import { isTauri } from "./tauriEvents";
import { useStore } from "./store";
import { translate, type TranslationKey } from "../i18n/messages";
import { log } from "./log";
import * as ipc from "./ipc/commands";

/**
 * In-app auto-updater. Checks the GitHub releases endpoint (see
 * tauri.conf.json `plugins.updater`) for a newer SIGNED build and surfaces it as
 * a Sonner toast with an "update & restart" action — only on the user's click
 * does it download, verify, install, and relaunch. Never updates mid-meeting.
 *
 * NOTE: `check`, `relaunch` and `invoke` are imported STATICALLY (not
 * dynamically). A dynamic import of `relaunch` AFTER downloadAndInstall would try
 * to fetch its JS chunk from the app bundle that the install just replaced on
 * disk — the import then rejects and the app never restarts. Loading them at
 * startup avoids touching the swapped bundle. They're side-effect-free in the
 * browser (guarded by isTauri before any call), so this is safe in plain web dev
 * too.
 */

const TOAST_ID = "app-update";

// The live Update handle (carries downloadAndInstall); not serializable.
let pending: Update | null = null;

/** Translate with the current UI language (this module isn't a React component). */
function t(key: TranslationKey, vars?: Record<string, string | number>): string {
  return translate(useStore.getState().settings.language, key, vars);
}

/**
 * Check for an update. On a hit, prompt with a persistent toast carrying the
 * "update & restart" action. `silent` quiets the "up to date" log for the
 * automatic launch check (vs. the manual Settings button). No-op outside Tauri.
 */
export async function checkForUpdate(opts?: { silent?: boolean }): Promise<{ version: string; body: string } | null> {
  if (!isTauri()) return null;
  try {
    const update = await check();
    if (update) {
      pending = update;
      log.info("update: available", { version: update.version });
      toast(t("update.available", { version: update.version }), {
        id: TOAST_ID,
        duration: Infinity,
        action: { label: t("update.restart"), onClick: () => void runUpdate() },
      });
      return { version: update.version, body: update.body ?? "" };
    }
    if (!opts?.silent) log.info("update: up to date");
    return null;
  } catch (e) {
    // Network down / no release / endpoint hiccup — non-fatal, just don't prompt.
    log.warn("update: check failed", { error: String(e) });
    return null;
  }
}

/**
 * The downloadAndInstall progress callback: reports the whole-number percent
 * downloaded to `onPct` once the size is known.
 */
function progressReporter(onPct: (pct: number) => void): (e: DownloadEvent) => void {
  let total = 0;
  let got = 0;
  return (e) => {
    if (e.event === "Started") total = e.data.contentLength ?? 0;
    else if (e.event === "Progress") {
      got += e.data.chunkLength;
      if (total > 0) onPct(Math.min(100, Math.round((got / total) * 100)));
    } else if (e.event === "Finished") {
      // "Finished" is the end of the DOWNLOAD. The signature is verified and
      // the bundle installed only after this, so don't call it installed yet.
      log.info("update: download finished, verifying + installing");
    }
  };
}

/**
 * Download + verify + install `update` (progress to `onPct`), then relaunch.
 * Rejects when nothing was installed; resolves false when the install finished
 * but the relaunch failed (the caller tells the user to reopen).
 */
async function installAndRelaunch(update: Update, onPct: (pct: number) => void): Promise<boolean> {
  log.info("update: downloading + installing", { version: update.version });
  // The relaunch inherits this process's argv, so a Parley started by the
  // login item would come back with `--autostart` and keep its window hidden
  // — right after the user clicked "Update & restart". This one-shot marker
  // tells the next launch to show the window anyway (src-tauri/src/autostart.rs).
  // Written BEFORE downloadAndInstall: on Windows the install exits the
  // process from inside that call, so relaunch() below never runs there.
  // Best effort — a missing marker costs a hidden window, not the update.
  await ipc.markShowOnNextLaunch().catch((error: unknown) => {
    log.warn("update: could not mark the next launch to show the window", { error: String(error) });
  });
  try {
    await update.downloadAndInstall(progressReporter(onPct));
  } catch (e) {
    // downloadAndInstall failed (network, or "The signature verification
    // failed" when the feed's signature doesn't match the file it points
    // at). NOTHING was installed: drop the show-on-next-launch marker
    // (nothing will relaunch).
    ipc.clearShowOnNextLaunch().catch(() => {});
    log.warn("update: install failed", { version: update.version, error: String(e) });
    throw e;
  }
  log.info("update: relaunching into the new version");
  try {
    await relaunch(); // never returns on success
    return true;
  } catch (e) {
    // Install finished but the auto-relaunch failed (e.g. App Translocation) —
    // the new version IS staged. The marker stays: the manual reopen shows
    // the window anyway.
    log.warn("update: relaunch failed", { error: String(e) });
    return false;
  }
}

/** Download + verify + install the pending update (with progress), then relaunch. */
async function runUpdate(): Promise<void> {
  const update = pending;
  if (!update) return;
  toast.loading(t("update.updating"), { id: TOAST_ID, duration: Infinity });
  let relaunched: boolean;
  try {
    relaunched = await installAndRelaunch(update, (pct) =>
      toast.loading(t("update.downloadingPct", { pct }), { id: TOAST_ID, duration: Infinity }),
    );
  } catch {
    // Nothing was installed, so telling the user to reopen would just land
    // them back on the old version and the same prompt. Offer a retry.
    toast.error(t("update.failed"), {
      id: TOAST_ID,
      duration: Infinity,
      action: {
        label: t("update.retry"),
        onClick: () => {
          runUpdate().catch((error: unknown) => log.warn("update: retry failed", { error: String(error) }));
        },
      },
    });
    return;
  }
  // Installed, but the relaunch failed — tell the user to reopen rather than
  // fail silently.
  if (!relaunched) toast.error(t("update.reopen"), { id: TOAST_ID, duration: Infinity });
}

/**
 * What {@link updateNow} ended with when the app did not relaunch:
 * "none" (no newer build on the feed, or no updater here — not inside Tauri,
 * a check that failed), "failed" (found but not installed), "reopen"
 * (installed, the relaunch failed), "relaunched" (the relaunch was asked for
 * and did not fail; in the app it never returns).
 */
export type UpdateNowResult = "none" | "failed" | "reopen" | "relaunched";

/**
 * Check, download, install and relaunch right away — the "update required"
 * dialog's button. Progress goes to `onPct`. Resolves only when the app did
 * not relaunch; never throws.
 */
export async function updateNow(onPct: (pct: number) => void): Promise<UpdateNowResult> {
  if (!isTauri()) return "none";
  let update: Update | null;
  try {
    update = await check();
  } catch (e) {
    log.warn("update: check failed", { error: String(e) });
    return "none";
  }
  if (!update) return "none";
  try {
    return (await installAndRelaunch(update, onPct)) ? "relaunched" : "reopen";
  } catch {
    return "failed";
  }
}

/** Where a build the updater cannot update sends the user for a new one. */
export const DOWNLOAD_URL = "https://parley.tw";

/** Open {@link DOWNLOAD_URL} in the browser. Rejects when it could not. */
async function openDownloadPage(): Promise<void> {
  if (isTauri()) {
    await openUrl(DOWNLOAD_URL);
    return;
  }
  if (!window.open(DOWNLOAD_URL, "_blank", "noopener,noreferrer")) throw new Error("popup blocked");
}

/**
 * How {@link forceUpdate} ended when the app did not relaunch: "opened" (the
 * download page is open in the browser), "reopen" (installed, the relaunch
 * failed), "error" (neither the updater nor the browser worked), "relaunched"
 * (see {@link UpdateNowResult}).
 */
export type ForceUpdateResult = "opened" | "reopen" | "error" | "relaunched";

/**
 * The "update required" dialog's button: update in place through the updater
 * ({@link updateNow}); when there is nothing to install or the install fails,
 * open the download page instead. Never throws.
 */
export async function forceUpdate(onPct: (pct: number) => void): Promise<ForceUpdateResult> {
  const result = await updateNow(onPct);
  if (result === "reopen" || result === "relaunched") return result;
  try {
    await openDownloadPage();
    return "opened";
  } catch (e) {
    log.warn("update: could not open the download page", { error: String(e) });
    return "error";
  }
}
