import { useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import { useI18n, type TranslationKey } from "../i18n";
import type { VoiceTypingPolishStyle } from "../lib/types";
import {
  APP_CATEGORIES,
  MAX_APP_ID_CHARS,
  MAX_APP_STYLE_RULES,
  categoryRule,
  ruleCategory,
  sanitizeAppStyleRules,
  type AppStyleRule,
} from "../lib/voiceTyping/appStyle";
import type { AppCategory } from "../lib/voiceTyping/appContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const STYLE_LABELS: Record<VoiceTypingPolishStyle, TranslationKey> = {
  off: "settings.voiceTyping.polishStyle.off",
  faithful: "settings.voiceTyping.polishStyle.faithful",
  tidy: "settings.voiceTyping.polishStyle.tidy",
  concise: "settings.voiceTyping.polishStyle.concise",
};
const STYLES = Object.keys(STYLE_LABELS) as VoiceTypingPolishStyle[];

const CATEGORY_LABELS: Record<AppCategory, TranslationKey> = {
  email: "settings.voiceTyping.appStyles.category.email",
  chat: "settings.voiceTyping.appStyles.category.chat",
  code: "settings.voiceTyping.appStyles.category.code",
  docs: "settings.voiceTyping.appStyles.category.docs",
};

/** The "add" picker's value for a single app (anything else is a category). */
const ONE_APP = "app";

/**
 * Per-app polish overrides (appStyle.ts). Collapsed behind one quiet line
 * unless the user opens it: most people never need it, and an empty table in
 * the middle of the settings would read as something to fill in.
 */
export function AppStyleRules({
  rules,
  globalStyle,
  onChange,
}: Readonly<{
  rules: AppStyleRule[];
  globalStyle: VoiceTypingPolishStyle;
  onChange: (rules: AppStyleRule[]) => void;
}>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [appId, setAppId] = useState("");

  const save = (next: AppStyleRule[]) => onChange(sanitizeAppStyleRules(next));
  const add = (app: string) => {
    if (!app.trim()) return;
    // A new rule starts on the global style's opposite: off when polish is on
    // (the usual reason to add one), tidy when it is off.
    save([...rules, { app: app.trim(), style: globalStyle === "off" ? "tidy" : "off" }]);
    setAdding(null);
    setAppId("");
  };
  const usedCategories = new Set(rules.map((r) => ruleCategory(r.app)).filter(Boolean));
  const full = rules.length >= MAX_APP_STYLE_RULES;

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        className="flex items-center gap-1 self-start text-[11px] text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ChevronRight className={`size-3 transition-transform ${open ? "rotate-90" : ""}`} />
        {rules.length
          ? t("settings.voiceTyping.appStyles.titleCount", { count: rules.length })
          : t("settings.voiceTyping.appStyles.title")}
      </button>
      {open && (
        <div className="flex flex-col gap-1.5 pl-4">
          <p className="text-[11px] text-muted-foreground">{t("settings.voiceTyping.appStyles.hint")}</p>
          {rules.map((r) => {
            const category = ruleCategory(r.app);
            return (
              <div key={r.app} className="flex items-center gap-1.5">
                <span
                  className={`min-w-0 flex-1 truncate text-xs ${category ? "" : "font-mono"}`}
                  title={r.app}
                >
                  {category ? t(CATEGORY_LABELS[category]) : r.app}
                </span>
                <Select
                  value={r.style}
                  onValueChange={(v) =>
                    save(rules.map((x) => (x.app === r.app ? { ...x, style: v as VoiceTypingPolishStyle } : x)))
                  }
                >
                  <SelectTrigger size="sm" className="h-7 w-28 text-[11px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STYLES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(STYLE_LABELS[s])}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7 text-muted-foreground"
                  aria-label={t("settings.voiceTyping.appStyles.remove")}
                  title={t("settings.voiceTyping.appStyles.remove")}
                  onClick={() => save(rules.filter((x) => x.app !== r.app))}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            );
          })}
          {adding === ONE_APP ? (
            <div className="flex items-center gap-1.5">
              <Input
                autoFocus
                value={appId}
                maxLength={MAX_APP_ID_CHARS}
                onChange={(e) => setAppId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") add(appId);
                  if (e.key === "Escape") setAdding(null);
                }}
                placeholder={t("settings.voiceTyping.appStyles.appPlaceholder")}
                className="h-7 flex-1 font-mono text-xs"
              />
              <Button size="sm" className="h-7 px-2.5 text-[11px]" onClick={() => add(appId)}>
                {t("settings.voiceTyping.appStyles.add")}
              </Button>
            </div>
          ) : (
            !full && (
              <Select
                value=""
                onValueChange={(v) => (v === ONE_APP ? setAdding(ONE_APP) : add(categoryRule(v as AppCategory)))}
              >
                <SelectTrigger size="sm" className="h-7 w-fit gap-1 text-[11px]">
                  <Plus className="size-3" />
                  <SelectValue placeholder={t("settings.voiceTyping.appStyles.addRule")} />
                </SelectTrigger>
                <SelectContent>
                  {APP_CATEGORIES.filter((c) => !usedCategories.has(c)).map((c) => (
                    <SelectItem key={c} value={c}>
                      {t(CATEGORY_LABELS[c])}
                    </SelectItem>
                  ))}
                  <SelectItem value={ONE_APP}>{t("settings.voiceTyping.appStyles.oneApp")}</SelectItem>
                </SelectContent>
              </Select>
            )
          )}
        </div>
      )}
    </div>
  );
}
