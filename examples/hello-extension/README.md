# Hello extension

A minimal Parley desktop extension: one Node.js script, no dependencies. Use it
as a starting point, or to see the protocol in action. The protocol itself is
documented in [`docs/design/extension-protocol.md`](../../docs/design/extension-protocol.md).

## What it does

| When | It does |
|---|---|
| Parley starts it | Answers `initialize` and sets its status line ("Idle" / 待命中) with `ui.status`. |
| `meeting.started` | Calls `live.attach` with `kind: "transcript"` and label **Hello**, then pushes a segment every 2 s with `live.push`. Speakers alternate between two names; every third segment is first sent as tentative (`isFinal: false`, with an `id`) and finalized a second later under the same `id`. Timestamps are milliseconds since the meeting's `startedAt`. |
| `meeting.stopped` | Stops pushing. (Parley has already closed the stream.) |
| `recording.saved` | Logs it. |
| The **匯入範例逐字稿 / Import sample transcript** button on a recording | Calls `recordings.import` with a three-segment sample. It always uses the same `externalId`, so pressing the button again returns `duplicate: true` instead of creating a second copy. |
| `shutdown` | Stops and exits. |

Everything it logs goes to stderr, which Parley writes to the extension's log
(`<app data>/extensions/logs/hello-extension.log`). stdout carries protocol
messages only.

### Optional: stream audio instead

Set `HELLO_AUDIO_WAV` to a 16 kHz, mono, 16-bit PCM WAV file and the extension
attaches an `audio` stream instead: it opens the WebSocket Parley returns and
sends the file's PCM in real time (100 ms per frame). Parley transcribes it with
the transcription service the user configured, as one more source of the
meeting. Audio needs Node.js 22 or later (it uses the built-in `WebSocket`).

An extension inherits Parley's environment, so start Parley from a shell that
has the variable set, for example on macOS:

```sh
HELLO_AUDIO_WAV=/path/to/sample.wav /Applications/Parley.app/Contents/MacOS/Parley
```

To make a suitable file: `ffmpeg -i input.m4a -ar 16000 -ac 1 -c:a pcm_s16le sample.wav`.

## Run it in Parley (developer mode)

1. Install Node.js (18 or later; 22+ for the audio option) so that `node` is on
   the `PATH` Parley sees. The entry script starts with `#!/usr/bin/env node`,
   and an extension inherits Parley's environment. On macOS an app opened from
   the Dock or Finder gets only `/usr/bin:/bin:/usr/sbin:/sbin`, which does not
   include Homebrew's `node`; either start Parley from a terminal
   (`open -a Parley` keeps the Finder environment, so run the binary directly as
   shown below), or change the first line to an absolute path such as
   `#!/opt/homebrew/bin/node`. If the log says the process exited right away,
   this is the usual cause.
2. Make sure the script is executable: `chmod +x bin/hello-extension.mjs`.
3. In Parley, open **Settings › Extensions**, turn on **Developer mode**, and
   load this folder (`examples/hello-extension`). Parley runs it in place.
4. Start a meeting. A **Hello** source appears next to your microphone and
   system audio, and a line arrives every two seconds.
5. Open a saved recording and press **Import sample transcript**.

After editing `manifest.json`, install the folder again: Parley keeps the
permissions, events and buttons it recorded at install time, and will not start
a folder whose manifest asks for permissions that were not granted.

## Try it without Parley

The script only reads stdin and writes stdout, so you can drive it by hand:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"parley":{"version":"dev","platform":"macos"},"extension":{"id":"hello-extension","dataDir":"/tmp","grantedScopes":[],"events":[]}}}' \
  "{\"jsonrpc\":\"2.0\",\"method\":\"event\",\"params\":{\"type\":\"meeting.started\",\"data\":{\"meetingId\":\"m1\",\"startedAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"app\":null}}}" \
  | ./bin/hello-extension.mjs
```

You will see the `initialize` answer, a `ui.status` call and a `live.attach`
call on stdout. (Nothing answers the `live.attach`, so no segments follow.)

## Package and sign it

Installed extensions (outside developer mode) must be signed packages. Pathors
release operations sign them:

```sh
bun scripts/sign-extension.ts examples/hello-extension --out hello-extension-0.1.0.parleyext
```

This writes `hello-extension-0.1.0.parleyext` and `hello-extension-0.1.0.parleyext.sig`;
keep the two files side by side. See "Release operations" in the protocol doc.

## Platforms

The manifest lists `macos` and `linux`, where Parley can start a script with a
`#!` line directly. **Windows** cannot start a `.mjs` file as a program: to
support it, point `hosts.desktop.command` at a real executable — a `.exe` (for
example a launcher, or the script bundled into a single executable with
`node --experimental-sea-config` or a similar tool) — and add `"windows"` to
`platforms`. A `.cmd` wrapper (`@node "%~dp0hello-extension.mjs"`) can work
too, but a `.exe` avoids the console and quoting quirks of batch files.
