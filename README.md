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
  <a href="https://api.parley.tw/download?platform=macos">Download for Mac</a> ·
  <a href="https://api.parley.tw/download?platform=windows">Windows (beta)</a> ·
  <a href="https://apps.apple.com/app/id6795031201">iPhone</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.pathors.parley">Android</a>
</p>

<p align="center">
  <img src="website/assets/shots/desktop-meeting-suggest-en.png" alt="The Parley meeting window 18 minutes into a renewal call: live suggestions for what to say next, the newest one highlighted (fictional demo data)" width="460" />
</p>

Parley is an open-source meeting notes app for Mac, Windows, iPhone and Android. It prepares the meeting with you, writes the transcript while you talk, and hands you the notes when it ends. The same speech engine also does **voice typing** in any app: hold a key, say it, and the text lands where your cursor is.

Everything it records is open to the AI you already use. A built-in MCP server lets Claude, ChatGPT, Cursor or Claude Code read your meetings, search them, file them and write the analysis back.

---

## What Parley is built around

**1. Your attention belongs to the other person.** Note-taking splits you in two. Parley carries the agenda, listens, and keeps track of who promised what, so you can stay in the conversation and still leave with everything written down.

**2. Your voice is the fastest input you have.** Meetings are only part of what you say in a day. The transcription that powers a two-hour call also powers a ten-second dictation into Slack, a mail reply or a code comment, on the desktop and on the phone's keyboard. One vocabulary list makes both spell your product names right.

**3. Your meetings should not be a silo.** Notes locked inside one app go stale. Parley exposes its whole library over MCP, so an agent can prep tomorrow's meeting draft, pull every call with one customer, or own the analysis entirely.

**4. Your machine or our cloud, never a forced choice.** Local mode needs no account: whisper.cpp transcribes on-device, Ollama analyzes, and nothing leaves the computer. Cloud mode is one sign-in: hosted models with no keys to manage, and your phone and computer stay in sync.

**5. A folder and a search box beat a system you have to feed.** One customer, one folder. Every word ever recorded is searchable. Parley once grew a full mini-CRM out of transcripts and then removed it: folders plus search did the job with nothing to maintain.

---

## 🗓️ Before: a meeting draft

<p align="center">
  <img src="website/assets/shots/desktop-draft-playbook-en.jpg" alt="Editing the meeting draft for the Northwind renewal: the agenda, and a playbook of what to steer toward when they raise seats, onboarding or another vendor (fictional demo data)" width="820" />
</p>

Write the draft ahead of time, or ask your AI to: who is in the room, what is at stake, the agenda, and a playbook of questions and branches. Parley reminds you when the meeting starts, and the draft becomes the meeting's context, so the live coach and the analysis know what you are trying to get out of it.

## 🎙️ During: the meeting window

<p align="center">
  <img src="website/assets/shots/desktop-meeting-transcript-en.png" alt="The transcript tab: each line labelled by speaker as the call goes on (fictional demo data)" width="380" />
  <img src="website/assets/shots/desktop-meeting-coach-en.png" alt="The coach tab: what has been covered so far, and what the other side has not answered yet (fictional demo data)" width="380" />
</p>

The meeting runs in a small floating window you can keep beside Zoom, Meet or Teams. On a computer Parley records your mic and the call's audio **separately**, so it always knows which words were yours, with no bot joining the call. In person, put your phone on the table.

- **Transcript** — speaker-labelled, live.
- **Suggestions** — the next thing to say, picked from your draft's playbook as the conversation turns.
- **Coach** — ask anything mid-call, like "what haven't they answered yet?", and get an answer grounded in what was said.
- **Agenda** — items tick themselves off as the conversation covers them; anything left uncovered carries into the report.

Pause, mute your mic, or step away: a phone call on iOS pauses the meeting instead of ending it.

## 📋 After: the report

<p align="center">
  <img src="website/assets/shots/desktop-report-en.jpg" alt="The report after the renewal call: where it landed, commitments on both sides and what is still unknown, each with timestamps (fictional demo data)" width="820" />
</p>

Ending the meeting opens its report: where it landed, what each side committed to, what is still unknown, and action items grouped by owner. Every point carries a timestamp that jumps to the audio. **Delivery** scores your own pace, talk share and filler words; **Replay** lets you scrub the call and ask anything about it. The report is generated once and saved with the recording, so reopening it a month later costs nothing.

Parley also files the recording into the right folder, judging by each folder's note and what is already in it.

---

## ⌨️ Voice typing

<p align="center">
  <img src="website/assets/shots/desktop-voicetyping-overlay-en.png" alt="The voice typing overlay while you speak: a small pill showing the words as they are recognized" width="460" />
</p>

Hold <kbd>Option</kbd>+<kbd>Space</kbd> on macOS (<kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> on Windows), talk, let go. The text is pasted into whatever app is in front.

- **AI polish** — *Tidy* removes filler and slips of the tongue but keeps every sentence; *Concise* also trims pleasantries. Or turn it off and get the raw transcript. Custom instructions set tone and layout; polish never adds anything you did not say.
- **Your vocabulary** — the terms list under **Context** corrects product names, jargon and people's names, for dictation and meeting transcripts alike. It syncs with your account.
- **History** — every dictation is kept, so nothing is lost if the paste lands in the wrong place.
- **On the phone** — the Parley keyboard on iPhone and Android brings the same dictation to any text field.

<p align="center">
  <img src="website/assets/shots/desktop-voicetyping-en.jpg" alt="The Voice typing page in the main window: recent dictations with their polished text (fictional demo data)" width="820" />
</p>

---

## 🔌 Connect your AI

Parley runs an MCP server with **58 tools**. Locally the desktop app serves it while it is open:

```bash
claude mcp add --transport http parley http://127.0.0.1:3011/mcp
```

Signed in, Parley Cloud offers the same library as a cloud connector for Claude and ChatGPT. **Connect AI** in the titlebar has both addresses and a one-click *Add to Claude*. Step-by-step: [connect Claude or ChatGPT](https://parley.tw/en/guides/connect-claude-chatgpt/).

| What an agent can do | Tools |
| --- | --- |
| Prepare meetings | `list_meeting_drafts`, `create_meeting_draft`, `update_meeting_draft`, `delete_meeting_draft` |
| Follow the meeting happening now | `get_app_context`, `get_session_status`, `get_transcript`, `get_focused_content`, `list_todos`, `add_todo`, `check_todo`, `list_evaluations` |
| Search and read everything recorded | `search_meetings`, `list_recordings`, `get_recording`, `list_cloud_recordings`, `download_cloud_recording` |
| File and organize | `list_folders`, `create_folder`, `move_recording_to_folder`, `rename_recording`, `import_transcript`, plus the `*_org_*` tools for a team's shared space |
| Own the analysis | `set_recording_analysis`, `update_recording_meta`, `set_findings`, `update_finding`, `upsert_eval_template`, `upsert_todo_template` |
| Teach it your words | `list_dictionary_phrases`, `add_dictionary_phrase`, `update_dictionary_phrase`, `delete_dictionary_phrase` |

**Letting an agent own the analysis.** Turn off **Auto-analyze recordings** and finished recordings stay unanalyzed on purpose. The agent finds them with `list_recordings` (`since`, `analyzed`), reads the transcript, and writes findings, action items and the brief back with `set_recording_analysis`, stamping `author` so its work stays distinguishable from Parley's own.

The full list with schemas is in [`src-tauri/src/mcp/snapshots/tools_list.json`](src-tauri/src/mcp/snapshots/tools_list.json).

---

## 🔒 Local or cloud

|  | Local mode | Cloud mode |
| --- | --- | --- |
| Account | None | Sign in |
| Transcription | whisper.cpp on-device (Whisper, Breeze-ASR-25), or your own Soniox, Deepgram, AssemblyAI, OpenAI… key | Hosted by Parley |
| Analysis and polish | Ollama or any OpenAI-compatible server, or your own Claude, OpenAI, Gemini, Groq, Qwen, Kimi, OpenRouter… key | Hosted by Parley |
| Where recordings live | Only on this computer | Your account, synced across phone and computer |
| MCP | Local server on `127.0.0.1` | Local server, plus a cloud connector |
| Price | Free | A free allowance that covers everyday use |

In local mode the desktop app sends nothing to Parley: audio and transcripts go only to the providers you configure, under your own keys, or nowhere at all once the local models are downloaded. The phone apps use cloud mode.

## 💻 Platforms

|  | macOS | Windows (beta) | iPhone | Android |
| --- | --- | --- | --- | --- |
| Online meetings, both sides recorded separately | Core Audio process tap | WASAPI loopback | — | — |
| In-person meetings | Yes | Yes | Yes | Yes |
| Live coach and report | Yes | Yes | Yes | Yes |
| Voice typing | <kbd>Option</kbd>+<kbd>Space</kbd> | <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> | Parley keyboard | Parley keyboard |
| Local mode (no account) | Yes | Yes | — | — |
| Interface | 繁體中文, English | 繁體中文, English | 繁體中文, English | 繁體中文, English |

Closing the desktop window keeps Parley running in the Dock or tray, so voice typing still works.

---

## 📥 Install

- **macOS** — [download the `.dmg`](https://api.parley.tw/download?platform=macos) (or from [Releases](https://github.com/pathorsAI/parley/releases/latest)) and drag Parley into Applications. Signed and notarized.
- **Windows** — [download `Parley-setup.exe`](https://api.parley.tw/download?platform=windows). The installer is not code-signed yet: if SmartScreen appears, choose **More info → Run anyway**.
- **iPhone** — [App Store](https://apps.apple.com/app/id6795031201).
- **Android** — [Google Play](https://play.google.com/store/apps/details?id=com.pathors.parley).

On first launch, choose **Cloud** (sign in, nothing to configure) or **Local** (pick on-device models or paste your own keys).

## 🛠️ Build from source

Requires **Rust** (stable), **Bun**, and **CMake** plus **libclang** for the on-device transcription engine (see [CONTRIBUTING.md](CONTRIBUTING.md#native-build-prerequisites)).

```bash
git clone https://github.com/pathorsAI/parley.git
cd parley
bun install
bun run tauri dev
```

Before opening a PR, `bunx tsc --noEmit` and `bunx vitest run` must both pass. Repository conventions are in [CLAUDE.md](CLAUDE.md).

| Path | What lives there |
| --- | --- |
| `src/` | Desktop UI: React 19 + TypeScript. Each window (main, meeting, voice typing overlay, settings) is a route of one bundle. |
| `src-tauri/` | Desktop core in Rust: audio capture, transcription, voice typing, history, the MCP server. |
| `ios/`, `android/` | The phone apps (Swift, Kotlin), including the voice-typing keyboards. |
| `shared/ai-tasks/` | Analysis prompts shared by every platform. |
| `website/` | parley.tw, plus the harness that renders these screenshots from the real UI (`website/tools/desktop-shots/`). |
| `docs/` | Design notes and decision records. |

## 🤝 Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting bugs, suggesting features and submitting pull requests.

## 📄 License

[Apache License 2.0](LICENSE). Copyright 2026 Pathors AI.
