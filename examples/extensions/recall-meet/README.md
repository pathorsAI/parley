# Example extension: Google Meet bot (Recall.ai)

A **desktop extension** for Parley. When you press "Send a bot" on a meeting draft, it asks
[Recall.ai](https://www.recall.ai) to send a bot into the Google Meet. The bot's transcript, with real
participant names, then streams into the meeting Parley is recording as an extra live source labelled
**Meet**. If live streaming isn't set up, the transcript is imported into Parley after the meeting
instead.

It is meant to be read, run and modified. Fork it to wire up another meeting-bot vendor.

> **Status: pre-release.** Parley's extension host is still being built. This example follows the
> current draft of the extension interface. Message names and payloads may change before the
> interface ships, and this example will be updated with it. You bring your own Recall.ai API key.

## How a desktop extension works

Parley starts the command in `manifest.json` (`hosts.desktop.command`) as a separate process. The two
sides exchange **JSON-RPC 2.0 messages over stdin/stdout, one JSON object per line**. The process
writes nothing but protocol messages to stdout and sends its logs to stderr.

```
Parley                                   extension (this folder)                 Recall.ai
  │ event {type:"action.invoked"} ───────▶ │                                          │
  │                                        │ ── create bot (meeting URL) ───────────▶ │
  │ ◀──────────── ui.status "joining…"     │                                          │ bot joins Meet
  │                                        │ ◀── real-time transcript (signed) ────── │
  │ ◀── live.attach {kind:"transcript"}    │                                          │
  │ ◀── live.push {segments:[…]}           │                                          │
  │                                        │   …after the call, if nothing was live:  │
  │ ◀── recordings.import {segments, …}    │ ◀── finished transcript ──────────────── │
```

| Message | Direction | Kind | Shape |
|---|---|---|---|
| `initialize` | Parley → ext | request | → `{ extensionId, live }` |
| `event` | Parley → ext | notification | `{ type, data }`: `meeting.started`, `meeting.stopped`, `draft.upcoming`, `action.invoked`, `recording.analyzed` |
| `live.attach` | ext → Parley | request | `{ meetingId, kind: "transcript", label }` → `{ streamId }` |
| `live.push` | ext → Parley | notification | `{ streamId, segments: [{ startMs, endMs, speaker, text, isFinal }] }` |
| `recordings.import` | ext → Parley | request | `{ externalId, title, startedAt, durationMs, platform, participants, segments, … }` → `{ id }` |
| `ui.status` | ext → Parley | notification | `{ meetingId?, draftId?, state, text: { en, "zh-TW" } }` |
| `shutdown` | Parley → ext | request | the extension stops; it also exits when stdin closes |

The manifest declares what the extension may do (`scopes`), which events it wants (`events`) and
which buttons Parley should draw (`actions`). Parley draws all UI; an extension only supplies labels
and status text.

## Layout

```
manifest.json        id, names, scopes, events, the "send-bot" button, hosts.desktop
bin/recall-meet      the command Parley runs
src/core/            vendor logic with no Node- or Parley-transport dependencies
  parley.ts          the event / segment / import types
  decide.ts          event -> "send a bot?"
  recall.ts          minimal Recall.ai client
  convert.ts         Recall transcript -> Parley segments and import body
  importer.ts        post-meeting import (behind a small ImportSink interface)
  signature.ts       Recall webhook signature check
  meet.ts            Google Meet URL normalisation
src/desktop/
  rpc.ts             newline-delimited JSON-RPC 2.0 peer
  host.ts            the extension's behaviour
  realtime.ts        locked-down local receiver for Recall's real-time events
  main.ts            reads configuration and wires it all up
test/                node:test suites, Recall payload fixtures, fake Parley and fake Recall
```

To support another vendor, replace `recall.ts` and `convert.ts`. Usually `host.ts` and
`rpc.ts` can stay as they are.

## Run it

Requirements: Node ≥ 22.18. It runs TypeScript directly, so there is no build step.

```bash
npm install
npm run check
```

In Parley, turn on **Settings → Extensions → Developer mode** and load this folder. Developer mode is
for building extensions; normal installs only accept signed packages.

Configuration comes from environment variables while Parley has no extension settings screen:

| Variable | |
|---|---|
| `RECALL_API_KEY` | **required**, your Recall.ai key |
| `RECALL_REGION` | `us-west-2` (default), `us-east-1`, `eu-central-1`, `ap-northeast-1` |
| `RECALL_LANGUAGE` | `en` turns on Recall's low-latency mode, which is English only |
| `RECALL_AUTO_JOIN` | `1` sends a bot when Parley reports a Meet meeting started and supplies its URL |
| `RECALL_REALTIME_PUBLIC_URL` | `https://` tunnel URL forwarding to the local receiver; turns on live transcript |
| `RECALL_WEBHOOK_SECRET` | your Recall workspace verification secret (`whsec_…`); **required** for live mode |
| `RECALL_REALTIME_PORT` | local receiver port, default `8787` |

### Live transcript needs a tunnel

Recall delivers real-time transcripts by calling **out** to a public HTTPS URL, so a desktop
extension can only receive them through a tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Set `RECALL_REALTIME_PUBLIC_URL` to the printed URL. Without live mode everything else still works:
the extension waits for the bot to finish (checking about once a minute) and imports the transcript.

Talk to it by hand, without Parley:

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' | RECALL_API_KEY=dummy ./bin/recall-meet
```

## Security notes

A tunnel exposes a port on your machine to the internet, so the receiver in `src/desktop/realtime.ts`
is deliberately strict:

- **It refuses to start without a well-formed verification secret.** Every request must carry a
  valid Recall signature, checked over the raw body with the timestamp inside 5 minutes. Unsigned or
  altered requests get `401`. Each signed message is forwarded once; replays and Recall retries are
  acknowledged and dropped.
- **The URL can't be guessed.** The path includes a random 192-bit token generated at each start. Only
  Recall is told the full URL.
- It listens on `127.0.0.1` only, accepts only `POST` to that exact path, and caps bodies at 256 KiB.
  A busy port turns live mode off instead of crashing the extension.
- **Only expected events are used.** Real-time events count only when they belong to a bot this
  process created and have well-formed timestamps. Anything else is dropped.

**Data from Recall's API is untrusted too.** Media download URLs must be `https` to a public host:
no loopback, private or link-local addresses, no embedded credentials, no redirects. Downloads and
API responses are size-capped while they stream. Requests to Parley over stdio time out instead of
hanging.

**Secrets stay put.** The Recall API key goes only to Recall's API, in the `Authorization` header. It
is never sent to download URLs and never logged. Error messages carry the HTTP status, not response
bodies, and logs carry ids, not meeting content.

**Pushed content is untrusted input for Parley.** Any meeting participant controls their display name
and what they say, so Parley treats speaker names and text from an extension as untrusted.

If you fork this, keep these properties. Anything that writes into a user's meeting transcript is
worth protecting.

## Things to know

- **Non-English "live" lags.** Recall's low-latency streaming is English only. For other languages
  (including Traditional Chinese), Recall runs in accuracy mode, and real-time events can lag
  several minutes.
- **Auto-join needs a meeting URL.** Parley's `meeting.started` event does not carry a meeting URL
  yet, so auto-join only works once it does. Until then, use the "Send a bot" button on a draft that
  has a Meet link.
- **Bot timing.** Recall only guarantees that a bot joins on time when it is scheduled at least 10
  minutes ahead. A button press for a meeting already in progress sends an ad-hoc bot.
- **Real names cost more.** Recall bills separate per-participant streams (which give real names) at
  about 1.8× the normal rate.
- **Only final segments are pushed.** Partial segments can't yet be replaced in place, so only final
  segments go to `live.push`.

## Tests

`npm test` covers:

- the transcript converter, including CJK text, gap splitting, unnamed participants and clock alignment;
- the JSON-RPC peer;
- the receiver's security checks, run against a real local HTTP server, plus the other defences
  (unsafe media URLs, size caps, RPC timeouts, oversized input);
- the full host flow, with a fake Parley on in-memory stdio and a fake Recall.

The Recall fixtures follow Recall's public documentation. They are not recordings of live traffic.
