# Parley

<p align="center">
  <img src="src-tauri/icons/128x128.png" alt="Parley logo" width="80" height="80" />
</p>

<p align="center">
  <strong>專心開會，紀錄交給 Parley。</strong>
</p>

<p align="center">
  <a href="https://api.parley.tw/download?platform=macos">Mac</a> ·
  <a href="https://api.parley.tw/download?platform=windows">Windows（Beta）</a> ·
  <a href="https://apps.apple.com/app/id6795031201">iPhone</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.pathors.parley">Android</a> ·
  <a href="https://parley.tw/">parley.tw</a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="website/assets/video/parley-promo.mp4"><img src="website/assets/video/parley-promo.webp" alt="Parley 30 秒介紹" width="420" /></a><br />
  <sub>點影片看有聲版</sub>
</p>

開源的會議紀錄與語音輸入，支援 Mac、Windows、iPhone、Android。

- **專心開會**：紀錄交給 Parley。
- **用說的取代打字**：任何 App 都能語音輸入。
- **接上你的 AI**：Claude、ChatGPT、Cursor 透過 MCP 讀你的會議。
- **本機或雲端**：模型全跑在自己電腦，或登入後多裝置同步。
- **資料夾就夠了**：一個客戶一個資料夾，說過的每句話都搜得到。

## 會議

- **會前**：寫好議程草稿，也可以叫 AI 寫。
- **會中**：即時逐字稿、提醒下一句、議程自動打勾。不用邀機器人進會議。
- **會後**：雙方承諾、待確認事項、待辦，每一項都連回錄音。

## 語音輸入

按住 <kbd>Option</kbd>+<kbd>Space</kbd>（Windows 是 <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd>）說話，放開就貼上。手機上用 Parley 鍵盤。

## 接上你的 AI

```bash
claude mcp add --transport http parley http://127.0.0.1:3011/mcp
```

54 個工具，本機或雲端連接器都能用。[設定教學](https://parley.tw/guides/connect-claude-chatgpt/)

## 本機或雲端

| | 本機 | 雲端 |
| --- | --- | --- |
| 帳號 | 不用 | 登入 |
| 模型 | whisper.cpp、Ollama，或自己的 key | Parley 代管，不用 key |
| 錄音 | 只在這台電腦 | 多裝置同步 |

## 從原始碼建置

見 [README.md](README.md#build-from-source) 與 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 授權

[Apache 2.0](LICENSE) © 2026 Pathors AI
