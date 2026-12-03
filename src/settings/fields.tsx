import { InfoTip } from "@/components/ui/info-tip";
import { Label } from "@/components/ui/label";
import { useI18n } from "../i18n";

/** One Settings panel: its title (with an optional info tip) over its fields. */
export function Section({
  title,
  info,
  children,
}: Readonly<{ title: string; info?: string; children: React.ReactNode }>) {
  const { t } = useI18n();
  return (
    <section className="@container flex max-w-2xl flex-col gap-4">
      <h2 className="flex items-center gap-1.5 text-base font-semibold tracking-tight">
        {title}
        {info && <InfoTip label={t("settings.info")}>{info}</InfoTip>}
      </h2>
      {children}
    </section>
  );
}

/** A flat row with room for a control and its inline status. */
export function Field({
  label,
  htmlFor,
  info,
  children,
}: Readonly<{ label: string; htmlFor?: string; info?: string; children: React.ReactNode }>) {
  const { t } = useI18n();
  return (
    <div className="grid items-start gap-1.5 @sm:grid-cols-[9rem_minmax(0,1fr)] @sm:gap-3">
      <div className="flex min-h-7 items-center gap-1.5">
        {htmlFor ? (
          <Label htmlFor={htmlFor} className="text-xs leading-snug">{label}</Label>
        ) : (
          <span className="text-xs font-medium">{label}</span>
        )}
        {info && <InfoTip label={t("settings.info")}>{info}</InfoTip>}
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">{children}</div>
    </div>
  );
}
