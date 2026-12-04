# Parley desktop screenshots — harness

Marketing screenshots of the desktop app (post-#417 "Pathors blue" skin), rendered by the
**real app frontend** (`src/main.tsx` of this repo) in headless Chrome, with fictional demo
data. No UI is drawn by hand. The harness only reads the app source; everything it writes
(`dist/`, `out/`, `text/`) is gitignored.

## Regenerate

From the repository root, with the repo's own dependencies installed (`bun install`):

```bash
cd website/tools/desktop-shots
(cd shooter && bun install)                                    # puppeteer-core only
../../../node_modules/.bin/vite build --config vite.config.ts   # → dist/
node shooter/shoot.mjs                  # every shot → out/*.png + out/*.jpg, text/*.txt
node shooter/shoot.mjs meeting report   # only shots whose name starts with these
```

Vite resolves `vite`, `react`, `tailwindcss` and `@tauri-apps/api` from the repo root's
`node_modules`. `PARLEY_REPO` defaults to the repo this harness lives in; set it to shoot a
different checkout.

`shoot.mjs` serves `dist/` on an ephemeral 127.0.0.1 port only while it runs, and closes it on
exit. No dev server is involved. It uses `/Applications/Google Chrome.app` (override with
`CHROME_PATH`) and exits non-zero if a shot shows a toast or throws a page error.

Outputs:

- `out/<scene>-<lang>-<theme>.png`: each window at its own size, @2x, with a **transparent**
  background where the real window is transparent: the main window's and the meeting window's
  12px rounded corners, and everything around the voice-typing HUD's pills. There is no native
  shadow or border, so add one in CSS when you embed the image.
  - main window: 2880×1800 (1440×900 CSS px)
  - meeting window: 1008×1716 (504×858, its default frame on a 14" MacBook Pro: `FLOATING_SIZE`
    760×858 capped to a third of the 1512-pt screen by `floatingFrame()`)
  - voice-typing HUD: 920×360 (its fixed 460×180 window)
- `out/<scene>-<lang>-<theme>.jpg`: q80, flattened on white; the main window scaled to 2000px
  wide, the small windows kept at @2x.
- `text/<name>.txt`: the visible text plus `aria-label`/`title`/`placeholder` values of each
  shot, for grepping for i18n leaks.

The site publishes a few of these as web images; see `website/README.md` → "Screenshots" for
the `cwebp` step that turns `out/` into `website/assets/shots/`.

## How it works

| Piece | What it does |
|---|---|
| `vite.config.ts` | Vite root is `app/`, and `@`/`@repo` point to `<repo>/src`. A small plugin appends `@source "<repo>/src"` to the app stylesheet as it loads, because Tailwind v4 otherwise only scans the Vite root. |
| `vite.config.ts` (cont.) | `publicDir` is the repo's `public/`: the app references its folder art, flags and provider logos by absolute path (`/library/folder-front.svg`). |
| `app/harness.tsx` | Runs before the app. It seeds `localStorage` (language, theme, onboarding and the first-lap checklist done, hints seen, folders, release notes seen, saved meeting drafts), installs Tauri's own IPC mock (`@tauri-apps/api/mocks`: `mockIPC` + `mockWindows`, with `__TAURI_OS_PLUGIN_INTERNALS__.platform = "macos"`), sets the window's `#route` hash for the secondary windows, boots `src/main.tsx`, and then drives the store or the window's events into the scene. |
| `app/demo-data.ts` | All fictional data: folders, 8 recordings, 3 meeting drafts with agenda and playbook, the renewal transcript, live suggestions, coach answers, findings, action items, brief and delivery read, the voice-typing history and the HUD's dictation, in zh-TW and en. |
| `app/harness.css` | The only visual override. See "Honesty notes". |
| `shooter/shoot.mjs` | Headless Chrome with a macOS Safari UA at each window's size @2x. It blocks every non-local request, waits for `window.__SHOT_READY__`, and captures. |

Because `isTauri()` is true under the mock, the app takes its **desktop** code paths. The
library route, history reads, traffic lights, the MCP indicator and the menu-bar command
bridge all run as they do in the app. Every backend command is answered by `handle()` in
`harness.tsx`. An unexpected command is logged as `ipc: <cmd>` in the shooter output, so if a
future app version adds a boot-time command, add it there.

Scene URLs: `dist/index.html?scene=<scene>&lang=zh|en&theme=light|dark`, plus `&tab=` for the
meeting window.

| Shot | Window | Seeded through |
|---|---|---|
| `home` | main | `list_history` → the library before the renewal call (7 recordings); drafts from the persisted store (`restoredDrafts`): the Northwind renewal at the next round five minutes at least six minutes out (即將開始, "in 6–10 min"), two more in 會議草稿; `openHome()` |
| `draft` | main | home, then `editDraft(<renewal>)`, the path the draft row's title takes: the sheet as it opens, with the name, the time / reminder / folder row, context, agenda and the playbook folded into one row |
| `draft-playbook` | main | the same sheet with the playbook row unfolded and scrolled to its end: responses (they say / you) and topics. Also shot as `draft-playbook-zh-dark`, and as `draft-adding-zh-light` with the "+ Add response" form open |
| `meeting-suggest` / `-coach` / `-transcript` | meeting (`#meeting`) | The meeting is built in the page's own `useLiveStore` through the main window's actions (`startMeeting`, `upsertSegment` × 7 with the last `isFinal: false`, `setFindings`, `showLiveSuggestion` × 7), with the draft's prep fields and `meetingDraftId`, as `beginLiveSession` leaves them. Its state goes over `meeting-window://state`, the event the main window mirrors with, and the window's real `initMeetingWindowClient` applies it. The clock is anchored to 18:47 just before capture. The window opens on 建議 (a meeting from a draft does); the harness clicks the other tabs. `audio://level` drives the mic chip. |
| `voicetyping` | main | `read_voice_history` → 9 dictations (JSONL, mixed zh/en in zh), `openLibrary({kind:"voice"})` |
| `voicetyping-overlay` | voice-typing HUD (`#voice-typing`) | The events Rust sends: `voicetyping://session` `start` (session 7), `transcript://segment` (one committed run, then the tentative tail, source `voice-typing`), `audio://level` for the waveform |
| `report` | main | `loadHistoryEntry("rec-northwind")`: the real load path through the `read_history_entry` mock, restoring the brief, action items, delivery, kind `sales` and folder `續約` |
| `library` | main | `list_history` → 8 summaries, then `openLibrary({kind:"personal", node:{kind:"all"}})` |
| `library-cmdk` | main | library, then `emit("menu://command", "nav.jumpTo")`: on macOS the NSMenu owns ⌘K and forwards it as this event, which is why a synthetic keypress does nothing. The shooter then types `續約` / `renew`. |

## Honesty notes

- **No vibrancy.** On macOS the rail sits on NSVisualEffectView's sidebar material, which a
  browser cannot produce. `harness.css` paints the rail with the **solid** `--sidebar` token
  (the value the opaque Windows window uses) instead of a fake gradient.
- **Speakers keep the app's defaults** (`我` / `說話者 1`, `Me` / `Remote 1` in the meeting
  window's transcript). Nobody is renamed.
- **The story is staged across windows.** Home, the draft and voice typing are set before the
  renewal call: their library leaves the finished renewal out, and the draft is about to
  start. The meeting window is that call 18:47 in; the report and the library are after it.
- **The draft's reminder is marked as fired** (`remindedFor`), so no reminder or call prompt
  pops up over the shot. It is set ten minutes before, and the call is six to ten minutes out.
- **The meeting window is signed in to Parley Cloud** with a placeholder `cloudAuth`, so the
  建議 tab shows its 即時建議 switch instead of the sign-in line (sync stays off). Its one cloud
  call (`/orgs/mine`, for the folder picker's org list) is blocked by the shooter and logged.
- **Live suggestions and coach answers are seeded**, not generated: the suggestions through
  `showLiveSuggestion` (what the cloud's answer feeds), the two coach Q&As straight into the
  `useCoachAsk` store. No model ran.
- **Findings, the brief, action items and the delivery read are seeded**, not generated. They
  are written in the shape the app's lenses produce (sales / "opportunity" lens), but no model
  ran. Placeholder `groqApiKey`/`sonioxApiKey` values keep the "no key" gates down. Nothing is
  ever sent: all saved outputs are restored as done, and the shooter aborts all non-local
  network requests.
- **Live timestamps are shifted.** The live excerpt sits at 17:52–18:38 (after three earlier
  lines at 15:02–16:40) so the timer (18:47), the suggestions and the findings axis agree. The report uses the script's own times (0:12–1:32) for its
  timestamp pills, and the entry lists as 24:36 long.
- **Relative dates are relative to capture time** ("today", "yesterday", "in 8 min", …), so
  recaptures stay fresh.
- **Window geometry is a 14" MacBook Pro's.** `current_monitor` and the size queries answer
  1512×945 pt @2x; window moves and resizes are accepted and ignored.
