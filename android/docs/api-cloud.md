# Cloud, auth and upload — public API

The `auth`, `cloud` and `upload` packages are everything the app needs to sign in
to Parley Cloud and get a finished meeting off the device. They mirror the iOS
app's contract exactly (`ios/ParleyKit/Sources/ParleyKit/CloudClient.swift`,
`ios/App/Parley/MeetingUploader.swift`); where iOS and the desktop app disagree,
iOS wins, because the phone is the precedent for a phone.

Base URL: `https://api.parley.tw` (`CloudClient.DEFAULT_BASE_URL`).
Everything is bearer-authenticated: `Authorization: Bearer <session token>`.

```
com.pathors.parley
  auth/    AuthManager, AuthCallback, CustomTabsLauncher
  cloud/   CloudClient, CloudException, CloudJson, ParleyHttp, Models.kt
  upload/  PendingUploadQueue, PendingUpload, MeetingUploader, DrainResult
```

## Wiring it up

```kotlin
val auth = AuthManager(context)          // token in Preferences DataStore
val cloud = auth.cloudClient()           // bearer + 401 → clearSessionIfMatches(rejectedToken)
val uploader = MeetingUploader.create(context, cloud)
```

One `AuthManager` and one `CloudClient` per process. `ParleyHttp.shared` is the
single OkHttp client (one connection pool for auth, sync and uploads).

## Sign-in

Custom Tab → hosted page on our origin → deep link back with the token. The app
never sees a credential; Google and Apple work because the Custom Tab shares the
browser session.

```kotlin
CustomTabsLauncher.launchSignIn(context, auth)      // opens signInUrl()

// MainActivity.onCreate / onNewIntent — only a link arriving now
// (AuthCallbackGate), cleared from the intent once read, handled on appScope:
when (val result = auth.handleAuthCallback(intent.data ?: return)) {
    is AuthCallback.Success -> { /* token persisted; refresh cloud.me() */ }
    is AuthCallback.Failure -> showError(result.reason)   // an error CODE, not copy
    AuthCallback.Ignored -> { /* not our URI */ }
}
```

| Member | Notes |
| --- | --- |
| `signInUrl(callback = "parley://auth-callback")` | `https://api.parley.tw/sign-in?to=<callback>`. The param is **`to`** — the backend's `validReturnTarget` (cloud `src/signin.ts`) reads `to` and allows any `parley://` target or an http loopback, falling back to `parley://auth-callback`. |
| `isAuthCallback(uri)` | `parley://auth-callback` (the manifest intent filter) and `parley://auth/…` (the iOS form) both count. |
| `handleAuthCallback(uri)` | Extracts `?token=`, persists it. `?error=` → `Failure(code)`; no token → `Failure("no_token_in_callback")`; a storage `IOException` → `Failure("token_storage_failed")`. The app then confirms a stored token with `GET /me` (`AppContainer.completeSignIn`, iOS `completeSignIn`): a 401 or no user discards it. The sign-in screen never shows the code — `SignInError` maps every failure to "Sign-in didn't finish", and `access_denied` (backing out of a provider's consent screen) to nothing. |
| `tokenFlow: Flow<String?>` / `isSignedIn: Flow<Boolean>` | Whether a token is **stored** — not whether it is valid. |
| `currentToken(): String?` | One-shot read. |
| `saveToken(token)` | Persist directly (debug token adoption). |
| `clearSession()` | Forget locally, unconditionally (sign-out, account deletion). |
| `clearSessionIfMatches(token)` | Forget locally only if `token` is still the stored one. Wired to `CloudClient`'s 401 hook, which passes the token the rejected request carried — so a late 401 from before a re-sign-in cannot sign the new session out. |
| `signOut()` | Clears locally **first**, then best-effort `POST /auth/sign-out`. Desktop order: a failed revoke must never leave the app looking signed in. |

The token lives in a Preferences DataStore at
`filesDir/datastore/parley_auth.preferences_pb` — app-private, and excluded from
backup by `android:allowBackup="false"`. (iOS uses the Keychain; Android has no
equivalent that survives a reinstall, and the session is cheap to re-establish.)

**Signed-in ≠ online.** `isSignedIn` only says a token exists. Confirm with
`cloud.me()`, and sign out **only** on a 401 — a network error must keep the
session, or a subway ride looks like a logout (iOS `AppState.refreshSession()`).

## CloudClient

All methods are `suspend` and throw `CloudException` on a non-2xx response.

| Method | HTTP |
| --- | --- |
| `me(): CloudUser?` | `GET /me` → `{ user, activeOrganizationId }`. **Null user is a 200**, not an error — that is how "is this token still good?" is asked. |
| `usage(): HostedQuota` | `GET /me/usage` |
| `listRecordings(): List<RecordingSummary>` | `GET /recordings` → `{ recordings }` |
| `recordingMeta(id): RecordingMeta` | `GET /recordings/{id}/meta` |
| `downloadAudio(id, destination: File)` | `GET /recordings/{id}/audio`, streamed to disk via a `.part` file |
| `uploadAudio(id, ogg: File)` | `PUT /recordings/{id}/audio`, `Content-Type: audio/ogg`, raw file body |
| `startAudioMultipart(id)` | `POST /recordings/{id}/audio/multipart` → `{ uploadId, partSize }`; used by `MeetingUploader` instead of the single PUT for audio over 64 MiB (the edge refuses bodies over 100 MB) |
| `uploadAudioPart(id, uploadId, partNumber, file, offset, length)` | `PUT /recordings/{id}/audio/multipart/{uploadId}/{partNumber}`, a 32 MiB range of the file streamed from disk with `Content-Length` → `{ partNumber, etag }`; 408 retry the part, 404 `no_such_upload` start over |
| `completeAudioMultipart(id, uploadId, parts)` | `POST /recordings/{id}/audio/multipart/{uploadId}/complete` with `{ parts: [{ partNumber, etag }] }` → `{ ok, size }`; 400 `invalid_parts` |
| `abortAudioMultipart(id, uploadId)` | `DELETE /recordings/{id}/audio/multipart/{uploadId}` |
| `pushRecording(id, summary, meta): Double?` | `POST /recordings/{id}` `{summary, meta}` → server `updatedAt` |
| `deleteRecording(id)` | `DELETE /recordings/{id}` |
| `refileRecording(id, folderId, summary?)` | `GET /recordings/{id}/meta`, then `POST /recordings/{id}` with the fresh meta and summary carrying the new `folderId` — an explicit `null` in **both** halves to un-file; `updatedAt` never echoed back |
| `shareRecording(id, orgId, folderId?)` | `POST /recordings/{id}/share` `{orgId, folderId?}` — server-side copy into an org. Not idempotent (a new org-side id per call) |
| `listFolders(): List<CloudFolder>` | `GET /folders` → `{ folders }` (filter `orgId == null` for the personal ones) |
| `createFolder(name, id?, createdAtMs?): CloudFolder` | `POST /folders` `{id, name, createdAt}` — the id is a client-minted lowercase UUID, so a retry re-syncs the same folder; a `{ folder }` response is used when present |
| `myOrgs(): List<CloudOrg>` | `GET /orgs/mine` → bare array, each with the caller's `role` (`owner` / `admin` / `member`); a non-array reads as none |
| `createOrg(name): CloudOrg` | `POST /auth/organization/create` `{name, slug}` — name trimmed, slug from `OrgSlug.make` (ASCII words, hyphenated, ≤ 32 chars, `org` when none, plus a 6-char random suffix); the caller becomes owner |
| `myInvitations(now = Instant.now()): List<CloudInvitation>` | `GET /auth/organization/list-user-invitations` → bare array or `{ invitations }`; only `pending` ones not expired at `now` are returned; `expiresAt` read as ISO string or epoch ms; any other shape reads as none |
| `acceptInvitation(id)` | `POST /auth/organization/accept-invitation` `{invitationId}`; the response is not read — re-list `myOrgs()` |
| `orgRecordings(orgId)` | `GET /orgs/{orgId}/recordings` → `{ recordings }` |
| `orgRecordingMeta(orgId, id)` | `GET /orgs/{orgId}/recordings/{id}/meta` |
| `orgFolders(orgId)` | `GET /orgs/{orgId}/folders` → `{ folders }` |
| `deleteOrgRecording(orgId, id)` | `DELETE /orgs/{orgId}/recordings/{id}` — uploader, owner or admin; 403 otherwise |
| `moveOrgRecordingToFolder(orgId, id, folderId?)` | `PATCH /orgs/{orgId}/recordings/{id}/folder` `{folderId}` (explicit `null` = org root) |
| `signOut()` | `POST /auth/sign-out` (prefer `AuthManager.signOut()`) |
| `deleteAccount()` | `DELETE /me` — permanent account deletion. See below. |
| `submitFeedback(body): String?` | `POST /feedback`, `multipart/form-data`: a `payload` JSON field and an optional `screenshot` JPEG part (`feedback/FeedbackMultipart`). Bearer attached when signed in, anonymous otherwise. Idempotent on the payload's client-minted `id`. A 401 here **never** fires `onUnauthorized`. See "Problem reports" below. |

**Ordering rule:** audio is uploaded **before** the summary/meta push, always. A
row claiming `hasAudio` before its blob exists 404s the download on every other
device. `MeetingUploader` already does this; hand-rolled push paths must too.

**Move semantics** (the desktop's and iOS's): a personal folder move is a meta
re-push; an org folder move is the dedicated `PATCH`; "share to organization" is
`shareRecording`; "move to organization" is `shareRecording` *then*
`deleteRecording`, never the other order, so a failure half-way leaves the
original. Creating an organization and joining one by invitation are here for
onboarding; managing an organization (inviting, roles, renaming, deleting) is
not in this client.

### Deleting the account

`deleteAccount()` erases the user row and everything cascading from it (sessions,
linked providers, usage, memberships, personal folders) plus every recording blob
under the account's R2 prefixes. Irreversible — no tombstone, nothing to restore.
Google Play requires this route in-app for any app that offers account creation;
`AccountSheet` is where it is surfaced, behind a two-step confirmation.

The session is dead when it returns, so the caller **clears** local auth rather
than signing out — there is nothing left to revoke — and empties the pending
queue, which now has no account to upload into:

```kotlin
cloud.deleteAccount()
uploadQueue.clear()
auth.clearSession()          // flips `isSignedIn` → the sign-in wall returns
```

The one refusal worth handling separately is `ownsOrganizations`: the backend
returns 409 `owned_organizations` while the account still owns a shared
workspace, because deleting it silently would take other members' recordings
with it. It has to be transferred or deleted first (today, from the desktop app).
Retrying will never clear it, so say that instead of "try again".

### Errors

`CloudException(status, message, code)` — `code` is the backend's own
`{ code }` / `{ error }`.

| Status | Property | Meaning |
| --- | --- | --- |
| 401 | `isAuthExpired` | Session is dead. `onUnauthorized` has already fired (→ `clearSessionIfMatches(rejectedToken)`); show the sign-in wall. |
| 402 | `isQuotaExhausted` | Hosted quota gone. Not retryable until `HostedQuota.periodResetTs`. |
| 403 | `isForbidden` | Resource-level. **Never** sign the user out — the session is fine. |
| 404 | `isNotFound` | |
| 409 `owned_organizations` | `ownsOrganizations` | `DELETE /me` only. The account still owns a shared organization; transfer or delete it first. Never retryable. |
| 0 / 5xx / 408 / 429 | `isRetryable` | Worth another attempt. |

`status == 0` means the failure never reached HTTP (unparseable body). Plain
`IOException`s (DNS, socket) come through unwrapped.

### `X-Parley-Client`

Every request to the cloud — REST and the STT WebSocket upgrade — carries
`X-Parley-Client: android/<versionName> (<versionCode>)`, e.g.
`android/1.16 (9)`, so the cloud can stamp recordings and STT sessions with the
build that made them. It is added by one OkHttp interceptor
(`kit/ParleyClientHeader`), installed on `ParleyHttp.shared` and on the relay's
own client; the value is set once in `Application.onCreate`. No call site sets
it, so none can forget it.

### Hosted AI: the task endpoint

Every hosted LLM call is one Parley Cloud **task**:
`POST v1/ai/<taskId>/chat/completions`. The cloud is not a generic completion
API: it builds the system prompt, the output schema, the model lane and the
limits itself from the task registry (`shared/ai-tasks/tasks.generated.json`,
generated from the desktop's prompt builders), so **the prompts live on the
server, not in the app**. The phone sends only the feature's input and a
descriptor of which prompt variant it wants:

```json
{
  "model": "parley-smart",
  "messages": [{ "role": "user", "content": "<the stage's user message>" }],
  "parley_task": { "version": 1, "params": { "lens": "decision", "mode": "replay", "language": "en" }, "slots": {} }
}
```

`model` is ignored by the server (it names the lane for logs); there is no
system message, no `temperature`, no `max_tokens`, no `response_format`. The
descriptor is `kit/AiTask` — built only through its factories, one per task —
and `kit/CloudChat.requestBody` writes the body; `CloudClient.chatCompletion`
(and `studyChat`, the long-read-timeout variant for the study stages) is only
the transport.

| Phone pass | Task | Params | Slots |
|---|---|---|---|
| Study: meeting kind | `meeting_kind` | — | — |
| Study: findings | `timeline` | `lens`, `mode=replay`, `language` | — |
| Study: action items | `action_items` | `lens`, `language` | — |
| Study: brief | `report` | `lens`, `language` | — |
| Study: delivery | `delivery` | `mode=post`, `language` | — |
| Filing suggestion | `filing` | `language` | — |
| Dictation cleanup | `polish` | `style=tidy` | `terms` (protected words, ≤ 30) |
| Onboarding mic check | `summarize_intro` | `language` | — |

`lens` is `AnalysisLens.wire` (`decision` / `opportunity` / `adversarial`);
`language` is `zh-TW` for a Traditional Chinese UI, else `en`.
`AiTaskContractTest` checks every combination the factories can produce
against the registry: the task exists at that version and is not retired, the
feature matches, the params form an existing variant, the lane matches, and
every slot is declared.

The task API's own refusals arrive as a `CloudException` with that `code`:
404 `unknown_task`, 410 `task_version_retired`, 400 `invalid_task_params`,
413 `payload_too_large`, 429 `task_daily_limit`. None is retried — `ChatGate`
retries a 429 only when it is not `task_daily_limit` — and each lands where any
other failure does: a study stage fails as `SERVER`, the filing pass, the
cleanup and the mic check keep what the user already has.

When the AI provider blocks access to the model in the user's country or
region, the task endpoint returns HTTP 451 with `{"error":"region_blocked"}`.
`ChatGate` skips retries. Study stages and the keyboard show a localized
notice, and dictation still inserts the original text.

### `X-Parley-Feature`

Every task call also carries `X-Parley-Feature`, the product feature it bills
to (the task's registry `feature`, `AiTask.feature`), so the cloud can
attribute LLM credit usage per feature: the dictation cleanup sends
`voice_typing`, the filing pass, the mic check and the study stages `meeting`,
the brief `report`. `CloudClient` puts it on the wire.

### Problem reports

`feedback/FeedbackCenter` is the one door. A report is a
`FeedbackPayload` — `{ id, trigger, recordingId?, message?, tags, diagnostics }`
— written to `filesDir/FeedbackQueue/` (max 20, oldest dropped; screenshot beside
it as `{id}.jpg`) **before** it is sent, then flushed at launch, on a validated
network or a foreground (`AutoSync`), after sign-in, and right after it is made.
A 400/413 drops the report; anything else stops the pass and keeps the queue.

`trigger` is one of `empty_transcript`, `truncated_transcript`, `sync_failed`,
`mic_recovery`, `retranscribe`, `delete_failed`, `crash`, `screenshot`,
`manual`. `diagnostics` is the shared shape (app, os, device, context,
recentErrors, log, crash); the log is the in-process ring (`feedback/Log`)
scrubbed of tokens, emails and picked-file names, and never contains transcript
text. A `crash` report carries only app, os, device model and the crash.

## Uploading a finished meeting

```kotlin
val queuedId = uploader.finishAndUpload(
    audio = oggFile,                 // MOVED into the queue; do not reuse it
    title = "Meeting Aug 9, 3:20 PM",// display copy: the UI layer owns the strings
    durationMs = 92_500.0,
    segments = finals.map { TranscriptSegmentDto(it.id, it.source, it.speaker, it.text, true, it.startMs, it.endMs) },
    source = RecordingSource.LIVE,   // or UPLOAD for an imported file
)
```

- `enqueue(...)` persists `{id}.ogg` + `{id}.json` under `filesDir/PendingUploads/`
  **before** any network call and returns the id — or `null` when a *live* capture
  is shorter than 2 s (a misfire; iOS parity). An imported file is never dropped:
  importing it was explicit.
- Segments are filtered to finals, minus the tentative `"-tail"` segment.
- `drain(): DrainResult` uploads everything waiting, oldest first, 3 attempts per
  recording with 1 s / 2 s / 4 s backoff for transient failures (transport, 5xx,
  408, 429). What happens after that is `MeetingUploader.dispositionOf`, which
  departs from iOS `MeetingUploader.syncPending` in that **nothing is ever
  deleted on a failure**:
  - **401, 402, 403, 408, 425, 429, 5xx, transport** — something later clears it
    (signing in, the quota resetting, access, waiting, the network): the pass
    **stops** with the queue untouched, and the next drain picks up in order.
    402 is not retried within the pass either — one request, then stop.
  - **any other 4xx** (400, 404, 413, …) — waiting alone will not clear it: that
    recording is **parked** — manifest and audio kept, the manifest stamped with
    `parked = {httpStatus, firstRefusedAtMs, lastRefusedAtMs, refusals}` — and the
    pass carries on. Parked recordings are tried after the ordinary queue, only
    when due on `ParkedRetrySchedule` (1 h, 6 h, 24 h after the 1st/2nd/3rd
    refusal, then only by hand: tapping the row calls `retryNow(id)`), so they
    cannot jam the recordings behind them. This used to drop the recording,
    audio and all — and the server answers 400 to an upload body cut off
    mid-transfer, so a flaky network could delete a meeting.
  - **missing or empty audio file** — the manifest is dropped without a request
    (there is no audio to lose), pass carries on.

  iOS `isTerminal` drops a 402'd recording. Android deliberately keeps it: iOS's
  own importer promises the recording "will sync once the quota resets", and a
  drop breaks that promise, so the drop is treated as an iOS bug rather than a
  contract to mirror.

  Passes are serialized by an internal mutex, so calling it from several places
  is safe — the meeting that just ended, the system job, AutoSync and "Upload
  now" never push the same recording at once. `activity: StateFlow<UploadActivity>`
  reports every pass (running, how many have ended, the last `DrainResult`);
  the Library observes it to show a pass it did not start and re-read the queue
  when one ends.
- Files are otherwise deleted **only** after both cloud steps succeed. Drains run
  on app start, after sign-in, at the end of a meeting or an import, from "Upload
  now", and from `AutoSync` whenever a validated network comes back or the app
  returns to the foreground (debounced by `SyncDebouncer`: a network must hold
  for 3 s, and passes start at least 30 s apart). Nothing drains once the process
  is gone, except through `BackfillJob`: the same JobScheduler job that runs the
  transcript backfill drains the upload queue first, and it is scheduled after
  every drain and at the end of every meeting, with a network constraint.
- `DrainResult(uploaded, remaining, discarded, failure, refused, uploadedIds,
  parked)` — `signedOut` and `quotaExhausted` are convenience reads of
  `failure`. `discarded` counts manifests whose blob had vanished; `refused` maps
  the ids this pass parked to the refusal; `uploadedIds` is what actually reached
  the cloud. A caller that just queued a recording reads `uploadedIds` (via
  `meeting/UploadOutcome`), never `remaining`, before saying "synced".
- `pendingCount()` backs a "N waiting to upload" badge.
- **Where it goes.** `EnqueueRequest.destination` (a `SaveDestination`) wins,
  then `EnqueueRequest.folderId` (a personal folder), then the uploader's
  `defaultDestination` — wired to `SaveLocationStore`, the account sheet's
  "Default save location". It is resolved once, at enqueue, into the manifest's
  `folderId` / `shareOrgId` / `shareFolderId`.
- **Organization destinations** upload to the personal root exactly as always and
  then run a third step, `POST /recordings/{id}/share` into the org (and org
  folder). Order: audio → push → share. A transient or 401 share failure stops
  the pass and the whole (idempotent) upload is retried later; any other 4xx is
  swallowed, leaving the recording personal-only.

`PendingUploadQueue` is the durable store on its own if you need it directly
(`list()`, `remove(id)`, `audioFile(id)`, `count()`, `bytesOnDisk()`). Its methods
do blocking I/O; `MeetingUploader` is what dispatches them.

## Wire shapes

Numbers are epoch **milliseconds** (or millisecond durations). `EpochMillisSerializer`
writes integral values as integers, so a timestamp never goes out as
`1.7236E12` the way Kotlin's default `Double` encoder would.

Nulls are **omitted** on encode (`CloudJson` uses `explicitNulls = false`),
matching Swift's `encodeIfPresent` — this is what keeps a pushed summary
byte-identical to the one iOS sends. Fields equal to their default are still
sent (`encodeDefaults = true`): `findingsCount: 0` is part of the contract.

### `summary` — `RecordingSummary`

```jsonc
{
  "id": "9f2c…",             // lowercase UUID; the recording's global id
  "title": "Meeting Aug 9, 3:20 PM",
  "source": "live",          // "live" | "upload"
  "createdAt": 1723600000123,
  "durationMs": 92500,       // fractional when the sample count says so
  "speakerCount": 2,         // distinct "{source}-{speaker}" pairs, min 1 when there is speech
  "findingsCount": 0,        // 0 on upload; study writes re-derive it from the meta (below)
  "actionItemsCount": 0,
  "hasAudio": true,
  "snippet": "…",            // first 3 final lines joined by " ", capped at 120 chars
  "folderId": "…"            // omitted at the personal root on upload; explicit null when un-filing
  // "updatedAt" is server-assigned; never pushed
}
```

### `meta` — the full entry (desktop `HistoryEntry`)

This is what `POST /recordings/{id}` stores in R2 and what the desktop reads back
as a history entry, so the key names are load-bearing.

```jsonc
{
  "id": "9f2c…",
  "title": "Meeting Aug 9, 3:20 PM",
  "source": "live",
  "createdAt": 1723600000123,
  "durationMs": 92500,
  "segments": [
    {
      "id": "mix-0",         // "{source}-{index}"; the "-tail" segment is never persisted
      "source": "mix",       // a phone has one mic; speaker identity comes from diarization
      "speaker": 0,          // 0 = unknown/single
      "text": "…",
      "isFinal": true,       // always true here — only finals are persisted
      "startMs": 0,
      "endMs": 4200
    }
  ],
  "speakerNames": {},        // "{source}-{speaker}" → user-assigned name
  "findings": [],
  "actionItems": [],
  "meetingContext": "",
  "meetingBatna": "",
  "meetingTarget": "",
  "meetingFloor": "",
  "audio": "audio.ogg",
  "analyzed": false,         // the findings/action-items pipeline has not run
  "folderId": "…",           // on upload, written ONLY when set — absent means the personal root.
                             // A re-file writes it always, null to un-file (RecordingMeta.withFolderId).
  "agenda": [                // ONLY for a meeting started from a meeting draft with an agenda
    { "id": "…", "text": "…", "done": true, "doneBy": "user" }
                             // desktop TodoItem: doneBy / doneAtMs / aiDismissed only when set
  ]
}
```

The analysis fields are written empty rather than omitted: the desktop reads this
object straight into a `HistoryEntry`, and `analyzed: false` is what tells it the
pipeline still owes a pass. `analyzed` cannot be inferred from the empty arrays —
a short, clean meeting legitimately analyzes to zero of both.

### The study fields Android writes

Android now runs the desktop's study stages itself (`study/StudyPass`, see
`app-structure.md`) and writes their results into the same meta fields the
desktop does, each through one `editRecordingIf` read-modify-write (so unknown
fields survive, and a field another device filled meanwhile is kept rather
than overwritten):

| Stage | Fields written | Shape |
|---|---|---|
| findings | `findings`, `meetingKind` | desktop `TimelineEvent[]` (`id`, `atMs`, `side`?, `category`?, `severity`, `source`, `evalIds`?, `title`, `detail`, `resolved`?, `resolution`?); kind `internal` / `sales` / `pricing` / `rivalry`, or null |
| action items | `actionItems`, `analyzed: true` | desktop `ActionItem[]` (`id`, `text`, `done`, `linkedEventId`, `atMs`, `severity`?) |
| brief | `brief` + `briefFailed: false`, or `briefFailed: true` | markdown with `[m:ss]` citations |
| delivery | `deliveryAssessment` | `{ tone, toneEvidence, fillers: { level, examples, note }, pace, summary }` |

The summary pushed with each write is `RecordingSummary.fromMeta(meta)`, so
`findingsCount` / `actionItemsCount` follow the arrays just written. The phone
never writes `speechRateHz` (it has no acoustic measurement) and never sets a
`meetingKind` that is already there.

Reading back, `RecordingMeta` keeps the **raw** `JsonObject` rather than a typed
class, exactly as iOS keeps a dictionary: the desktop writes fields the phone
knows nothing about (`brief`, `intel`, `deliveryAssessment`, `companyId`,
`meetingType`, …) and a phone-side re-push must not silently drop them. Use
`withFolderId(...)` to change one field and keep the rest verbatim. Typed reads:
`id`, `title`, `source`, `createdAt`, `durationMs`, `analyzed`, `audio`,
`hasAudio`, `folderId`, `speakerNames`, `segments`, `speakerKey(seg)`,
`speakerName(seg)`, and for the study `meetingKind`, `meetingBatna` /
`meetingTarget` / `meetingFloor`, `brief`, `briefFailed`,
`deliveryAssessment`, `speechRateHz`; the study's writers are `withFindings`,
`withActionItems`, `withBrief`, `withBriefFailed`, `withDeliveryAssessment`.

Speaker *labels* ("You" / "Them" / "Speaker N") are display copy and stay in the
UI layer, which owns the bilingual string table; `speakerName()` returns only the
user-assigned name, or null.

### `GET /me/usage` — `HostedQuota`

`plan`, `sttSecondsUsed`, `sttSecondsLimit`, `llmCreditsUsed`, `llmCreditsLimit`,
`periodResetTs`, plus the derived `sttSecondsRemaining`. The server also returns
`llmTokensUsed` / `llmTokensLimit` for back-compat; iOS ignores them and so do we.

## Deviations from iOS, and why

| | iOS | Android |
| --- | --- | --- |
| Token store | Keychain | Preferences DataStore (app-private; no Android equivalent survives reinstall) |
| Callback URL | `parley://auth/cb` | `parley://auth-callback` (the manifest filter; the backend accepts any `parley://`) |
| `source` | always `"live"` | `"live"` or `"upload"` — Android imports audio files |
| Queue manifest | `{id, startedAt, durationMs, segments, defaultSave}` | `{id, title, source, startedAtMs, durationMs, segments, folderId, shareOrgId, shareFolderId}` — the title is carried (an import is named after its file, and copy belongs to the UI); `defaultSave` is flattened into the personal folder plus the org copy to make |
| Share refused after upload | 403 stops the pass (retried later) | any 4xx other than 401/408/429 is swallowed and the recording stays personal — it has already uploaded, and a stop-at-first-failure queue must not be held by a membership change |
| Short recordings | dropped under 2 s | dropped under 2 s **for live capture only** — silently discarding a file the user deliberately imported would be a bug |
| Audio upload | whole file in memory | streamed from disk |
| Retries | one attempt per drain | 3 attempts with backoff for transient failures, then stop-or-park — a refusal parks the recording, never drops it |
| 402 on upload | dropped (`isTerminal`) | **kept**, pass stops — iOS's importer promises it "will sync once the quota resets"; the iOS drop is a bug |
| Segment type | `ParleyKit.TranscriptSegment` | `cloud.TranscriptSegmentDto` — a wire DTO, deliberately separate from the `:parleykit` STT type so the on-the-wire names stay pinned. Map at the call site. |
