# Parley

<p align="center">
  <img src="src-tauri/icons/128x128.png" alt="Parley logo" width="80" height="80" />
</p>

<p align="center">
  <strong>Be in the meeting. Parley takes the notes.</strong>
</p>

<p align="center">
  <a href="https://github.com/pathorsAI/parley/releases/latest"><img src="https://img.shields.io/github/v/release/pathorsAI/parley?label=release&color=2ea44f" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20iOS%20%7C%20Android-lightgrey.svg" alt="Platforms: macOS, Windows, iOS, Android">
</p>

<p align="center">
  <a href="https://api.parley.tw/download?platform=macos">Mac</a> ·
  <a href="https://api.parley.tw/download?platform=windows">Windows (beta)</a> ·
  <a href="https://apps.apple.com/app/id6795031201">iPhone</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.pathors.parley">Android</a> ·
  <a href="https://parley.tw/en/">parley.tw</a> ·
  <a href="README.zh-TW.md">繁體中文</a>
</p>

Open-source meeting notes and voice typing for Mac, Windows, iPhone and Android.

- **Stay in the conversation.** Parley takes the notes.
- **Talk instead of type.** Voice typing in any app.
- **Open to your AI.** Claude, ChatGPT and Cursor read your meetings over MCP.
- **Local or cloud.** Run every model on your machine, or sign in and sync.
- **Folders, not a CRM.** One customer, one folder, every word searchable.

## Meetings

- **Before** — a draft with the agenda; your AI can write it.
- **During** — live transcript, the next line to say, the agenda ticked off. No bot joins the call.
- **After** — commitments, open questions and action items, each linked to the audio.

## Voice typing

<p align="center">
  <img src="website/assets/shots/desktop-voicetyping-overlay-en.png" alt="The voice typing overlay: the words appear as you speak" width="420" />
</p>

Hold <kbd>Option</kbd>+<kbd>Space</kbd> (<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> on Windows), talk, let go. On phones, use the Parley keyboard.

## Connect your AI

```bash
claude mcp add --transport http parley http://127.0.0.1:3011/mcp
```

56 tools, local or as a cloud connector. [Setup guide](https://parley.tw/guides/connect-claude-chatgpt/) · [Tool list](src-tauri/src/mcp/snapshots/tools_list.json)

The local server can also bring files in: `import_recording` imports an audio or video file (mp3, m4a, wav, mp4, webm, …) the way dropping it on the window does — transcribed with your own transcription settings, split into speakers, then summarized — and `import_transcript` takes `.txt` transcripts. A one-hour file takes minutes, so `import_recording` waits until it's done by default; pass `"wait": false` to get a job id and poll `get_import_status`. From a shell:

```bash
node scripts/parley-import.mjs ~/Downloads/customer-call.mp4 --folder "Customers"
```

## Local or cloud

| | Local | Cloud |
| --- | --- | --- |
| Account | None | Sign in |
| Models | whisper.cpp, Ollama, or your own keys | Hosted, no keys |
| Recordings | This computer only | Synced across devices |

## Build from source

```bash
git clone https://github.com/pathorsAI/parley.git
cd parley
bun install
bun run tauri dev
```

Needs Rust, Bun, CMake and libclang. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache 2.0](LICENSE) © 2026 Pathors AI
