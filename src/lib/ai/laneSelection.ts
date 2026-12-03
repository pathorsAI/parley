import type { Settings } from "../types";
import { isProviderListed, type ProviderListingContext } from "../providerListing";
import { PROVIDERS, PROVIDER_BY_ID } from "./providers";

export const LLM_LANES = ["realtime", "deep"] as const;

/** Normalize the active selections while leaving inactive models and credentials intact. */
export function normalizeLaneSelections(
  settings: Settings,
  defaults: Settings["llmProviders"],
  listing: ProviderListingContext,
): Settings {
  let { llmProviders, models } = settings;

  for (const lane of LLM_LANES) {
    const saved = PROVIDER_BY_ID[llmProviders[lane]];
    const provider = saved?.laneModels[lane] && isProviderListed(saved, listing)
      ? saved
      : PROVIDERS.find((p) =>
          p.laneModels[lane] && !p.requiresAccount && settings[p.apiKeyField]?.trim()
        ) ?? PROVIDER_BY_ID[defaults[lane]];

    if (provider.id !== llmProviders[lane]) {
      llmProviders = { ...llmProviders, [lane]: provider.id };
    }

    const allowedModels = provider.laneModels[lane];
    const selectedModel = models[provider.id]?.[lane];
    if (allowedModels?.length && (selectedModel === undefined || !allowedModels.includes(selectedModel))) {
      models = {
        ...models,
        [provider.id]: { ...models[provider.id], [lane]: provider.defaults[lane] },
      };
    }
  }

  return llmProviders === settings.llmProviders && models === settings.models
    ? settings
    : { ...settings, llmProviders, models };
}
