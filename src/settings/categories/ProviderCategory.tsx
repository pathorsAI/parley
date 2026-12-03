import { useId, useState } from "react";
import { Loader2, PlugZap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PROVIDERS, PROVIDER_BY_ID, isReasoningModel } from "../../lib/ai/providers";
import { LLM_LANES } from "../../lib/ai/laneSelection";
import { missingProviderRequirement } from "../../lib/ai/settings";
import { runConnectionTest, type ConnectionTestResult } from "../../lib/ai/connectionTest";
import { isProviderListed } from "../../lib/providerListing";
import type { LlmProvider, LlmWorkload, ReasoningEffort, Settings } from "../../lib/types";
import { useI18n } from "../../i18n";
import { Field, Section } from "../fields";
import type { Patch, ProviderListing, SettingsPanelProps } from "./types";

export function ProviderCategory({
  settings,
  patch,
  listing,
}: Readonly<SettingsPanelProps & { listing: ProviderListing }>) {
  const { t } = useI18n();
  const fieldId = useId();
  return (
    <Section title={t("settings.provider.title")}>
      {LLM_LANES.map((lane) => {
        const provider = settings.llmProviders[lane];
        const info = PROVIDER_BY_ID[provider];
        const options = info.laneModels[lane] ?? [];
        const showKey = info.requiresKey !== false;
        const model = settings.models[provider][lane];
        const showReasoning = info.kind === "openai-compatible" && isReasoningModel(model);
        const canSelectModel = options.length > 1;
        const showModel = canSelectModel || showReasoning;
        return (
          <div key={lane} className="flex flex-col gap-3">
            <Field label={t(`settings.provider.workload.${lane}`)} htmlFor={`${fieldId}-${lane}`}>
              <Select
                value={provider}
                onValueChange={(value) =>
                  patch({ llmProviders: { ...settings.llmProviders, [lane]: value as LlmProvider } })
                }
              >
                <SelectTrigger id={`${fieldId}-${lane}`} className="w-full max-w-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDERS.filter((p) => p.laneModels[lane] && isProviderListed(p, listing)).map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      <span className="flex items-center gap-2">
                        <img src={p.icon} alt="" className="size-4 rounded-sm" />
                        {p.userSuppliedBaseUrl ? t("settings.provider.customProvider") : p.label}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {info.userSuppliedBaseUrl && (
              <div className="flex flex-col gap-3 pl-4">
                <CustomEndpointFields workload={lane} settings={settings} patch={patch} />
              </div>
            )}
            {!info.userSuppliedBaseUrl && (showKey || showModel) && (
              <div className="flex flex-col gap-3 pl-4">
                {showKey && (
                  <Field label={t("settings.provider.apiKey", { provider: info.label })} htmlFor={`${fieldId}-${lane}-key`}>
                    <PasswordInput
                      id={`${fieldId}-${lane}-key`}
                      autoComplete="off"
                      placeholder={info.keyPlaceholder}
                      className="max-w-sm"
                      value={settings[info.apiKeyField]}
                      onChange={(e) => patch({ [info.apiKeyField]: e.target.value })}
                    />
                  </Field>
                )}
                {showModel && (
                  <Field
                    label={t("settings.provider.model")}
                    htmlFor={canSelectModel ? `${fieldId}-${lane}-model` : undefined}
                  >
                    {canSelectModel ? (
                      <Select
                        value={model}
                        onValueChange={(value) => patchModel(patch, settings, provider, lane, value)}
                      >
                        <SelectTrigger id={`${fieldId}-${lane}-model`} className="w-full max-w-sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {options.map((option) => (
                            <SelectItem key={option} value={option}>{option}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="min-h-7 break-all py-1.5 text-xs">{model}</span>
                    )}
                    {showReasoning && (
                      <ReasoningEffortSelect
                        label={t("settings.provider.reasoning")}
                        value={settings.reasoningEffort[lane]}
                        onChange={(value) => patch({ reasoningEffort: { ...settings.reasoningEffort, [lane]: value } })}
                      />
                    )}
                  </Field>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Section>
  );
}

function patchModel(
  patch: Patch,
  settings: Settings,
  provider: LlmProvider,
  workload: LlmWorkload,
  value: string,
) {
  patch({ models: { ...settings.models, [provider]: { ...settings.models[provider], [workload]: value } } });
}

/**
 * Settings for a provider whose endpoint the user supplies (the "custom"
 * OpenAI-compatible provider): base URL, optional key, free-text model id, and
 * a one-shot connection test.
 *
 * The test matters more than it looks. Pointing Parley at a self-hosted model
 * means getting a URL, an optional key and a model id all right at once, and
 * every one of them fails the same way at runtime (`AI_APICallError`) — during
 * a meeting, which is the worst possible moment to debug a URL. One throwaway
 * completion here answers "does this work" before the meeting starts.
 *
 * Base URL and key are shared by both lanes (one endpoint, one credential), so
 * editing them under either lane changes the other. The model id is
 * per-lane, like every other provider.
 */
function CustomEndpointFields({
  workload,
  settings,
  patch,
}: Readonly<{
  workload: LlmWorkload;
  settings: Settings;
  patch: Patch;
}>) {
  const { t } = useI18n();
  const provider = settings.llmProviders[workload];
  const fieldId = useId();
  const [probing, setProbing] = useState(false);
  const [outcome, setOutcome] = useState<ConnectionTestResult | null>(null);
  const missing = missingProviderRequirement(settings, workload);

  async function probe() {
    setProbing(true);
    setOutcome(null);
    try {
      setOutcome(await runConnectionTest(settings, workload));
    } finally {
      setProbing(false);
    }
  }

  return (
    <>
      <Field label={t("settings.provider.baseUrl")} htmlFor={`${fieldId}-url`}>
        <Input
          id={`${fieldId}-url`}
          value={settings.customBaseUrl}
          onChange={(e) => {
            setOutcome(null);
            patch({ customBaseUrl: e.target.value });
          }}
          placeholder="http://localhost:8000/v1"
          className="max-w-sm font-mono text-xs"
          spellCheck={false}
          autoComplete="off"
        />
      </Field>
      <Field label={t("settings.provider.apiKey", { provider: t("settings.provider.customProvider") })} htmlFor={`${fieldId}-key`}>
        <PasswordInput
          id={`${fieldId}-key`}
          autoComplete="off"
          placeholder={t("settings.provider.apiKeyOptional")}
          className="max-w-sm"
          value={settings.customApiKey}
          onChange={(e) => {
            setOutcome(null);
            patch({ customApiKey: e.target.value });
          }}
        />
      </Field>
      <Field label={t("settings.provider.model")} htmlFor={`${fieldId}-model`}>
        <Input
          id={`${fieldId}-model`}
          value={settings.models[provider][workload]}
          onChange={(e) => {
            setOutcome(null);
            patchModel(patch, settings, provider, workload, e.target.value);
          }}
          placeholder={t("settings.provider.serverModelPlaceholder")}
          className="max-w-sm font-mono text-xs"
          spellCheck={false}
          autoComplete="off"
        />
        {isReasoningModel(settings.models[provider][workload]) && (
          <ReasoningEffortSelect
            label={t("settings.provider.reasoning")}
            value={settings.reasoningEffort[workload]}
            onChange={(value) => patch({ reasoningEffort: { ...settings.reasoningEffort, [workload]: value } })}
          />
        )}
      </Field>
      <div className="flex flex-col gap-1.5">
        <Button
          variant="outline"
          size="sm"
          className="h-8 w-fit text-xs"
          disabled={probing || missing !== null}
          onClick={probe}
        >
          {probing ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}
          {probing ? t("settings.provider.test.running") : t("settings.provider.test.run")}
        </Button>
        {missing !== null && (
          <p className="text-[11px] text-muted-foreground">{t("settings.provider.test.needsConfig")}</p>
        )}
        {outcome?.ok && (
          <p className="text-[11px] text-success-foreground">
            {t("settings.provider.test.ok", {
              model: outcome.model,
              ms: String(outcome.ms),
            })}
          </p>
        )}
        {outcome && !outcome.ok && (
          <p className="max-w-md text-[11px] leading-relaxed text-destructive">
            {t(outcome.error.key, outcome.error.vars)}
          </p>
        )}
      </div>
    </>
  );
}

function ReasoningEffortSelect({
  label,
  value,
  onChange,
}: Readonly<{
  label: string;
  value: ReasoningEffort;
  onChange: (value: ReasoningEffort) => void;
}>) {
  const { t } = useI18n();
  const fieldId = useId();

  return (
    <div className="mt-2 flex max-w-sm items-center gap-2">
      <label htmlFor={fieldId} className="min-w-28 text-[11px] text-muted-foreground">{label}</label>
      <Select value={value} onValueChange={(v) => onChange(v as ReasoningEffort)}>
        <SelectTrigger id={fieldId} className="h-7 flex-1 text-[11px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="low">{t("settings.provider.low")}</SelectItem>
          <SelectItem value="medium">{t("settings.provider.medium")}</SelectItem>
          <SelectItem value="high">{t("settings.provider.high")}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
