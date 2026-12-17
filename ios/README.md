# Parley for iOS

Native SwiftUI companion app — real-time AI coaching for **in-person** meetings. The Mac app (repo root) owns online calls (it can tap system audio); the phone owns the room.

Lives in the main repo as `ios/` alongside the desktop app, `android/`, and `website/`. The cloud backend stays in the private parley-internal repo; this app talks to it only through the public sync contract.

**Status: 1.9 in preparation.** The app records in-person meetings, transcribes them live through the hosted relay, syncs them to the account, imports existing audio files and batch-transcribes them, and ships a voice-typing keyboard extension. `ParleyKit` holds the transcript core, ported line-for-line from the desktop's Rust with matching unit tests:

- `SegmentBuilder` — speaker-run accumulation, stable segment ids, partial/final tail semantics (port of `src-tauri/src/transcription/common.rs`)
- `ParleyStreamProtocol` + `ParleyStreamParser` — Parley's own streaming transcription protocol (v2, `wss://api.parley.tw/stt/v2/stream`): `start` frame (audio format, languages, diarization, endpointing, `hints.terms` from the personal dictionary), `keepalive`/`finalize`/`end` control frames, and the server's `ready`/`transcript`/`endpoint`/`finalized`/`done`/`error` frames
- `ParleyStreamClient` — `URLSessionWebSocketTask` streaming session honoring the drain rule (after `end`, never close the socket; read until `done` or the server's close, so the tail is not truncated)
- `EditDiff` + `Lexicon`/`LexiconStore` + `LexiconCapture` — the personal dictionary the voice keyboard learns from post-dictation corrections (the phone's counterpart to the desktop's `src/lib/dictionary/`). See [`../docs/design/ios-voice-keyboard.md`](../docs/design/ios-voice-keyboard.md)
- `SnippetStore` / `SnippetValidation` / `RevertOffer` — the keyboard's 常用資訊 (saved info) and its format hints, and the strip's 「換回原文」 chip; see "The strip slot and saved info" in the keyboard's design doc. `RetiredClipboard` sweeps what 1.30's removed clipboard history left in the App Group
- `ZhuyinSyllable` / `ZhuyinDachen` / `ZhuyinComposer` / `ZhuyinDictionary` — 傳統注音 input for the keyboard's 注音 pane: the 大千 layout, slot-based syllable composition, and frequency-ordered single-character candidates

Design doc: [`../docs/design/ios-app.md`](../docs/design/ios-app.md). Cloud prerequisites are tracked in parley-internal (Phase 0 epic).

## Architecture (v1)

```
AVAudioEngine ──16k mono s16le──▶ ParleyStreamClient ──▶ hosted STT (/stt/v2/stream)
                                        │
                                  ParleyStreamParser
                                        │
                                  SegmentBuilder ──▶ live transcript (SwiftUI)
                                        │
                    filing · dictation polish · mic check ──▶ /v1/ai/<task>/chat/completions
```

The phone records and transcribes live. Its hosted AI passes — the title and folder suggestion (`filing`), the voice-typing rewrite (`polish`) and the onboarding mic check (`summarize_intro`) — go to Parley Cloud's task endpoint (`AiTask` in ParleyKit). The phone sends only the pass's input text, the task's params (language, polish style) and the user's dictionary terms; the system prompts, output formats and models are the server's, from the shared registry in `shared/ai-tasks/tasks.generated.json`, so a prompt change ships without an app update. `AiTaskRegistryTests` holds every task the phone can send against that registry. Deep analysis (report, action items, brief, delivery, intelligence board) stays on the desktop — it runs automatically when the recording syncs there, and the results sync back.

No API keys on the phone by default: signed-in users ride the hosted STT/LLM providers. BYOK keys, if entered, live in the Keychain and never sync.

## Development

```bash
cd ios/ParleyKit && swift test     # core logic runs on macOS — no simulator needed

cd ios/App && xcodegen generate    # then build/run the app (simulator or device)
xcodebuild -project Parley.xcodeproj -scheme Parley \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' build
```

The `.xcodeproj` is generated from `App/project.yml` (XcodeGen) and not committed.

To preview a screen without signing in, `scripts/preview.sh` builds for the
Simulator and launches straight onto one demo route, in one language, from the
fixtures in `App/Parley/ScreenshotDemo.swift`:

```bash
ios/scripts/preview.sh transcript en   # route, then zh (default) or en
ios/scripts/preview.sh --list          # every route
```

The 注音 pane's candidate dictionary is a generated resource:

```bash
node scripts/gen-zhuyin-dict.mjs   # → ParleyKit/Sources/ParleyKit/Resources/zhuyin-dict.txt
```

It is built from McBopomofo's MIT-licensed lexicon data — see
[`THIRD-PARTY.md`](THIRD-PARTY.md) and the 注音 section of the keyboard's design
doc. If Xcode ships a build without the file in `ParleyKit_ParleyKit.bundle`, the
package graph is cached: clear the project's DerivedData and build again.

### App request signature

Release builds from the official release workflow sign every request to the
Parley cloud with a build-time key (`X-Parley-Signature`, see `AppSignature` in
ParleyKit). The key comes from `PARLEY_APP_SIGNING_KEY` / `PARLEY_APP_SIGNING_KID`
in the environment of `xcodebuild`; `scripts/gen-app-signing-key.sh` writes it, masked,
into `App/Generated/AppSigningKey.generated.swift`, which is gitignored.

A build you make yourself has no key: it compiles, tests and runs exactly the
same, but sends no signature, and hosted Parley may refuse its requests
(`426 app_update_required`). The key in an official build can be extracted by
anyone who disassembles it; the signature makes scripting the API harder, it
does not prove a request came from an unmodified app.

## Localization

The app ships in **English and Traditional Chinese**, same rule as the desktop
(`CLAUDE.md`): every user-facing string needs both, and the Chinese is a peer of
the English, not a translation afterthought. Source strings are English —
repository English is a repo-wide convention — and the translations live in
String Catalogs:

```
App/Parley/Localizable.xcstrings     App/Parley/InfoPlist.xcstrings
Keyboard/Localizable.xcstrings       Keyboard/InfoPlist.xcstrings
```

Adding a string: write the English inline (`Text("Start recording")`, or
`String(localized:)` where a plain `String` is needed — `Text(String)` does
**not** localize), then add the `zh-Hant` entry to the catalog. A key with no
`zh-Hant` entry silently renders English on a Chinese phone, so it is not
something the compiler will catch for you. `knownRegions` in `project.yml` is
what decides which locales compile at all.

The language a user gets follows iOS. Settings has a Language row that deep-links
to the system per-app picker rather than keeping a competing in-app switch that
could only take effect on next launch.

## App Store screenshots

```bash
AppStore/capture-screenshots.sh      # both locales, six frames each
```

Driven by a `#if DEBUG` demo mode (`App/Parley/ScreenshotDemo.swift`) that serves
fictional fixtures and is navigated by `parley://demo/…` URLs — no review
account, no network, no taps. See [`AppStore/screenshots/README.md`](AppStore/screenshots/README.md).

## License

Apache-2.0, same as the desktop app.
