import { AlertTriangle, RefreshCw, Settings, X } from "lucide-react";
import { useStore } from "../lib/store";
import { missingProviderRequirement, type ProviderRequirement } from "../lib/ai/settings";
import { PROVIDER_BY_ID } from "../lib/ai/providers";
import { isRegionRefusalMessage } from "../lib/ai/region";
import { openSettings } from "../lib/nav/settings";
import { runAnalysis } from "../lib/analysis/engine";
import { useI18n } from "../i18n";
import { log } from "../lib/log";
import { useUpdateRequired } from "../lib/cloud/updateRequired";

/**
 * A modal that surfaces a FAILED AI analysis (the unified timeline/findings
 * analysis, used by both LIVE and REPLAY) with the real error and an actionable
 * hint — so a failure isn't a silent "—". The analysis routes through the eval
 * model, so a key/model problem there breaks it while Ask (a different model, no
 * structured output) still works. Strings are kept local (bilingual) so this
 * component is self-contained.
 */

type Kind =
  | "missingKey"
  /** A self-hosted ("custom") endpoint with no base URL configured yet. */
  | "missingBaseUrl"
  /** A self-hosted endpoint with no model id configured yet. */
  | "missingModel"
  | "auth"
  /** The provider refuses the user's region — see lib/ai/region.ts. */
  | "regionUnsupported"
  | "model"
  | "rate"
  | "structured"
  | "generic";

/**
 * Classify the raw error message into an actionable kind.
 *
 * `missing` is what the provider config is still short of (null = nothing). It
 * wins over the message, because a request made without it never had a chance —
 * and it has to name the right field: a lawyer pointing Parley at their own
 * model server has no API key to add, so "add an API key" would send them
 * hunting for something that does not exist.
 */
function classify(message: string, missing: ProviderRequirement | null): Kind {
  const m = message.toLowerCase();
  if (missing === "baseUrl") return "missingBaseUrl";
  if (missing === "model") return "missingModel";
  if (missing) return "missingKey";
  if (/(^|[^a-z])401|unauthorized|invalid.*api|api.*key|authentication|forbidden|403/.test(m))
    return "auth";
  if (/429|rate.?limit|quota|too many requests|overloaded|capacity|insufficient_quota/.test(m))
    return "rate";
  if (/no object generated|did not match|schema|response_format|tool[_ ]?call|structured|json/.test(m))
    return "structured";
  if (/404|not found|does not exist|unknown model|model.*(unavailable|decommission|unsupported)|unsupported model/.test(m))
    return "model";
  return "generic";
}

const HINTS: Record<"zh-TW" | "en", Record<Exclude<Kind, "regionUnsupported">, string>> = {
  "zh-TW": {
    missingKey: "目前這個供應商沒有 API 金鑰。請到設定填入金鑰後再試一次。",
    missingBaseUrl: "這個自訂供應商還沒填伺服器網址。請到設定填入 base URL（通常結尾是 /v1），並按「測試連線」確認。",
    missingModel: "這個自訂供應商還沒指定模型。請到設定填入伺服器上的模型 ID，並按「測試連線」確認。",
    auth: "API 金鑰無效或沒有權限（401/403）。請到設定確認金鑰是否正確、是否有這個模型的權限。",
    model: "這個模型不可用或不存在。請到設定把「評估模型」換成可用的模型。",
    rate: "達到速率或額度限制。稍等一下再試，或在設定換成別的模型／供應商。",
    structured:
      "這個模型可能不支援結構化輸出（評估與時間軸分析都需要）。建議在設定把「評估模型」換成支援的（例如 Claude、OpenAI、OpenRouter 的模型）。",
    generic: "請看下方錯誤訊息；多半可在設定調整供應商、金鑰或模型後解決。",
  },
  en: {
    missingKey: "No API key for this provider. Add one in Settings and try again.",
    missingBaseUrl:
      "This custom provider has no server URL yet. Add the base URL in Settings — it usually ends in /v1 — then hit Test connection.",
    missingModel:
      "This custom provider has no model id yet. Enter the id your server uses in Settings, then hit Test connection.",
    auth: "API key is invalid or lacks access (401/403). Check the key and model access in Settings.",
    model: "This model is unavailable or doesn't exist. Switch the eval model in Settings.",
    rate: "Hit a rate or quota limit. Wait and retry, or switch model/provider in Settings.",
    structured:
      "This model may not support structured output (evaluations + timeline need it). Switch the eval model in Settings to one that does (e.g. Claude, OpenAI, or an OpenRouter model).",
    generic: "See the error below — usually fixable by adjusting the provider, key, or model in Settings.",
  },
};

const LABELS = {
  "zh-TW": { title: "分析失敗", provider: "供應商", model: "評估模型", openSettings: "開啟設定", dismiss: "關閉", retry: "重試" },
  en: { title: "Analysis failed", provider: "Provider", model: "Eval model", openSettings: "Open Settings", dismiss: "Dismiss", retry: "Retry" },
} as const;

export function AnalysisErrorDialog() {
  const { language, t } = useI18n();
  const lang = language === "en" ? "en" : "zh-TW";

  const analysisError = useStore((s) => s.analysisError);
  const analysisStatus = useStore((s) => s.analysisStatus);
  // Analysis rides realtime live and deep in replay — show both when they differ.
  const providers = useStore((s) => s.settings.llmProviders);
  const models = useStore((s) => s.settings.models);
  // Whatever either lane is still missing — the realtime lane first, since it
  // is the one live analysis rides.
  const missing = useStore(
    (s) =>
      missingProviderRequirement(s.settings, "realtime") ??
      missingProviderRequirement(s.settings, "deep")
  );
  const providerLabelText =
    providers.realtime === providers.deep
      ? (PROVIDER_BY_ID[providers.realtime]?.label ?? providers.realtime)
      : `${PROVIDER_BY_ID[providers.realtime]?.label ?? providers.realtime} / ${PROVIDER_BY_ID[providers.deep]?.label ?? providers.deep}`;
  const rtModel = models[providers.realtime].realtime;
  const deepModel = models[providers.deep].deep;
  const modelText = rtModel === deepModel ? rtModel : `${rtModel} / ${deepModel}`;
  const setAnalysisError = useStore((s) => s.setAnalysisError);

  // The update dialog already covers a failure caused by the cloud refusing
  // this build; a second modal on top would only repeat it.
  const updateRequired = useUpdateRequired((s) => s.required && !s.dismissed);

  const message = analysisStatus === "error" ? analysisError : null;
  if (!message || updateRequired) return null;

  const L = LABELS[lang];
  // A region refusal arrives either already worded (studyErrorMessage) or as
  // the raw provider error; either way it outranks the 403 "bad key" reading.
  const regionProvider = [providers.realtime, providers.deep].find((p) => {
    const label = PROVIDER_BY_ID[p]?.label ?? p;
    return message === t("ai.fail.regionUnsupported", { provider: label }) || isRegionRefusalMessage(message, p);
  });
  const kind: Kind = !missing && regionProvider ? "regionUnsupported" : classify(message, missing);
  let hint: string;
  if (message === t("analysis.error.regionBlocked")) {
    hint = message;
  } else if (kind === "regionUnsupported" && regionProvider) {
    hint = t("ai.fail.regionUnsupported", { provider: PROVIDER_BY_ID[regionProvider]?.label ?? regionProvider });
  } else {
    hint = HINTS[lang][kind as Exclude<Kind, "regionUnsupported">];
  }

  function dismiss() {
    setAnalysisError(null);
  }

  /** Re-run the analysis (mode-aware), then close. */
  function retry() {
    dismiss();
    runAnalysis().catch((error) => log.error("analysis: retry failed", { error: String(error) }));
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-6">
      <button
        type="button"
        aria-label={L.dismiss}
        className="absolute inset-0 bg-black/60"
        onClick={dismiss}
      />
      <div className="relative flex w-full max-w-md flex-col rounded-xl border bg-background shadow-xl">
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <AlertTriangle className="size-4 text-destructive" />
          <span className="text-sm font-semibold">{L.title}</span>
          <button type="button" className="ml-auto text-muted-foreground hover:text-foreground" onClick={dismiss}>
            <X className="size-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3 px-4 py-3.5">
          <p className="text-[13px] leading-relaxed text-foreground/90">{hint}</p>

          <div className="rounded-md bg-muted/50 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <span className="font-medium">{L.provider}:</span> {providerLabelText}
            <span className="mx-1.5 opacity-40">·</span>
            <span className="font-medium">{L.model}:</span> <span className="font-mono">{modelText}</span>
          </div>

          {message !== hint && (
            <details className="text-[11px] text-muted-foreground">
              <summary className="cursor-pointer select-none hover:text-foreground">{message.slice(0, 80)}{message.length > 80 ? "…" : ""}</summary>
              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted/60 p-2 text-[10px] leading-snug text-foreground/80">
                {message}
              </pre>
            </details>
          )}

          <div className="flex justify-end gap-2 pt-0.5">
            <button
              type="button"
              onClick={dismiss}
              className="rounded-md border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {L.dismiss}
            </button>
            <button
              type="button"
              onClick={retry}
              className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs text-foreground hover:bg-muted"
            >
              <RefreshCw className="size-3.5" />
              {L.retry}
            </button>
            <button
              type="button"
              onClick={() => {
                openSettings();
                dismiss();
              }}
              className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <Settings className="size-3.5" />
              {L.openSettings}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
