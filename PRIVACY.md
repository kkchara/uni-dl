# Privacy Policy — uni-dl Browser Extension

_Last updated: 2026-12-20_

`uni-dl` is an open-source media downloader extension for Chrome, Microsoft Edge, and Firefox (`https://github.com/kkchara/uni-dl`). **The extension collects zero telemetry, zero analytics, zero advertising identifiers, and never transmits your personal data to the developer or any third-party data broker.**

---

## 1. Data Collected and Transmitted

- **Developer / Third-Party Analytics**: **None.** `uni-dl` operates no analytics server, tracking backend, or user database.
- **Local Settings & History (`storage`)**: Your preferences (theme, dock position, download folder preferences, filename template, mode preference) and recent download history are stored strictly locally in your browser via `chrome.storage.local` and never leave your device.
- **Media Downloads (`downloads`, `webRequest`, `declarativeNetRequestWithHostAccess`)**: When you explicitly drag, box-select, or submit a media URL, the extension downloads that media directly from its source host and temporarily applies scoped `Referer` / `User-Agent` headers to prevent anti-hotlink errors. Passive stream sniffing keeps metadata in memory for the active tab only and discards it when the tab navigates or closes.
- **Optional Local Boost Bridge (`http://127.0.0.1:17890`) & Cookies (`cookies`)**:
  - If you run the optional local `uni-dl` daemon on your own machine (`127.0.0.1`, `localhost`, or `[::1]`), the extension sends the requested download URL, media options, and (if enabled in settings) site cookies for that specific target domain to your **local loopback daemon only**.
  - Cookies are **never** sent to non-loopback / remote endpoints, **never** logged, and any temporary Netscape cookie jar created for local `yt-dlp` / `gallery-dl` execution is deleted immediately after the task finishes.
  - You can disable cookie forwarding at any time in the extension settings panel (`sendCookies`), or lock the extension to **Standalone Browser Mode** so it never contacts any local daemon.
- **Update Checks (`alarms`)**: Every 30 minutes (and on browser start), the extension performs an unauthenticated, read-only request (`credentials: "omit"`) to `https://api.github.com/repos/kkchara/uni-dl/releases/latest` solely to check whether a newer release is available. No user ID, browsing history, or cookies are sent.

---

## 2. Permission Justification

| Permission | Purpose |
| --- | --- |
| `activeTab`, `tabs`, `scripting` | Inject and toggle the Shadow-DOM floating dock (`Alt+Shift+D`), read active tab URL/title, and inspect in-page media elements when you initiate a download. |
| `downloads` (`downloads.ui` on Chromium) | Save downloaded media files to your browser download folder, track progress/cancellation, reveal completed files, and optionally suppress native download popups during downloads. |
| `webRequest` | Passively detect media stream URLs (MP4, M3U8, audio) on the current tab so you can save streams from the sniffed-streams list. |
| `declarativeNetRequestWithHostAccess` | Temporarily attach scoped `Referer` / `User-Agent` headers to extension-initiated media fetches/downloads so CDNs do not reject them with HTTP 403. |
| `cookies` | Optional forwarding of target-domain cookies exclusively to your own local loopback `udl` daemon for login-gated media (e.g., Pixiv Ugoira, Bilibili HD, Xiaohongshu). |
| `storage`, `alarms`, `notifications` | Persist preferences and recent tasks locally, run periodic release update checks, and display status notifications. |
| `offscreen` (Chromium only) | Run on-demand, auto-closing in-browser media processing (MP4→AAC extraction, unencrypted HLS merge, GIF / Pixiv Ugoira encoding) without keeping background RAM allocated while idle. |
| Host permissions (`http://*/*`, `https://*/*`) | Required so the drag-to-download dock, media sniffing, and anti-hotlink headers work on any website you choose to save media from. |

---

## 3. Data Retention & Deletion

All extension data lives locally inside your browser profile (`chrome.storage.local`). You can clear recent task history inside the extension panel at any time, or uninstall the extension to remove all stored data immediately.

---

## 4. Source Code & Contact

`uni-dl` is fully open source under the MIT License:  
- Repository: https://github.com/kkchara/uni-dl  
- Privacy questions or security reports: https://github.com/kkchara/uni-dl/issues

---

## 中文摘要

`uni-dl` 是完全开源的本地媒体下载工具，**不收集任何遥测、统计或个人行为数据，不向开发者或第三方服务器上报任何内容**：
- 扩展配置与最近任务仅保存在浏览器本地（`chrome.storage.local`）。
- 浏览器 Cookie 仅在你启用本机加速且手动发起下载时，按目标域名筛选后传给你本机的回环服务（`127.0.0.1` / `localhost` / `[::1]`），绝不发送给任何远程服务器，任务结束即清理临时文件；也可在面板中随时关闭。
- 除你主动触发的媒体下载外，扩展仅每 30 分钟以无凭据模式（`credentials: "omit"`）访问一次 GitHub `releases/latest` 接口检查新版本。
