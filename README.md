# Parley

<p align="center">
  <img src="src-tauri/icons/128x128.png" alt="Parley logo" width="80" height="80" />
</p>

<p align="center">
  <strong>Be in the meeting. Parley takes the notes.</strong><br />
  And when you would rather talk than type, it types for you.
</p>

<p align="center">
  <a href="https://github.com/pathorsAI/parley/releases/latest"><img src="https://img.shields.io/github/v/release/pathorsAI/parley?label=release&color=2ea44f" alt="Latest release"></a>
  <a href="https://github.com/pathorsAI/parley/actions/workflows/release.yml"><img src="https://github.com/pathorsAI/parley/actions/workflows/release.yml/badge.svg" alt="Release status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20iOS%20%7C%20Android-lightgrey.svg" alt="Platforms: macOS, Windows, iOS, Android">
</p>

<p align="center">
  <a href="https://parley.tw/en/">Website</a> ·
  <a href="https://api.parley.tw/download?platform=macos">Mac</a> ·
  <a href="https://api.parley.tw/download?platform=windows">Windows (beta)</a> ·
  <a href="https://apps.apple.com/app/id6795031201">iPhone</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.pathors.parley">Android</a>
</p>

<p align="center">
  <a href="website/assets/video/parley-promo.mp4"><img src="website/assets/video/parley-promo.webp" alt="Parley in 30 seconds: your AI prepares the meeting draft, Parley suggests the next line during the call, ticks off the agenda, carries what was missed into the next meeting, and keeps it all on your computer or in the cloud" width="480" /></a><br />
  <sub>30 seconds, in Traditional Chinese. Click for the version with sound.</sub>
</p>

Parley is an open-source meeting notes app for Mac, Windows, iPhone and Android. It prepares the meeting with you, writes the transcript while you talk, and hands you the notes when it ends. The same speech engine does **voice typing** in any app, and everything it records is open to the AI you already use.

## What Parley is built around

**Your attention belongs to the other person.** Parley carries the agenda, listens, and keeps track of who promised what, so you stay in the conversation and still leave with everything written down.

**Your voice is the fastest input you have.** The transcription behind a two-hour call also handles a ten-second dictation into Slack or a mail reply, on the desktop and on the phone's keyboard. One terms list makes both spell your names right.

**Your meetings should not be a silo.** The whole library is open over MCP, so Claude, ChatGPT, Cursor or Claude Code can prep tomorrow's meeting, pull every call with one customer, or own the analysis.

**Your machine or our cloud.** Local mode needs no account and can run fully offline. Cloud mode is one sign-in: hosted models, and your phone and computer stay in sync.

**A folder and a search box beat a system you have to feed.** One customer, one folder, every word searchable. Parley once grew a full CRM out of transcripts and removed it: this was enough.

## How a meeting goes

1. **Before** — write a meeting draft, or ask your AI to: the agenda, the background, and what to say if they raise price or another vendor. Parley reminds you when it starts.
2. **During** — a small window sits beside Zoom, Meet or Teams. It records you and the other side separately (no bot joins the call), shows the transcript live, suggests the next line, and ticks off the agenda as you cover it. In person, put your phone on the table.
3. **After** — the report: where it landed, who committed to what, what is still open, each with a timestamp that jumps to the audio. Anything you did not get to carries into the next meeting's draft.

## Voice typing

<p align="center">
  <img src="website/assets/shots/desktop-voicetyping-overlay-en.png" alt="The voice typing overlay: the words appear as you speak" width="420" />
</p>

Hold <kbd>Option</kbd>+<kbd>Space</kbd> (<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> on Windows), talk, let go: the text lands where your cursor is. AI polish tidies filler and slips without adding anything you did not say. On iPhone and Android, the Parley keyboard does the same in any text field.

## Connect your AI

The desktop app runs a local MCP server with 58 tools while it is open:

```bash
claude mcp add --transport http parley http://127.0.0.1:3011/mcp
```

Signed in, the same library is available as a cloud connector for Claude and ChatGPT; **Connect AI** in the titlebar has both. [Setup guide](https://parley.tw/en/guides/connect-claude-chatgpt/) · [all tools](src-tauri/src/mcp/snapshots/tools_list.json)

<details>
<summary>What an agent can do</summary>

| | Tools |
| --- | --- |
| Prepare meetings | `create_meeting_draft`, `update_meeting_draft`, `list_meeting_drafts` |
| Follow the meeting happening now | `get_transcript`, `get_app_context`, `list_todos`, `check_todo` |
| Search and read everything recorded | `search_meetings`, `list_recordings`, `get_recording`, `download_cloud_recording` |
| File and organize | `create_folder`, `move_recording_to_folder`, `import_transcript`, and the `*_org_*` tools for a team's space |
| Own the analysis | `set_recording_analysis`, `set_findings`, `update_recording_meta` |
| Teach it your words | `add_dictionary_phrase`, `list_dictionary_phrases` |

To have an agent write the analysis instead of Parley, turn off **Auto-analyze recordings**: new recordings stay unanalyzed, and the agent writes its findings back with `set_recording_analysis`, stamped with its own `author`.

</details>

## Local or cloud

| | Local mode | Cloud mode |
| --- | --- | --- |
| Account | None | Sign in |
| Models | whisper.cpp and Ollama on-device, or your own keys (Claude, OpenAI, Gemini, Soniox, Deepgram…) | Hosted by Parley, no keys |
| Recordings | Only on this computer | Synced across phone and computer |
| Price | Free | Free allowance for everyday use |

In local mode the desktop app sends nothing to Parley. The phone apps use cloud mode.

## Build from source

Requires Rust (stable), Bun, and CMake plus libclang ([details](CONTRIBUTING.md#native-build-prerequisites)).

```bash
git clone https://github.com/pathorsAI/parley.git
cd parley
bun install
bun run tauri dev
```

`src/` is the desktop UI (React + TypeScript), `src-tauri/` the Rust core (audio, transcription, voice typing, MCP server), `ios/` and `android/` the phone apps, `shared/ai-tasks/` the prompts every platform shares. Before a PR, `bunx tsc --noEmit` and `bunx vitest run` must pass; conventions are in [CLAUDE.md](CLAUDE.md), the rest in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE). Copyright 2026 Pathors AI.
