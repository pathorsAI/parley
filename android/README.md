# Parley for Android

Native Android companion app, mirroring the iOS app's scope (`../ios/`): sign in
to Parley Cloud, record meetings with live transcription through the hosted STT
relay, **import existing audio recordings for transcription**, and sync finished
recordings to the cloud. Deep analysis (report, action items) runs on the
desktop app when a recording syncs down — same division of labor as iOS.

## Architecture

```
android/
  app/         com.pathors.parley — Compose UI, auth, cloud sync, audio pipeline
  parleykit/   pure-JVM Kotlin port of ios/ParleyKit (SegmentBuilder,
               ParleyStreamProtocol, SttRelayClient) — same semantics, same tests
```

- **Auth**: Custom Tab → `https://api.parley.tw/sign-in?to=parley://auth-callback`
  → deep link back with the session token → `Authorization: Bearer` everywhere.
- **Live meeting**: `AudioRecord` (16 kHz mono s16le) → `SttRelayClient`
  (Parley stream protocol v2, `wss://api.parley.tw/stt/v2/stream`) →
  `SegmentBuilder` → live transcript UI.
  Runs in a `microphone` foreground service.
- **Import a recording**: SAF file picker → `AudioFileDecoder`
  (MediaExtractor/MediaCodec + anti-aliased resample to 16 kHz mono) → streamed
  through the same STT relay faster than realtime → segments. Metering is
  byte-based server-side, so quota accounting is identical to live capture.
- **Storage/upload**: finished recordings encode to Ogg/Opus (MediaCodec for
  Opus, hence minSdk 29; the Ogg container is written page by page by
  `OggStreamWriter`, so a recording the process dies in the middle of is still
  playable up to its last flushed page) and go through a durable
  pending-upload queue — audio first (`PUT /recordings/:id/audio`), then
  summary+meta (`POST /recordings/:id`), matching iOS `MeetingUploader`.

Module API docs for each layer live in `docs/`.

## Build

Requires JDK 17+ and the Android SDK (API 36).

```bash
cd android
./gradlew :parleykit:test        # core unit tests (pure JVM)
./gradlew assembleDebug          # debug APK
./gradlew installDebug           # onto a connected device/emulator
```

### Trying the silence guard

A live meeting asks "is the meeting over?" after 15 minutes without speech and
ends itself 2 minutes later (`meeting/SilenceGuard.kt`). A debug build reads
shorter times, in seconds, from a file in the app's external files directory:

```bash
adb shell 'echo "30 20" > /sdcard/Android/data/com.pathors.parley/files/silence-guard.txt'
```

That asks after 30 s and ends 20 s later, from the next meeting on. Delete the
file to go back to the real times. A release build never reads it.

Dependencies are checksum-pinned in `gradle/verification-metadata.xml`. Adding
or bumping one means regenerating it — see RELEASING.md §8, which also explains
why all three `aapt2` host classifiers have to stay listed.

## Release

Push an `android-vX.Y.Z` tag and `.github/workflows/android-release.yml` tests,
builds, signs and publishes the bundle.

`./gradlew assembleRelease` and `bundleRelease` work without the upload key too
— they just produce an unsigned artifact and warn. Contributors need nothing
extra.

See [RELEASING.md](RELEASING.md) for signing, Play Console setup, and the
store-listing checklist.

### App request signature

Release builds from the official workflow sign every request to the Parley
cloud (`X-Parley-Signature`, protocol v1 — `parleykit` `AppSignature`) with a
build-time key passed as `PARLEY_APP_SIGNING_KEY` / `PARLEY_APP_SIGNING_KID`
(GitHub secret `PARLEY_APP_SIGNING_KEY_ANDROID`, variable
`PARLEY_APP_SIGNING_KID_ANDROID`). The key is never in the repository; it is
compiled in masked and the workflow checks the bundle for the raw value.

A build without the key — yours, a debug build, any pull-request CI job — sends
no signature and otherwise works exactly the same. Hosted Parley may refuse
unsigned requests (`426 app_update_required`), so a self-built app is not
guaranteed to work against `api.parley.tw`. The key raises the cost of
scripting the hosted API; anyone who disassembles a release APK can extract it,
so it is not attestation.
