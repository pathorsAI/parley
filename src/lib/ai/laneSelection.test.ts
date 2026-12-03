import { describe, expect, it } from "vitest";
import type { Settings } from "../types";
import { DEFAULT_SETTINGS } from "../store/defaults";
import { LLM_LANES, normalizeLaneSelections } from "./laneSelection";
import { PROVIDERS } from "./providers";

const normalize = (settings: Settings, signedIn = false) =>
  normalizeLaneSelections(settings, DEFAULT_SETTINGS.llmProviders, { cloudEnabled: true, signedIn });

describe("normalizeLaneSelections", () => {
  it("moves a live Qwen selection to the first allowed provider with a saved key", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      llmProviders: { realtime: "qwen", deep: "qwen" } as const,
      qwenApiKey: "qwen-key",
      anthropicApiKey: "claude-key",
      openaiApiKey: "openai-key",
      customBaseUrl: "http://localhost:8000/v1",
      customApiKey: "custom-key",
    };

    const result = normalize(settings, true);

    expect(result).toEqual({ ...settings, llmProviders: { realtime: "anthropic", deep: "qwen" } });
    expect(result.models).toBe(settings.models);
    expect(settings.llmProviders.realtime).toBe("qwen");
  });

  it("uses the lane default when there is no compatible key", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      llmProviders: { realtime: "qwen", deep: "qwen" } as const,
      anthropicApiKey: " ",
      kimiApiKey: "kimi-key",
    };
    expect(normalize(settings).llmProviders).toEqual({
      realtime: DEFAULT_SETTINGS.llmProviders.realtime,
      deep: "qwen",
    });
  });

  it("resets only the active incompatible model entries", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      llmProviders: { realtime: "openai", deep: "anthropic" } as const,
      models: {
        ...DEFAULT_SETTINGS.models,
        openai: { realtime: "gpt-5.5", deep: "gpt-4.1" },
        anthropic: { realtime: "claude-haiku-4-5", deep: "claude-haiku-4-5" },
        kimi: { realtime: "legacy", deep: "legacy" },
      },
    };

    const result = normalize(settings);
    expect(result).toEqual({
      ...settings,
      models: {
        ...settings.models,
        openai: { realtime: "gpt-4.1-mini", deep: "gpt-4.1" },
        anthropic: { realtime: "claude-haiku-4-5", deep: "claude-opus-4-8" },
      },
    });
    expect(normalize(result)).toBe(result);
  });

  it("keeps a signed-in hosted selection and a custom model ID", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      llmProviders: { realtime: "parley", deep: "custom" } as const,
      models: { ...DEFAULT_SETTINGS.models, custom: { realtime: "", deep: "operator/model" } },
    };
    expect(normalize(settings, true)).toBe(settings);
    expect(normalize(settings).llmProviders.realtime).toBe(DEFAULT_SETTINGS.llmProviders.realtime);
  });

  it("has valid defaults for every offered curated lane", () => {
    for (const provider of PROVIDERS) {
      for (const lane of LLM_LANES) {
        const models = provider.laneModels[lane];
        if (models?.length) expect(models).toContain(provider.defaults[lane]);
      }
    }
  });
});
