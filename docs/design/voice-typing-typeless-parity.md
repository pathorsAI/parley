# Desktop voice typing: closing the gap with Typeless

Status (Nov 2026, branch `feature/dictation-never-lost`, not yet field-tested):

| | Item | Where |
|---|---|---|
| Done | Phase 1: recordings, transcribing the recording when the stream fails, history retry, crash recovery, start-cue guard | `voice_typing/audio.rs`, `cue_guard.rs`, `audioStore.ts`, `host.ts` |
| Dropped | History *Download audio*, and the history's *edit & learn* pencil: *Transcribe again* covers a misheard line, and a word is fixed wherever the text was pasted | `VoiceTypingHistory.tsx` |
| Done | 2.2 App-aware polish (polish half) | `appContext.ts` |
| Done | 2.3 Spoken punctuation | `spokenPunctuation.ts` |
| Done | 2.4 Silent auto-learn on the second identical correction | `dictionary/index.ts` (`noteCorrection`) |
| Done | 3.1 Per-app polish style overrides | `appStyle.ts`, `AppStyleRules.tsx` |
| Done | 3.4 Paste last dictation shortcut | `pasteLast.ts`, `host.ts` |
| Done | 3.5 Hosted cap countdown | `VoiceTypingApp.tsx` |
| Done | 3.6 Faithful polish style | `polish.ts` (`FAITHFUL_SYSTEM_PROMPT`) |
| Done | Sprint 3: hosted 401 polish handling (re-validate once, pause, Settings hint) | `ai/hostedAuth.ts` |
| Done | Sprint 3: no endpointing for dictation; waveform metered at capture | `common::wants_endpointing`, `capture::SingleShotSink` |
| Done | Sprint 3: Taiwan usage and thinking-pause marks via the polish prompt (not `twp`) | `polish.ts` |
| Done | Sprint 4: audit hardening (recordings never lost to a failed save or resurrected after a delete; O(1) recording memory; owner-only files; retention setting; redacted auth logs; paste-last queued behind deliveries) | `history.ts`, `recordingState.ts`, `audio.rs`, `capture.rs` |
| Open | Server: `/v1/chat/completions` answers 401 to sessions `/me` and the STT relay accept (since desktop 0.33.0); re-check now that hosted polish goes through the `polish` task route | Parley Cloud |
| Done | Hosted polish speaks the task API: `polish` v2 adds the `faithful` style and the `app` / `taiwan` params (v1 kept for older builds); Parley Cloud must import the regenerated registry | `ai/tasks/registry.ts`, `shared/ai-tasks/tasks.generated.json` |
| Open | 2.1 Batch second opinion for the opening — waits on field data from the `opening` log lines | — |
| Done | 2.2 Field context for the polish: the text before the caret (up to 1,000 chars, never a password field) is read at the press and sent as the `polish` task's `fieldContext` slot, so names and terms match what the dictation continues. On by default; Settings › Voice typing turns it off | `ax_observe.rs` (`read_field_context`), `polish.ts` (`FIELD_CONTEXT_LINE`) |
| Open | 2.2 Recognition bias from on-screen text (the STT itself, before the polish) | — |
| Open | 3.2 Speak to edit | — |
| Open | 3.3 Translate mode | — |

## Why Typeless feels better

Typeless (typeless.com; Mac/Windows/iOS/Android, 2.x in 2026) is the bar people compare Parley's dictation to. What its own help center, release notes and store listing confirm:

| Area | Typeless | Parley desktop before this work |
|---|---|---|
| **A dictation is never simply lost** | Audio is kept locally. History has *Copy*, *Retry* ("try again with the same audio") and *Download audio*. A dictation that hits the 9-minute cap is saved to History. Retention is selectable: forever down to 24 h, or never. | Audio only ever existed as a live stream. A dropped connection kept whatever text had arrived and lost the rest. An empty result left no history line at all. |
| Length | 9 min cap, with a 60 s countdown on the bar. | 10 min hosted cap. BYOK is uncapped. |
| No focused field | A transcript "card" you can copy from. | The text stays on the clipboard, and the overlay names the paste key. |
| Accuracy | Cloud ASR (Microsoft / Google), tiered by plan. Uses the app plus surrounding text as context. Auto-learns words you correct. Code-switching zh/en is strong. Separate zh-TW / zh-HK / zh-CN variants. | Streaming ASR (hosted Parley, Soniox, Deepgram, …). Uses a dictionary bias plus your name and company. Learns from in-place corrections and history edits. |
| Auto-format | Removes fillers and repetition, keeps only the final version of a self-correction, lays out lists and steps, adjusts tone per app, and turns spoken punctuation names into marks. | Tidy and concise polish styles with self-correction and lists, plus custom instructions. No per-app tone. |
| Command mode | "Ask anything": speak an edit to the selected text, or ask about it. Also translate mode. | None. |
| UX | Fn / Right Alt. Hold, or hands-free. Optional sounds. "Mute other audio while dictating". | Hold or toggle. Esc cancel with Undo. Start and stop cues. |

The most common complaints about Typeless:
- it **over-edits** (paraphrases, summarises, answers questions it was meant to transcribe);
- it over-bullets;
- it fails under load ("High demand right now") with no inline retry;
- it is cloud-only.

Parley's polish already guards against over-editing: a length-ratio check, a script check, and a never-answer rule. Closing the inline-retry gap is where Parley can do better than Typeless, not only match it.

### Evidence from a real user's log

One heavy user's log (~875 dictations, Sep–Nov 2026, hosted provider, toggle mode) gave these numbers:
- **22 sessions died with `connect`**: 2.5% of all dictations.
- In one, the user spoke for **366 s**. The stream died at ~4 min and only 105 characters were delivered.
- The next 5 presses failed the same way (the network was down). Each lost whatever was said.
- 30 s in, another drop kept 58 characters of a 30 s dictation.
- Mic open latency: p50 102 ms, p90 151 ms, max 1.6 s.
- The start cue (220 ms) is still sounding when the mic opens (see phase 1c).

## Phase 1 — a dictation is never lost (implemented)

**1a. Every dictation is recorded to disk** (`src-tauri/src/voice_typing/audio.rs`).
- Ogg/Opus, written through the meeting's crash-safe journal into `<app data>/voice-typing-audio/<uuid>.ogg`. A page closes every 1 s and is fsynced every 10 s. About 16 KB per minute.
- The host names the file per dictation (`audioId`), so the history line can point at it.
- `capture::meter_chunks` keeps recording after the live stream refuses a chunk, up to the release cut. Only what reached the provider is billed.
- While the stream is dead, the meter also emits the mic level, so the waveform keeps moving.
- `voicetyping://audio` announces the finished file just before `stt://closed`.

**1b. A broken stream is transcribed from the recording** (`host.ts`, `audioStore.ts`).
- While the mic is open, a failure shows *offline*: "connection lost — still recording, keep talking". It is not an error.
- On the release, the delivery waits for the file (≤ 5 s). It then sends the file through the provider's batch API: the same `transcribe_file` door uploads use, billed as voice typing. Then polish, paste and history continue as normal.
- The overlay's confirmation says the text came "from the recording".
- The same fallback runs when the stream never answered (`timeout` with no text).
- Refusals a retry cannot fix (`quota`, `auth`, `key`) skip the immediate retry. They still keep the recording.
- When the recording cannot be transcribed either (offline), nothing half-done is pasted. The dictation goes to the history as `failed`, with its recording. The overlay says "saved to history to retry".

**1c. The history can transcribe again** (`VoiceTypingHistory.tsx`).
- Lines waiting on a retry (`failed`, `unsent`) show a visible **Transcribe again** button.
- Any line whose recording is still kept gets the same action on hover, which also covers a misheard dictation.
- The result runs through the user's polish, replaces the line, and is copied. It is never pasted: the field it was meant for is gone.

**1d. Crash and quit recovery, and retention** (`maintainRecordings`).
- Every delivery either writes a line naming its recording or deletes it. So a recording with no line, older than 10 min, is a dictation the app never finished.
- Shortly after launch (and every 6 h) such recordings are repaired in place and listed as `unsent`. They are never transcribed behind the user's back.
- Retention: the newest 30 ordinary recordings for 7 days. Recordings waiting on a retry are kept 30 days.
- Deleting a line, or clearing the history, deletes the recordings too.

**1e. The start cue is kept out of the recording** (`voice_typing/cue_guard.rs`).
- The 220 ms cue starts at the press and the mic opens ~100 ms later. On built-in speakers and mic, the rest of the chime is recorded as the first "syllable".
- On macOS the cue is also played from the main thread, so it can start late, over the first words.
- While an on-time cue is audibly playing (its start + 270 ms), the captured audio is replaced with silence. A late cue is never muted: that could cut real speech.
- Every dictation logs `voice-typing: opening micMs=… cueVsMicMs=… mutedMs=… peaksDb50ms=[…]`. This shows whether the opening is clean (levels only).

UX rule kept: the happy path is unchanged. No new setting and no new button in the normal flow. New UI appears only when something went wrong, and each state is one short row in the overlay.

## Phase 2 — accuracy

1. **Batch second opinion for short, low-confidence openings.** If the opening log shows mis-heard first words even with a clean opening, re-run the first ~3 s through batch on the saved file and splice the result. Measure before building this.
2. **App-aware context for recognition and polish** *(polish part implemented: `appContext.ts`; recognition bias from on-screen text is still open)*. Send the target app's bundle id, and where Accessibility allows, the field's surrounding text (bounded, never logged) as context for polish. Bias recognition with on-screen proper nouns. This is how Typeless adapts tone per app (Gmail formal, chat casual).
3. *(Implemented: `spokenPunctuation.ts`.)* **Spoken punctuation names** (逗號 → ，, 句號 → 。, 引號 → 「」, 破折號 → ——, 換行) as a deterministic pass before polish. Typeless does this, and zh-TW users expect full-width marks.
4. *(Implemented: `noteCorrection`.)* **Dictionary auto-learn without the prompt** when the same correction is accepted twice. Typeless adds words silently after a correction.

## Phase 3 — formatting and commands

1. *(Implemented: `appStyle.ts`.)* **Per-app polish style overrides**: a rule names one app (bundle id or .exe) or a category, with any style, "off" included. The most specific rule wins. It sits in a collapsed "Polish per app" disclosure in Settings › Voice typing.
2. **Speak to edit**: with text selected, a second trigger turns the dictation into an instruction applied to the selection. Same polish guards, but the user's words are the instruction.
3. **Translate mode**: dictate in one language, insert in another.
4. *(Implemented: `pasteLast.ts`.)* **Paste last dictation** shortcut. Wispr Flow has one and Typeless does not. It is unset by default.
5. *(Implemented.)* **Countdown before the hosted cap**, as Typeless shows at 8:00.
6. *(Implemented: `FAITHFUL_SYSTEM_PROMPT`; length ratio must stay between 0.5 and 1.3.)* **A faithful polish style** for people who find tidy too free. It answers the top Typeless complaint.

## Field findings (Sprint 3, 2026-11-26)

- **Polish never ran.** Every voice-typing polish since desktop 0.33.0 (2026-10-09) got 401 from `/v1/chat/completions`: 568 in a row.
  - The same session token kept working for `/me` and the STT relay.
  - The client sends it identically to all three, so the chat route is refusing a session the rest of the cloud accepts. That needs a server-side look.
  - The client now logs the server's reason and stops paying for the refusal on every dictation (`ai/hostedAuth.ts`).
- **Thinking-pause marks.** Dictation streamed with endpointing on, like a meeting. Every pause closed an utterance the recognizer ended with 。/？. Dictation now asks for no endpointing; meetings are unchanged.
- **Opening audio.** The opening audio is buffered intact while the hosted socket connects (~2.5 s) and flushed once `ready` arrives.
  - The waveform used to stay flat during that wait, because the level was metered in the adapter. It is now metered at capture.
  - The start cue's chime is muted out of the recording (`cue_guard.rs`).
- **Taiwan phrasing.** OpenCC `twp` changed 28% of 1,041 real dictations, many wrongly (文件→檔案, 權限→許可權, 支持→支援). Vocabulary is left to the polish, which sees the sentence.

## Acceptance checks

- Unit: `capture::meter_tests` (recording outlives a dead stream; billing), `voice_typing::audio` (list/repair), `voice_typing::cue_guard`, `host.test.ts` (offline → recording → paste; offline for good → kept; quota → kept without retry; silence → recording deleted; no recording → bounded wait), `history.test.ts`.
- Manual: dictate, turn Wi-Fi off mid-sentence, keep talking, release. The whole dictation should appear once Wi-Fi is back, or be listed in the history with a working *Transcribe again*. Force-quit mid-dictation and relaunch: an `unsent` line with the right length should appear.
- Field: compare the `opening` log lines before and after the cue guard against the first words of the same dictations.
