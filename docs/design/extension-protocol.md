# Parley desktop extension protocol v1

A desktop extension is a separate program that Parley starts on the user's
computer and talks to over its stdin/stdout with JSON-RPC 2.0, one message per
line. Through it an extension can hear about meetings and recordings, add a
live transcript or audio source to the meeting that is recording, import whole
recordings, and put buttons and a status line into Parley's UI — without any
change to Parley's source.

The same manifest, the same event body (`{ type, data }`) and the same import
body are used by cloud extensions (`hosts.cloud`, `POST /v1/recordings`), so one
extension can ship both a desktop and a cloud host. This document covers the
desktop host only.

The implementation is the ground truth: `src-tauri/src/extensions.rs` and
`src-tauri/src/extensions/{manifest,rpc,host,live,registry,signing}.rs`. A
working example lives in [`examples/hello-extension`](../../examples/hello-extension).

**Contents:** [Overview and lifecycle](#overview-and-lifecycle) ·
[Packages and signing](#packages-and-signing) · [Manifest](#manifest) ·
[Process environment and `initialize`](#process-environment-and-initialize) ·
[Framing](#framing) · [Parley → extension](#parley--extension) ·
[Extension → Parley](#extension--parley) · [Live sources](#live-sources) ·
[Errors](#errors) · [Limits](#limits) · [Release operations](#release-operations)

---

## Overview and lifecycle

```
 install ──► start ──► initialize ──► events / calls … ──► shutdown ──► exit
 (signed      (process   (Parley's       (both directions,     (notification;
  package or   spawned)   first request)  any order)            2 s, then kill)
  dev folder)
```

1. **Install.** The user picks a signed package, or — with developer mode on —
   a folder. Parley validates the manifest, shows the permissions (`scopes`) it
   asks for, and on agreement records the grant. A package is extracted to
   `packages/<id>/`; a folder is run in place.
2. **Start.** Parley starts every enabled extension at app launch, right after
   install or re-enable, and (for folders) when developer mode is turned on.
3. **Handshake.** Parley's first message is the `initialize` request. The
   extension is shown as *running* once it answers.
4. **Running.** Parley sends `event` notifications; the extension calls
   methods (`recordings.import`, `live.*`, `ui.status`).
5. **Crash and restart.** If the process exits or closes its stdout, Parley
   starts it again after 1 s, 2 s, 4 s, … up to 60 s. A run shorter than 10 s
   counts as a quick failure; after **5 quick failures in a row** Parley stops
   trying and shows the extension as crashed until the user re-enables it. A
   run of 10 s or more resets the count and the backoff.
6. **Stop.** On disable, uninstall, upgrade or app quit, Parley sends the
   `shutdown` notification, waits up to **2 s** for the process to exit, then
   kills it. Every live stream of the extension is closed first.
7. **Uninstall** removes the extracted package (never a development folder),
   the extension's data directory and its log.

Parley's state for an extension is one of `starting`, `running`, `restarting`,
`crashed`, `stopped`.

## Packages and signing

Outside developer mode Parley installs only packages signed by a key it trusts.

| Item | Rule |
|---|---|
| Package | A zip archive, conventionally named `<id>-<version>.parleyext`, with `manifest.json` **at its root** (not inside a top-level folder). At most 512 MiB. |
| Signature | A file next to the package named `<package file name>.sig` (e.g. `hello-0.1.0.parleyext.sig`) whose content is the base64 (standard alphabet) of the 64-byte **Ed25519** signature over the package's **exact bytes**. Surrounding whitespace is ignored. |
| Trust | The signature must verify against one of the public keys bundled in the app (`TRUSTED_KEYS` in `src-tauri/src/extensions/signing.rs`). It is checked before the archive is opened, and again at install. |
| Contents | Every regular file is extracted. Paths that would leave the extension's folder refuse the whole package; symbolic links are skipped. On macOS and Linux a file's Unix mode is kept (masked to `0755`), and `hosts.desktop.command` is made executable if it is not. |
| Upgrade | Installing a package whose `id` is already installed replaces it: the running copy is stopped, the new files are fully extracted, then swapped in. The data directory is kept. |

Packages are produced with [`scripts/sign-extension.ts`](#release-operations).

### Developer mode

**Settings › Extensions › Developer mode** lets the user load a local folder that
contains `manifest.json`:

- The folder is run in place; nothing is copied, and uninstalling never deletes it.
- Its manifest is re-read at every start. If it now asks for a scope that was not
  granted at install, the extension is not started ("reinstall it"). Changes to
  `events` or `actions` within the granted scopes take effect at the next start
  (disable and enable it in Settings).
- Turning developer mode off stops every folder extension; turning it on starts
  them again.

### Files on disk

Under Parley's app data directory, `extensions/` holds:

| Path | What |
|---|---|
| `registry.json` | Installed extensions, granted scopes, enabled flags, the developer-mode switch. |
| `packages/<id>/` | An extracted signed package (the extension's root). |
| `data/<id>/` | The extension's own data directory, created before each start and passed to it. Kept across upgrades, removed on uninstall. |
| `logs/<id>.log` | The extension's stderr and Parley's notes about it (lines starting `parley:`), each prefixed with a UTC timestamp. Rotated to `<id>.log.1` at start when it exceeds 1 MB. |

## Manifest

`manifest.json`, UTF-8 JSON, at the root of the package or folder.

```json
{
  "id": "hello-extension",
  "name": { "zh-TW": "Hello 範例外掛", "en": "Hello extension" },
  "publisher": "Example Inc.",
  "version": "0.1.0",
  "description": { "zh-TW": "示範外掛。", "en": "A sample extension." },
  "scopes": ["events:subscribe", "live:source", "recordings:import"],
  "events": ["meeting.started", "meeting.stopped", "recording.saved", "action.invoked"],
  "actions": [
    { "id": "import-sample", "on": "recording",
      "label": { "zh-TW": "匯入範例逐字稿", "en": "Import sample transcript" } }
  ],
  "hosts": {
    "desktop": { "command": "bin/hello-extension.mjs", "args": [], "platforms": ["macos", "linux"] },
    "cloud": { "eventsUrl": "https://example.com/parley/events" }
  }
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `id` | string | yes | 2–63 characters of `a-z`, `0-9`, `-`; first character a letter or digit. Becomes a folder name and the live source label `ext:<id>`. |
| `name` | localized text | yes | Both `zh-TW` and `en`, each non-empty after trimming, at most 80 characters. |
| `publisher` | string | no | Shown on the install sheet. |
| `version` | string | no | Free-form; shown in Settings. |
| `description` | localized text | no | Both languages, at most 400 characters each. |
| `scopes` | string[] | no | Each one of the [scopes](#scopes). |
| `events` | string[] | no | Each one of the [events](#events). Non-empty requires the `events:subscribe` scope. `draft.upcoming` requires `drafts:read`. |
| `actions` | action[] | no | Buttons Parley draws. Non-empty requires the `action.invoked` event. |
| `actions[].id` | string | yes | 1–64 characters, unique within the manifest. |
| `actions[].on` | string | yes | `draft`, `recording` or `live` (the recording-in-progress screen). |
| `actions[].label` | localized text | yes | Both languages, at most 40 characters each. |
| `actions[].requires` | string[] | no | Fields of the context object that must be present and non-empty for the button to be enabled, e.g. `["meetingUrl"]` on a draft. |
| `hosts.desktop` | object | yes (here) | A manifest without it does not install on the desktop. |
| `hosts.desktop.command` | string | yes | The executable, relative to the extension's root. No absolute path, no drive prefix, no `..`. Must exist as a file. |
| `hosts.desktop.args` | string[] | no | Extra arguments passed to `command`. |
| `hosts.desktop.platforms` | string[] | yes | Each one of `macos`, `windows`, `linux`; must include the platform Parley runs on, or the install is refused ("this extension does not run on …"). |
| `hosts.cloud` | object | no | The cloud host's settings. The desktop keeps it unchanged and does not use it. |

Localized text is `{ "zh-TW": "…", "en": "…" }`. Both entries are required;
the Traditional Chinese entry is first-class, not a fallback. Lengths count
Unicode characters. Unknown top-level fields are ignored.

Validation stops at the first violation, whose message is shown on the install
sheet.

### Scopes

| Scope | Grants |
|---|---|
| `events:subscribe` | Receiving the events listed in `events`. |
| `drafts:read` | The `draft.upcoming` event, and the full draft in `action.invoked` (without it, only `{ id }`). |
| `recordings:import` | `recordings.import`. |
| `live:source` | `live.attach`, `live.push`, `live.detach`. |

`ui.status` needs no scope. The scopes granted are the ones the manifest
declared when the user installed it.

## Process environment and `initialize`

Parley starts `<root>/<hosts.desktop.command>` with `hosts.desktop.args`:

| | |
|---|---|
| Working directory | The extension's root (`packages/<id>/` or the development folder). |
| stdin | Messages from Parley. |
| stdout | Messages to Parley. **Nothing else may be written here.** |
| stderr | Free text; each line goes to `logs/<id>.log`. |
| Environment | Parley's own environment, plus the variables below. On macOS and Linux, `PATH` is the user's login-shell `PATH` (read once, with a short timeout), because an app opened from the Dock only has `/usr/bin:/bin:/usr/sbin:/sbin`; that lets a `#!/usr/bin/env node` script find an interpreter installed with Homebrew or nvm. If the shell can't be read, the app's own `PATH` is passed through. A packaged extension should still ship an executable rather than rely on an interpreter being installed. |
| Windows | Started without a console window. `command` should be a `.exe`. |

| Variable | Value |
|---|---|
| `PARLEY_EXTENSION_ID` | The manifest `id`. |
| `PARLEY_EXTENSION_DATA_DIR` | Absolute path of `data/<id>/`; exists when the process starts. Keep state and caches here. |
| `PARLEY_VERSION` | Parley's version, e.g. `0.37.14`. |

Parley sends `initialize` as soon as the process starts:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "protocolVersion":1,
  "parley":{"version":"0.37.14","platform":"macos"},
  "extension":{"id":"hello-extension","dataDir":"/Users/me/Library/Application Support/…/extensions/data/hello-extension",
               "grantedScopes":["events:subscribe","live:source","recordings:import"],
               "events":["meeting.started","meeting.stopped","recording.saved","action.invoked"]}}}
```

| Param | Meaning |
|---|---|
| `protocolVersion` | `1`, this document. |
| `parley.version` | Parley's version. |
| `parley.platform` | `macos`, `windows` or `linux`. |
| `extension.id` | The manifest `id`. |
| `extension.dataDir` | Same as `PARLEY_EXTENSION_DATA_DIR`. |
| `extension.grantedScopes` | The scopes the user granted. |
| `extension.events` | The events the manifest declares. |

Answer with any result object (for example `{}` or `{ "name": …, "version": … }`;
its content is not used today). The `id` is a number unique within this Parley
process; echo it as given.

No `event` is sent before you answer `initialize`: Parley starts delivering
events and button presses once your answer arrives. Answering with an error
records `initialize failed: …` as the extension's last error in Settings and
stops the extension (it is not restarted until the user enables it again).

## Framing

- Every message is one JSON object, UTF-8, followed by `\n`, in both directions.
  Parley trims surrounding whitespace (so `\r\n` is fine) and skips blank lines.
- Every message carries `"jsonrpc": "2.0"`.
- A message with `method` and a non-null `id` is a **request** and is answered
  with `result` or `error` carrying the same `id`. A message with `method` and no
  `id` (or `"id": null`) is a **notification** and is never answered.
- A message with `id` and `result` or `error` and no `method` is a **response**.
- Ids are any JSON value you choose, echoed verbatim. Parley's requests and
  yours use independent id spaces.
- Parley handles your requests concurrently; answers may come back in a
  different order than the requests went out.
- A notification that fails (bad params, missing scope) gets no answer; the
  failure is only written to Parley's app log. Use requests while developing.
- Batches (JSON arrays) are not supported.
- A line that is not valid JSON is answered with error `-32700` and `"id": null`;
  a JSON value that is not a JSON-RPC message with error `-32600` (with its `id`
  when one could be read).
- A line longer than **16 MiB** ends Parley's reading of stdout; the process is
  then treated as gone (killed and restarted).

## Parley → extension

| Method | Kind | Params |
|---|---|---|
| `initialize` | request | See [above](#process-environment-and-initialize). |
| `event` | notification | `{ "type": <event name>, "data": { … } }` |
| `shutdown` | notification | `{}`. Exit within 2 s; Parley kills the process after that. |

```json
{"jsonrpc":"2.0","method":"event","params":{"type":"meeting.started","data":{"meetingId":"…","startedAt":"2026-12-09T06:00:00.000Z","app":"Google Chrome"}}}
{"jsonrpc":"2.0","method":"shutdown","params":{}}
```

### Events

An extension receives an event only when it declares it in `events`, holds
`events:subscribe`, and its process is running at that moment. Events are not
queued or replayed for a stopped extension.

| Event | Sent when | Extra scope |
|---|---|---|
| `meeting.started` | A meeting starts recording. | — |
| `meeting.stopped` | The recording meeting stops (saved or cancelled). | — |
| `recording.saved` | A recording is saved to the library (live, uploaded, or imported by an extension). | — |
| `recording.analyzed` | A recording's analysis is written. | — |
| `draft.upcoming` | A planned meeting (draft) is about to start. | `drafts:read` (required to declare it) |
| `action.invoked` | The user pressed one of **this extension's** buttons. Sent only to the extension that declared the action. | `drafts:read` for the full draft |

Timestamps are RFC 3339 in UTC. Those produced by Parley's backend have
milliseconds: `2026-12-09T06:00:00.000Z`.

#### `meeting.started`

```json
{ "meetingId": "…", "startedAt": "2026-12-09T06:00:00.000Z", "app": "Google Chrome" }
```

| Field | Type | |
|---|---|---|
| `meetingId` | string | The meeting's id (also the id its saved recording will have). Pass it to `live.attach`. |
| `startedAt` | string | When recording started: zero on the meeting's timeline. |
| `app` | string \| null | The meeting app Parley detected, if any. |

#### `meeting.stopped`

```json
{ "meetingId": "…", "startedAt": "2026-12-09T06:00:00.000Z", "stoppedAt": "2026-12-09T06:45:12.345Z", "cancelled": false }
```

| Field | Type | |
|---|---|---|
| `meetingId` | string | |
| `startedAt` | string | |
| `stoppedAt` | string | |
| `cancelled` | boolean | `true` when the user discarded the recording. |

Every live stream of the meeting is already closed when this arrives.

#### `recording.saved`

```json
{ "recordingId": "…", "title": "Weekly sync", "startedAt": "2026-12-09T06:00:00.000Z",
  "durationMs": 2712000, "source": "extension", "extensionId": "hello-extension" }
```

| Field | Type | |
|---|---|---|
| `recordingId` | string | |
| `title` | string | |
| `startedAt` | string | RFC 3339. |
| `durationMs` | integer | |
| `source` | string | `live` (recorded in Parley), `upload` (a file the user imported) or `extension` (from `recordings.import`). |
| `extensionId` | string | Present when `source` is `extension`: which extension imported it. |

#### `recording.analyzed`

```json
{ "recordingId": "…", "title": "Weekly sync" }
```

#### `draft.upcoming`

```json
{ "draft": { "id": "…", "title": "Weekly sync", "startsAt": "2026-12-09T06:00:00.000Z",
             "endsAt": null, "meetingUrl": "https://meet.google.com/abc-defg-hij" } }
```

| Field | Type | |
|---|---|---|
| `draft.id` | string | |
| `draft.title` | string | |
| `draft.startsAt` | string \| null | RFC 3339. |
| `draft.endsAt` | string \| null | RFC 3339. |
| `draft.meetingUrl` | string \| null | The first video-call link (Google Meet, Zoom, Microsoft Teams, Webex) found in the draft's notes, or null. |

Sent when the draft's reminder fires (its reminder lead time before
`startsAt`).

#### `action.invoked`

```json
{ "actionId": "send-bot", "on": "draft",
  "draft": { "id": "…", "title": "Weekly sync", "startsAt": "…", "meetingUrl": "…" } }
```

| Field | Type | |
|---|---|---|
| `actionId` | string | The `actions[].id` that was pressed. |
| `on` | string | `draft`, `recording` or `live`, matching the action's `on`. |
| `draft` | object | When `on` is `draft`: the draft (same shape as in `draft.upcoming`) if the extension holds `drafts:read`, otherwise only `{ "id": … }`. |
| `recordingId` | string | When `on` is `recording`. |
| `meetingId` | string | When `on` is `live`: the recording meeting. |

## Extension → Parley

| Method | Scope | Params | Result |
|---|---|---|---|
| `recordings.import` | `recordings:import` | Import body | `{ id, source, extensionId, duplicate }` |
| `live.attach` | `live:source` | `{ meetingId?, kind, label }` | `{ streamId, source, … }` |
| `live.push` | `live:source` | `{ streamId, segments }` | `{ accepted }` |
| `live.detach` | `live:source` | `{ streamId }` | `{ detached: true }` |
| `ui.status` | — | `{ text, state? }` | `{}` |

Calling a method the extension lacks the scope for returns `-32001`; an unknown
method returns `-32601`.

### `recordings.import`

Saves a finished recording into the user's library. The params are the same
body as the cloud's `POST /v1/recordings`:

```json
{"jsonrpc":"2.0","id":9,"method":"recordings.import","params":{
  "externalId": "bot_8f2c", "title": "Weekly sync",
  "startedAt": "2026-12-09T06:00:00Z", "durationMs": 2712000,
  "platform": "google_meet", "meetingUrl": "https://meet.example.com/abc",
  "draftId": null, "folderId": null,
  "participants": [{ "name": "Alex Chen", "email": "alex@example.com" }],
  "segments": [{ "startMs": 0, "endMs": 4200, "speaker": "Alex Chen", "text": "Shall we start?" }]
}}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `segments` | array | yes | Non-empty. |
| `segments[].startMs`, `endMs` | integer | yes | Non-negative, `endMs >= startMs`, milliseconds from the start of the recording. |
| `segments[].text` | string | yes | |
| `segments[].speaker` | string \| null | no | The speaker's name. |
| `externalId` | string \| null | no | Your id for the recording. Imports are deduplicated on (extension id, `externalId`): importing the same `externalId` again returns the existing recording with `duplicate: true`. Without it there is no deduplication. |
| `title` | string \| null | no | |
| `startedAt` | string \| null | no | RFC 3339 (`YYYY-MM-DDTHH:MM:SS…`). |
| `durationMs` | integer \| null | no | Non-negative. |
| `platform`, `meetingUrl`, `draftId`, `folderId` | string \| null | no | |

Other fields of the cloud body (`participants`, `orgId`, `audio`, `platform`,
`meetingUrl`, `draftId`) are accepted and ignored on the desktop: it saves the
transcript only (audio upload is a cloud feature). The recording lands in the
user's library as source "extension", its lines on source `ext:<id>` with your
speaker names; `folderId` is used when it names one of the user's personal
folders, otherwise the recording goes to the root. It is analyzed when the user
first opens it. Saving needs Parley's main window to be running; if it does not
answer within 60 s the call fails with `-32003`.

Result:

```json
{ "id": "…", "source": "extension", "extensionId": "hello-extension", "duplicate": false }
```

The recording is saved by Parley's main window. Errors: `-32602` for an
invalid body, `-32003` when the save is refused or fails, or when it is not done
within **60 s** (for example, the main window is closed). A successful import is
followed by `recording.saved` with `source: "extension"`.

### `live.attach`

Opens a live source in the meeting that is recording. See [Live sources](#live-sources).

| Param | Type | Required | Rules |
|---|---|---|---|
| `meetingId` | string | no | When given, must be the meeting that is recording (else `-32002`). Pass the `meetingId` from `meeting.started` so a late call cannot attach to a newer meeting. |
| `kind` | string | yes | `transcript` or `audio`. |
| `label` | string | yes | The name Parley shows for this source, 1–40 characters after trimming. |

Result for `transcript`:

```json
{ "streamId": "s_1", "source": "ext:hello-extension" }
```

Result for `audio`:

```json
{ "streamId": "s_2", "source": "ext:hello-extension",
  "url": "ws://127.0.0.1:53124/live/s_2", "token": "9b1f…",
  "sampleRate": 16000, "channels": 1, "encoding": "s16le" }
```

Errors: `-32602` bad params; `-32002` no meeting is recording, or `meetingId`
names another meeting; `-32004` this extension already has an open stream of
that kind; `-32603` the local audio server could not start.

### `live.push`

Adds segments to a transcript stream.

```json
{"jsonrpc":"2.0","method":"live.push","params":{"streamId":"s_1","segments":[
  {"startMs":61200,"endMs":64900,"speaker":"Alex Chen","text":"Let's look at the numbers.","isFinal":true},
  {"id":"u7","startMs":65000,"endMs":66100,"speaker":"Mei Lin","text":"Before th…","isFinal":false}
]}}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `streamId` | string | yes | A transcript stream this extension opened. |
| `segments` | array | yes | May be empty. |
| `segments[].startMs`, `endMs` | integer | yes | Non-negative, milliseconds since the meeting's `startedAt`. An `endMs` before `startMs` is raised to `startMs`. |
| `segments[].text` | string | yes | |
| `segments[].speaker` | string | no | The speaker's name; trimmed, empty means none. |
| `segments[].isFinal` | boolean | no | Default `true`. `false` marks tentative text that a later segment replaces. |
| `segments[].id` | string \| number | no | Your id for the segment, at most 128 characters. A later segment with the same id replaces it in place: send tentative text and its final version under one id. |

Result: `{ "accepted": <number of segments> }`. Errors: `-32602` bad params, or
the stream is an audio stream; `-32005` unknown `streamId` (including a stream
already closed because the meeting stopped). `live.push` may be sent as a
notification to skip the answer.

### `live.detach`

`{ "streamId": "s_1" }` → `{ "detached": true }`. Closes the stream; `-32005`
when it is unknown or already closed.

### `ui.status`

Sets the short status line Parley shows under the extension's name in Settings.

| Param | Type | Rules |
|---|---|---|
| `text` | string, `{ "zh-TW"?, "en"? }` or null | At most 120 characters per string. An object may only have the keys `zh-TW` and `en`; give both. `null` clears the line. |
| `state` | string | `ok` (default), `busy` or `error`. |

Result `{}`; `-32602` for invalid params. The status is cleared whenever the
extension stops running (exit, restart, stop), so set it again after
`initialize`.

## Live sources

While a meeting records, Parley transcribes this computer's microphone (`me`)
and system audio (`them`). A live source adds one more source to that meeting,
named `ext:<id>`, labelled with the `label` given to `live.attach`. Its text
appears in the live view and is saved, searched and analyzed with the rest of
the meeting.

| | `transcript` | `audio` |
|---|---|---|
| The extension sends | Segments with `live.push` | Raw PCM over a local WebSocket |
| Transcribed by | The extension (or its service) | Parley, with the transcription service and settings the user chose for the meeting (the user's own provider and key, or Parley's hosted service) |
| Speaker names | Yes, per segment | As the user's provider labels them (no names) |
| Recorded into the meeting's audio | No | No |

### Rules common to both kinds

- **One stream per kind per extension** at a time: an extension may hold one
  transcript and one audio stream together. After `live.detach` it may attach
  again in the same meeting.
- **Streams belong to one meeting.** They end when the extension calls
  `live.detach`, when the meeting stops (before `meeting.stopped` is sent), or
  when the extension's process exits or is stopped. Nothing carries over to the
  next meeting: attach again on the next `meeting.started`.
- `live.attach` fails with `-32002` when no meeting is recording.
- Pausing the meeting pauses audio sources too.

### Transcript streams

- **Timestamps** (`startMs`, `endMs`) are milliseconds since the meeting's
  `startedAt` from `meeting.started` — not since the stream was attached, and not
  wall-clock time. Parley uses them as given.
- **Segment ids.** Each pushed segment becomes a transcript segment of source
  `ext:<id>`. Its id in Parley is
  - `ext:<id>~<streamId>:<your id>` when you give an `id`: a later segment with
    the same id (tentative or final) replaces it in place;
  - `ext:<id>~<streamId>-<n>` for a final segment without an id (numbered 0, 1,
    2 … in push order);
  - `ext:<id>~<streamId>-tail` for a tentative segment without an id: the
    stream has a single such tail, and each new one replaces it; the next final
    segment without an id removes it.

  Give tentative segments an `id` and finalize them under the same id; that is
  the unambiguous way to revise text.
- **Speakers.** Each distinct `speaker` name gets a stable number within the
  stream (1, 2, … in order of first appearance) and the name is carried along, so
  Parley labels the line with the name. A segment without a speaker has speaker 0.

### Audio streams

1. Call `live.attach` with `kind: "audio"`. The result carries `url`, `token`,
   `sampleRate` (16000), `channels` (1) and `encoding` (`s16le`).
2. Open a WebSocket to **`<url>?token=<token>`** (the server listens on
   `127.0.0.1` only). The token is single-use; a wrong or reused token, or a
   stream that is already closed, is refused with HTTP 403.
3. Send **binary** frames of raw 16 kHz, mono, signed 16-bit little-endian PCM,
   in real time (for example 100 ms = 3200 bytes per frame). Frames need not
   hold whole samples; an odd trailing byte is carried into the next frame. Text
   frames are ignored.
4. **Closing the socket ends the stream** (Parley detaches it). When the stream
   is closed from Parley's side (`live.detach`, the meeting stops), Parley closes
   the socket on the next frame you send.

Parley places the transcribed text on the meeting's timeline from the moment the
socket connected, so stream audio as it happens. The audio is transcribed but
not added to the meeting's recording. If the user's transcription service
refuses the stream (bad key, quota) and reconnecting cannot fix it, Parley shows
an error for that source and stops it; the meeting itself carries on. If the
transcription session cannot start at all, Parley closes the socket and
detaches the stream.

## Errors

| Code | Name | When |
|---|---|---|
| `-32700` | Parse error | A line that is not valid JSON. |
| `-32600` | Invalid request | Not a JSON-RPC 2.0 request, notification or response (missing `"jsonrpc": "2.0"`, a batch array, …). |
| `-32601` | Method not found | An unknown method. |
| `-32602` | Invalid params | Params fail validation; also `live.push` on an audio stream. The message says which field. |
| `-32603` | Internal error | Parley could not do it (e.g. the local audio server failed to start). |
| `-32001` | Scope not granted | The method needs a scope the extension did not declare and was not granted. |
| `-32002` | No active meeting | No meeting is recording, or `meetingId` is not the one recording. |
| `-32003` | Import failed | The import was refused or failed while saving, or was not saved within 60 s. |
| `-32004` | Stream exists | The extension already has a live stream of that kind. Call `live.detach` first. |
| `-32005` | Unknown stream | `streamId` is not one of this extension's open streams. |

Errors are `{ "code": <number>, "message": <string> }`; messages are English,
for logs and developers, not for end users.

## Limits

| Limit | Value |
|---|---|
| Protocol version | 1 |
| One line from the extension | 16 MiB (16 777 216 bytes) |
| Package size | 512 MiB |
| `id` | 2–63 characters, `a-z 0-9 -` |
| `name` / `description` / action `label` | 80 / 400 / 40 characters per language |
| Action `id` | 1–64 characters |
| `live.attach` `label` | 40 characters |
| `live.push` segment `id` | 128 characters |
| `ui.status` `text` | 120 characters per string |
| Live streams | 1 transcript + 1 audio per extension at a time |
| Live audio format | 16 kHz, mono, s16le |
| `recordings.import` save timeout | 60 s |
| `shutdown` grace | 2 s, then kill |
| Restart backoff | 1, 2, 4, 8, 16, 32, 60, 60 … s |
| Quick failure | a run shorter than 10 s; 5 in a row → crashed |
| Log rotation | over 1 MB at start → `<id>.log.1` |

## Release operations

For Pathors release operators.

- **The signing key** is an Ed25519 private key in PKCS#8 PEM form, kept in the
  team secret store under the env name **`PARLEY_EXTENSION_SIGNING_KEY`**. It
  never enters this repository, CI logs or an extension package. The variable
  may hold the PEM or just its one-line base64 body (the PKCS#8 DER); stores
  that mangle multi-line values should keep the one-line form.
- **The app bundles only public keys**: `TRUSTED_KEYS` in
  `src-tauri/src/extensions/signing.rs`, each the raw 32-byte Ed25519 public key
  in base64.
- **Sign a package** with `scripts/sign-extension.ts`:

  ```sh
  # key from the environment (preferred)
  PARLEY_EXTENSION_SIGNING_KEY="$(…from the secret store…)" \
    bun scripts/sign-extension.ts path/to/extension --out hello-extension-0.1.0.parleyext
  # or from a file
  bun scripts/sign-extension.ts path/to/extension --out hello-extension-0.1.0.parleyext --key-file key.pem
  ```

  It validates the manifest (the same rules as above, except the current
  platform), zips the folder (leaving out dotfiles such as `.DS_Store`, keeping
  executables at mode 0755; the output is byte-for-byte reproducible), signs the
  package bytes, writes `<out>.sig`, and prints the public key it signed with
  and whether that key is in `TRUSTED_KEYS`. Distribute the `.parleyext` and its
  `.sig` together; changing either byte of the package invalidates the signature.
- **Rotating the key:**
  1. Generate a new key (`openssl genpkey -algorithm ed25519 -out new.pem`) and
     store it in the secret store.
  2. Add its public key to `TRUSTED_KEYS` (run the script once with the new key
     to print it, or `openssl pkey -in new.pem -pubout -outform DER | tail -c 32 | base64`),
     keeping the old one, and ship a Parley release.
  3. Re-sign every published package with the new key.
  4. Once users are on that release and every package is re-signed, remove the
     old public key from `TRUSTED_KEYS` in a later release and retire the old
     private key.

  A compromised key is the exception: remove it from `TRUSTED_KEYS` at once and
  re-sign with a new key, accepting that packages signed with the old key stop
  installing until re-signed. (Already-installed extensions keep running: the
  signature is checked at install, not at every start.)
