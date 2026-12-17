import { create } from "zustand";
import { log } from "../log";

/**
 * App-wide "this build must be updated" state. Set once Parley Cloud answers
 * `426 {"error":"app_update_required"}` to any request (REST and hosted chat
 * through ./signature `fetchSigned`) or refuses the live transcription
 * handshake with a 426 (the backend's `update-required` session code). The
 * main window shows UpdateRequiredDialog while it is set.
 *
 * Only Parley Cloud responses ever get here: callers check the URL first, so a
 * bring-your-own-key vendor's 426 means nothing to this module.
 */

/** The cloud's `error` when it no longer accepts this build. */
export const UPDATE_REQUIRED_ERROR = "app_update_required";

/** The `meeting://error` / `voicetyping://error` code for the same refusal on
 *  the STT handshake (src-tauri/src/transcription/error.rs `UpdateRequired`). */
export const UPDATE_REQUIRED_CODE = "update-required";

interface UpdateRequiredState {
  /** The cloud refused this build; stays set for the rest of the app run. */
  required: boolean;
  /** The user chose "Later" (only offered to builds without a signing key). */
  dismissed: boolean;
}

export const useUpdateRequired = create<UpdateRequiredState>(() => ({ required: false, dismissed: false }));

/** Record that the cloud no longer accepts this build. Idempotent. */
export function markUpdateRequired(source: string): void {
  if (useUpdateRequired.getState().required) return;
  log.warn("cloud: this build must be updated", { source });
  useUpdateRequired.setState({ required: true });
}

/** Close the dialog for this app run. */
export function dismissUpdateRequired(): void {
  useUpdateRequired.setState({ dismissed: true });
}

/** Whether `res` is the cloud's "update required" answer. Never throws and
 *  never consumes `res` (reads a clone). */
export async function isUpdateRequiredResponse(res: Response): Promise<boolean> {
  if (res.status !== 426) return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown };
    return body.error === UPDATE_REQUIRED_ERROR;
  } catch {
    return false;
  }
}

/** Mark the state when `res`, a Parley Cloud response, says update required. */
export async function noteCloudResponse(res: Response, source: string): Promise<void> {
  if (await isUpdateRequiredResponse(res)) markUpdateRequired(source);
}
