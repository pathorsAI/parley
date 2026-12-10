import { Check } from "lucide-react";
import { useI18n } from "../../i18n";
import type { Feature, ListedNote, Locale, Media, Note } from "../../lib/releaseNotes/model";

/**
 * How a note and a feature read — shared by the post-update dialog and
 * Settings › What's New. No cards: an entry is type on the page, separated from
 * the next by whitespace and a hairline drawn by the list that holds it.
 */

function MediaItem({ item, locale }: Readonly<{ item: Media; locale: Locale }>) {
  if (item.video) {
    const captions = item.captions?.[locale];
    return (
      <video
        src={item.video}
        poster={item.poster}
        controls
        preload="none"
        className="w-full rounded-lg border"
        aria-label={item.alt?.[locale]}
      >
        {/* Captions are optional in the format; a track without a src is ignored. */}
        <track kind="captions" src={captions} srcLang={locale} default={!!captions} />
      </video>
    );
  }
  if (item.image) {
    return <img src={item.image} alt={item.alt?.[locale] ?? ""} loading="lazy" className="w-full rounded-lg border" />;
  }
  return null;
}

export function MediaList({ media, locale }: Readonly<{ media?: Media[]; locale: Locale }>) {
  if (!media?.length) return null;
  return (
    <div className="flex flex-col gap-3">
      {media.map((m) => (
        <MediaItem key={m.video ?? m.image} item={m} locale={locale} />
      ))}
    </div>
  );
}

function Steps({ steps }: Readonly<{ steps: string[] }>) {
  return (
    <ol className="flex flex-col gap-1.5">
      {steps.map((step, i) => (
        <li key={step} className="flex gap-2.5 text-sm leading-relaxed">
          <span className="w-4 shrink-0 text-right tabular-nums text-muted-foreground">{i + 1}.</span>
          <span>{step}</span>
        </li>
      ))}
    </ol>
  );
}

/** A note's own copy: badge, title, body, the "also" line and its media. */
export function NoteBody({ note, locale }: Readonly<{ note: Note; locale: Locale }>) {
  const c = note.copy[locale];
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs font-medium text-muted-foreground">{c.badge}</p>
      <h3 className="text-[15px] font-semibold leading-snug tracking-tight">{c.title}</h3>
      <p className="text-sm leading-relaxed">{c.body}</p>
      <p className="text-xs leading-relaxed text-muted-foreground">{c.also}</p>
      <MediaList media={note.media} locale={locale} />
    </div>
  );
}

/** A note as Settings lists it: its copy, then "How to" for the features it points at. */
export function ListedNoteView({ note, locale }: Readonly<{ note: ListedNote; locale: Locale }>) {
  const { t } = useI18n();
  return (
    <article className="flex flex-col gap-4 py-6">
      <NoteBody note={note} locale={locale} />
      {note.howTo.length > 0 && (
        <div className="flex flex-col gap-3 border-l pl-4">
          <p className="text-xs font-medium text-muted-foreground">{t("whatsNew.howTo")}</p>
          {note.howTo.map((f) => (
            <div key={f.id} className="flex flex-col gap-1.5">
              <p className="text-sm font-medium">{f.copy[locale].title}</p>
              <Steps steps={f.copy[locale].steps} />
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function FeatureView({ feature, locale, done }: Readonly<{ feature: Feature; locale: Locale; done: boolean }>) {
  const { t } = useI18n();
  const c = feature.copy[locale];
  return (
    <article className="flex flex-col gap-2 py-6">
      {c.area && <p className="text-xs font-medium text-muted-foreground">{c.area}</p>}
      <h3 className="flex items-center gap-2 text-[15px] font-semibold leading-snug tracking-tight">
        {c.title}
        {done && (
          <span className="inline-flex items-center gap-1 text-xs font-normal text-emerald-600 dark:text-emerald-400">
            <Check aria-hidden className="size-3.5" />
            {t("whatsNew.done")}
          </span>
        )}
      </h3>
      <p className="text-sm leading-relaxed text-muted-foreground">{c.body}</p>
      <div className="pt-1">
        <Steps steps={c.steps} />
      </div>
      <MediaList media={feature.media} locale={locale} />
    </article>
  );
}
