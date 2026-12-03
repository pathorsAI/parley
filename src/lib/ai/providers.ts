import type { LlmProvider, LlmWorkload, ProviderModels } from "../types";

/**
 * Single source of truth for LLM providers. Adding a new provider is one entry
 * here — model resolution (provider.ts), key checks (settings.ts), and the
 * Settings UI all derive from this registry. Kept dependency-free (types only)
 * so it can be imported into light bundles like the Settings window.
 */
export interface ProviderInfo {
  id: LlmProvider;
  label: string;
  /** Brand icon in /public/providers. */
  icon: string;
  /** How to talk to it: native Anthropic SDK vs an OpenAI-compatible endpoint. */
  kind: "anthropic" | "openai-compatible";
  /**
   * Base URL for openai-compatible providers. Absent for "custom", whose URL the
   * user types in Settings (`Settings.customBaseUrl`) — see
   * {@link userSuppliedBaseUrl}.
   */
  baseURL?: string;
  /** Which Settings field holds this provider's API key. */
  apiKeyField:
    | "anthropicApiKey"
    | "openaiApiKey"
    | "geminiApiKey"
    | "groqApiKey"
    | "qwenApiKey"
    | "kimiApiKey"
    | "ollamaApiKey"
    | "openrouterApiKey"
    | "parleyApiKey"
    | "customApiKey";
  keyPlaceholder: string;
  /** False for providers that run locally without an API key (Ollama, custom). */
  requiresKey?: boolean;
  /**
   * Hosted on a Parley account (the signed-in cloud session is the
   * credential): only offered in the cloud build when signed in, and spends
   * the hosted allowance.
   */
  requiresAccount?: boolean;
  /**
   * True when `baseURL` is NOT fixed by this registry and must be read from
   * Settings instead (the "custom" provider). Such a provider is only usable
   * once the user has supplied both a URL and a model id.
   */
  userSuppliedBaseUrl?: boolean;
  /**
   * Send `response_format: { type: "json_schema", strict }` (OpenAI structured
   * outputs — the schema is ENFORCED) instead of `json_object` (valid JSON only,
   * schema not transmitted). Enable for endpoints that accept the OpenAI
   * json_schema shape; leave off for Ollama (its /v1 ignores/rejects it).
   */
  supportsStructuredOutputs?: boolean;
  /** Missing lanes are unavailable. Custom uses an empty list for free text. */
  laneModels: Partial<Record<LlmWorkload, readonly string[]>>;
  defaults: ProviderModels;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic",
    label: "Claude",
    icon: "/providers/anthropic.png",
    kind: "anthropic",
    apiKeyField: "anthropicApiKey",
    keyPlaceholder: "sk-ant-…",
    laneModels: {
      realtime: ["claude-haiku-4-5"],
      deep: ["claude-opus-5", "claude-opus-4-8", "claude-sonnet-4-6"],
    },
    defaults: { realtime: "claude-haiku-4-5", deep: "claude-opus-4-8" },
  },
  {
    id: "openai",
    label: "OpenAI",
    icon: "/providers/openai.png",
    kind: "openai-compatible",
    baseURL: "https://api.openai.com/v1",
    apiKeyField: "openaiApiKey",
    keyPlaceholder: "sk-…",
    supportsStructuredOutputs: true,
    laneModels: {
      realtime: ["gpt-4.1-mini"],
      deep: ["gpt-5.5", "gpt-4.1"],
    },
    defaults: { realtime: "gpt-4.1-mini", deep: "gpt-5.5" },
  },
  {
    id: "gemini",
    label: "Gemini",
    icon: "/providers/gemini.png",
    kind: "openai-compatible",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    apiKeyField: "geminiApiKey",
    keyPlaceholder: "AIza…",
    supportsStructuredOutputs: true,
    laneModels: {
      realtime: ["gemini-2.5-flash"],
      deep: ["gemini-2.5-pro"],
    },
    defaults: { realtime: "gemini-2.5-flash", deep: "gemini-2.5-pro" },
  },
  {
    id: "groq",
    label: "Groq",
    icon: "/providers/groq.png",
    kind: "openai-compatible",
    baseURL: "https://api.groq.com/openai/v1",
    apiKeyField: "groqApiKey",
    keyPlaceholder: "gsk_…",
    supportsStructuredOutputs: true,
    laneModels: {
      realtime: ["openai/gpt-oss-20b", "meta-llama/llama-4-maverick-17b-128e-instruct"],
      deep: ["openai/gpt-oss-120b"],
    },
    defaults: { realtime: "openai/gpt-oss-20b", deep: "openai/gpt-oss-120b" },
  },
  {
    id: "qwen",
    label: "Qwen",
    icon: "/providers/qwen.png",
    kind: "openai-compatible",
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    apiKeyField: "qwenApiKey",
    keyPlaceholder: "sk-…",
    laneModels: {
      deep: ["qwen-max", "qwen3-235b-a22b"],
    },
    defaults: { realtime: "qwen-plus", deep: "qwen-max" },
  },
  {
    id: "kimi",
    label: "Kimi",
    icon: "/providers/kimi.png",
    kind: "openai-compatible",
    baseURL: "https://api.moonshot.ai/v1",
    apiKeyField: "kimiApiKey",
    keyPlaceholder: "sk-…",
    laneModels: {
      deep: ["kimi-k2-thinking", "kimi-k2-0905-preview"],
    },
    defaults: { realtime: "kimi-k2-turbo-preview", deep: "kimi-k2-thinking" },
  },
  {
    id: "ollama",
    label: "Ollama",
    icon: "/providers/ollama.png",
    kind: "openai-compatible",
    baseURL: "http://localhost:11434/v1",
    apiKeyField: "ollamaApiKey",
    keyPlaceholder: "",
    requiresKey: false,
    laneModels: {
      realtime: ["llama3.2", "qwen3", "gpt-oss:20b"],
      deep: ["qwen3", "llama3.2", "gpt-oss:20b"],
    },
    defaults: { realtime: "llama3.2", deep: "qwen3" },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    icon: "/providers/openrouter.png",
    kind: "openai-compatible",
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyField: "openrouterApiKey",
    keyPlaceholder: "sk-or-…",
    supportsStructuredOutputs: true,
    laneModels: {
      realtime: ["anthropic/claude-haiku-4.5"],
      deep: [
        "openai/gpt-5.5",
        "anthropic/claude-opus-4.8",
        "anthropic/claude-sonnet-4.6",
        "z-ai/glm-5.2",
        "moonshotai/kimi-k2-thinking",
        "openai/gpt-oss-120b",
      ],
    },
    defaults: { realtime: "anthropic/claude-haiku-4.5", deep: "openai/gpt-5.5" },
  },
  {
    id: "parley",
    label: "Parley",
    // Parley's own brand mark — the hosted service is Parley's, so it must read
    // as Parley, not as the upstream backend (Groq) it happens to route to.
    icon: "/providers/parley.svg",
    kind: "openai-compatible",
    // Literal so this registry stays dependency-free; provider.ts overrides the
    // baseURL with the live CLOUD_URL at model-build time.
    baseURL: "https://api.parley.tw/v1",
    apiKeyField: "parleyApiKey",
    keyPlaceholder: "",
    requiresKey: false,
    requiresAccount: true,
    // Mirror Groq (the hosted backend) — it accepts the OpenAI json_schema shape.
    supportsStructuredOutputs: true,
    laneModels: {
      realtime: ["parley-fast"],
      deep: ["parley-smart"],
    },
    defaults: { realtime: "parley-fast", deep: "parley-smart" },
  },
  {
    id: "custom",
    label: "Custom",
    // Neutral glyph — this is not a vendor, so it must not look like one.
    icon: "/providers/custom.svg",
    kind: "openai-compatible",
    // Deliberately no baseURL: the user supplies it (Settings.customBaseUrl),
    // and provider.ts reads it from there. `userSuppliedBaseUrl` is the flag the
    // rest of the app checks instead of hard-coding the id.
    userSuppliedBaseUrl: true,
    apiKeyField: "customApiKey",
    keyPlaceholder: "",
    // Plenty of self-hosted servers (vLLM, LM Studio, a plain llama.cpp server)
    // accept no key at all, so a missing key must not block the provider. The
    // base URL + model id are the real requirements — see
    // `missingProviderRequirement`.
    requiresKey: false,
    // json_object is the safe default: an unknown gateway may accept
    // `response_format: json_schema` in the request and then ignore it, which
    // looks like a schema failure rather than an unsupported feature. There is
    // deliberately no toggle — a wrong setting here fails in a confusing way.
    supportsStructuredOutputs: false,
    laneModels: {
      realtime: [],
      deep: [],
    },
    defaults: { realtime: "", deep: "" },
  },
];

export const PROVIDER_BY_ID = Object.fromEntries(PROVIDERS.map((p) => [p.id, p])) as Record<
  LlmProvider,
  ProviderInfo
>;

/** Default per-provider model map, derived from the registry. */
export const DEFAULT_MODELS = Object.fromEntries(
  PROVIDERS.map((p) => [p.id, p.defaults])
) as Record<LlmProvider, ProviderModels>;

/** Heuristic: does this model id support a `reasoning_effort` control? */
export function isReasoningModel(modelId: string): boolean {
  return /gpt-oss|(^|\/)o[1-4]\b|o3|o4-mini|deepseek-r|reason|qwq/i.test(modelId);
}

/**
 * A base URL as it should be handed to the OpenAI-compatible client: trimmed,
 * without trailing slashes. Deliberately does NOT append `/v1` — vLLM, LM
 * Studio and LiteLLM all serve it, but private gateways routinely mount the
 * OpenAI surface somewhere else, and silently rewriting the URL a user typed
 * turns a 404 into a mystery. The Settings placeholder shows an example with `/v1`.
 */
export function normalizeBaseUrl(raw: string): string {
  // A loop rather than `/\/+$/`: a quantifier anchored at the end is the
  // textbook super-linear regex, and this runs on user-typed input.
  let out = raw.trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/**
 * Parse a user-typed base URL, accepting only http(s). Returns null for blank,
 * malformed, or non-HTTP input — which is what the readiness gate treats as
 * "not configured yet".
 */
export function parseHttpUrl(raw: string): URL | null {
  const normalized = normalizeBaseUrl(raw);
  if (!normalized) return null;
  try {
    const url = new URL(normalized);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
