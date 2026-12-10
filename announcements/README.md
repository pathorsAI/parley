# Release notes and the feature guide

One folder, read by every Parley app and by the store submission scripts, so a
release's copy is written once:

- **Notes** ("What's New") say what changed in a version. Each app shows the
  newest one once after an update, lists them all under **Settings → What's
  New**, and the store "What's new" fields are generated from them.
- **Features** say how to do something. They are the **Feature guide** tab next
  to the list, and the getting-started checklist points at them.

The format is the shared Pathors release-notes format (schema v2). The tool that
checks and renders it is vendored at `scripts/rnk/rnk.mjs` (version in its
header); it has no dependencies and runs under Node 20+ or Bun.

```bash
node scripts/rnk/rnk.mjs validate announcements          # CI runs this
node scripts/rnk/rnk.mjs bundle announcements --platform ios
node scripts/rnk/rnk.mjs text announcements --platform ios --version 1.46 --format appstore --locale zh-Hant
node scripts/rnk/rnk.mjs new note 2026-12-my-change --dir announcements
```

## Layout

```
announcements/
  config.json              {"product": "parley"} — not an entry
  2026-10-polish-wave.json notes, one file each, named after their id
  features/
    record-a-meeting.json  features, one file each
```

Files starting with `_` are ignored. Every loader (iOS `ReleaseNotesCatalog`,
Android `ReleaseNotesCatalog`, desktop `src/lib/releaseNotes/catalog.ts`) walks
the folder recursively, skips `config.json`, and sorts entries by their `type`.

- **iPhone** bundles the folder as a folder reference (`ios/App/project.yml`).
- **Android** copies it into the APK's assets (`copyAnnouncementAssets` in
  `android/app/build.gradle.kts`).
- **Desktop** imports it at build time (`import.meta.glob`).

## A note

```jsonc
{
  "id": "2026-12-whats-new-and-guide",   // starts with the month it ships
  "ships": { "ios": "1.46", "android": "1.30", "desktop": "0.39.0" },
  "kind": "new",                           // new (default) | improved | fixed
  "features": ["record-a-meeting"],        // optional: their steps show under the note as "How to"
  "audience": "all",                       // optional: all (default) | keyboard
  "hero": "keyboard-wave",                 // optional: iOS native hero id
  "cta": { "ios": null, "android": null }, // optional per-platform deep link
  "media": [],                             // optional, see below
  "copy": {
    "zh-Hant": { "badge": "", "title": "", "body": "", "also": "", "button": "" },
    "en":      { "badge": "", "title": "", "body": "", "also": "", "button": "" }
  }
}
```

- **`ships`** — the version it ships in, per platform. `null` or absent means
  that platform never shows it. An entry can be committed before its release:
  it sits in the bundle doing nothing until the running version reaches it.
  Versions compare numerically by component (`1.9 < 1.10`, `1.22 == 1.22.0`).
- **`kind`** — `fixed` notes are listed and go to the stores, but never pop up
  after an update (a bug-fix release should not interrupt anyone).
- **`badge`** — the small line above the title. A note that ships on more than
  one platform carries different version numbers on each, so its badge should
  not name one ("New", not "New in 1.46").
- **`audience`** — `keyboard` means "has used the Parley keyboard on this
  device". A value a build does not know counts as unmet, never as everyone.
- **`hero`** — looked up in each platform's own registry of native views (iOS:
  `ios/App/Parley/WhatsNewHero.swift`). Unknown or absent draws no hero.
- **`copy`** — `zh-Hant` and `en` are both required, and for Parley every one
  of the five fields is required and non-empty.

## A feature

```jsonc
{
  "id": "record-a-meeting",
  "type": "feature",
  "order": 10,                             // guide order, smaller first (default 100)
  "copy": {
    "zh-Hant": { "area": "錄音", "title": "", "body": "", "steps": ["", "", ""] },
    "en":      { "area": "Recording", "title": "", "body": "", "steps": ["", "", ""] }
  }
}
```

`steps` holds 1–5 steps, the same number in both languages. A feature is
rewritten when the feature changes; it is not a changelog.

The getting-started checklist points at features by id; *when* an item is done
stays in code:

| Checklist item | Feature |
|---|---|
| `recorded` | `record-a-meeting` |
| `filed` | `file-into-folders` |
| `replayed` | `replay-from-a-line` |
| `sharedToAI` (desktop: `handedOff`) | `hand-to-your-ai` |

## Media

```json
"media": [
  { "image": "https://assets.pathors.com/updates/parley/<id>/shot.png",
    "alt": { "zh-Hant": "…", "en": "…" } },
  { "video": "https://assets.pathors.com/updates/parley/<id>/demo.mp4",
    "poster": "https://assets.pathors.com/updates/parley/<id>/demo.jpg" }
]
```

Only `https://assets.pathors.com/updates/parley/<id>/…`, which is public: **no
customer data in a screenshot** — use the sample recording. Images need `alt` in
both languages, a video needs a `poster`, and an entry has one video at most.

## Rules

- **Fresh installs never see a pop-up.** Only someone updating from an earlier
  build does; a new install marks every bundled note as seen on its first launch
  and records that moment as the install date.
- **One pop-up, the newest.** If several are unseen (someone skipped releases),
  only the newest is shown and the older ones are retired with it.
- **Once.** Dismissing it in any way marks it seen.
- **The guide first for new people.** Settings → What's New opens on the Feature
  guide for 14 days after a fresh install, and on the list after that (or when
  the install date is unknown, as for everyone who updated into this).
- **Every mobile release has a note.** The App Store and Play "What's new" text
  is generated from the note whose `ships.ios` / `ships.android` is exactly the
  version being released (`rnk text … --format appstore|play`); the submission
  fails when there is none. Desktop releases do not need one: a desktop note
  shows from the first version that reaches it.
- **No Bopomofo characters** (U+3100–U+312F, U+31A0–U+31BF) anywhere in the
  copy. App Store Connect rejects them with a 409.

`rnk validate` and the platform tests
(`ios/ParleyKit/Tests/ParleyKitTests/AnnouncementCatalogTests.swift`,
`android/parleykit/src/test/kotlin/com/pathors/parley/kit/AnnouncementCatalogTest.kt`,
`src/lib/releaseNotes/catalog.test.ts`) each read every file here.
