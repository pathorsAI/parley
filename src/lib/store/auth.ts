// The Parley Cloud sign-in (persisted with the settings).

import { normalizeLaneSelections } from "../ai/laneSelection";
import { CLOUD_ENABLED } from "../flags";
import type { CloudAuth } from "../cloud/types";
import { FALLBACK_STT_PROVIDER, sttRequiresAccount } from "../transcription/registry";
import { DEFAULT_SETTINGS } from "./defaults";
import type { SliceCreator } from "./types";

export interface AuthSlice {
  /** Parley Cloud sign-in (Google). Persisted so you stay signed in. null = signed out. */
  cloudAuth: CloudAuth | null;
  setCloudAuth: (auth: CloudAuth | null) => void;
}

export const createAuthSlice: SliceCreator<AuthSlice> = (set) => ({
  cloudAuth: null,

  setCloudAuth: (cloudAuth) =>
    set((s) => {
      if (cloudAuth) return { cloudAuth };
      // Hosted providers lose their credential when the session ends.
      let settings = normalizeLaneSelections(s.settings, DEFAULT_SETTINGS.llmProviders, {
        cloudEnabled: CLOUD_ENABLED,
        signedIn: false,
      });
      if (sttRequiresAccount(settings.transcriptionProvider)) {
        settings = { ...settings, transcriptionProvider: FALLBACK_STT_PROVIDER };
      }
      return { cloudAuth, settings };
    }),
});
