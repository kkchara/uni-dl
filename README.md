# uni-dl (`udl`)

<p align="center">
  <strong>English</strong> · <a href="https://github.com/kkchara/uni-dl/blob/main/README.zh-CN.md">简体中文</a> · <a href="https://github.com/kkchara/uni-dl/blob/main/PRIVACY.md">Privacy Policy</a>
</p>

[![uni-dl drag-to-download browser extension for videos, audio, images, and animated GIFs](https://raw.githubusercontent.com/kkchara/uni-dl/main/docs/media/live-wide.jpg)](https://github.com/kkchara/uni-dl/releases/latest)

<p align="center">
  <a href="https://kkchara.github.io/uni-dl/"><strong>Live Interactive Demo</strong></a> ·
  <a href="https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe"><strong>Windows Installer</strong></a> ·
  <a href="https://github.com/kkchara/uni-dl/releases/latest"><strong>Download Extension</strong></a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#cli-usage">CLI Usage</a> ·
  <a href="#how-uni-dl-compares">Comparison</a> ·
  <a href="#faq">FAQ</a>
</p>

**Drag what you want, save what you point at.** `uni-dl` is an open-source, zero-config **dual-mode browser extension** (Chrome, Edge, Firefox) paired with an optional **5-layer headless CLI & local daemon** (`udl`) powered by `yt-dlp`, `gallery-dl`, and `FFmpeg`.

Press `Alt + Shift + D` (`Option + Shift + D` on macOS) to open a Shadow-DOM floating dock with three draggable buttons — **Video**, **Audio**, and **Image**. Drag any button onto a player, photo, animated GIF, Pixiv Ugoira, or post card and release when highlighted. Need multiple items at once? Click a button to enter **marquee box-selection mode** and drag across the items you want.

On the exact same video:
- Drag **Video** to save the video stream.
- Drag **Audio** to extract the audio track (lossless pure-JS MP4/HLS → `.aac` in browser, or FFmpeg MP3 locally).
- Drag **Image** to capture the exact current frame as PNG — or preserve the **full timed animated `.gif`** on X/Twitter GIFs, Pixiv Ugoira, Imgur, Tenor, Giphy, and LivePhotos.

<p align="center">
  <img src="https://raw.githubusercontent.com/kkchara/uni-dl/main/docs/media/quick-cuts.gif" width="592" alt="Six drag-and-drop downloads in 10 seconds across videos, audio, photos, and animated GIFs">
</p>

<details>
<summary><strong>Single photo vs. full gallery?</strong> Expand to see how the same Image button adapts</summary>

Drag **Image** onto an individual image to save only that original image. Drag it onto a post title or card body to highlight and save the entire gallery (converting embedded animations to real `.gif` files).

![Dragging the Image button onto a single poster vs. a full gallery post](https://raw.githubusercontent.com/kkchara/uni-dl/main/docs/media/single-vs-gallery.gif)

</details>

---

## Key Features

### 1. Drag-to-Element & Marquee Batch Downloading
- **Three intent-driven buttons (`Video` / `Audio` / `Image`)** in an isolated Shadow-DOM dock (zero page footprint and zero polling when closed).
- **Pre-drop target confirmation**: corners highlight the exact matched target with live metadata (image resolution, video dimensions/duration, gallery count, or Ugoira frame count) before release. Action controls (like, reply, share, navigation) and blank margins are ignored so accidental drops never trigger downloads.
- **Embedded players** support direct targeting through nested same-origin frames. For cross-origin frames, Video and Audio can use recognized embed URLs. If the dock cannot identify the player, open the original page or choose a stream in the drawer. To capture a frame, drag Image onto the playing video on the original page.
- **Marquee multi-select**: click any button to dim the page and drag a selection rectangle across multiple media elements; intersecting items highlight and number cleanly, deduplicated per selection (`Esc` or right-click to cancel).
- **Grouped batch progress & one-click retry**: galleries and marquee selections group under one expandable progress row; if individual items fail, click **Retry Failed** without re-downloading completed items.
- **Drag-to-cancel & fading trails**: dragging turns the dock and open drawer into a translucent cancel zone (drop back or press `Esc` to cancel); trail colors match the active button and respect `prefers-reduced-motion`.
- **Single-clip precision & full animated GIFs**:
  - **X / Twitter**: drop **Image** on a single photo or a single GIF inside a multi-media tweet to save *only* that item as original image or genuine `.gif` (never stray `.mp4`), or drop on the tweet text to fetch the whole set.
  - **Pixiv Ugoira (2–2,000 frames)**: reconstructs animations in exact `ugoira_meta` frame order and per-frame timing — zero-dependency pure-JS ZIP + GIF encoder in standalone mode (up to 720×960), or native FFmpeg per-frame palette GIF in local mode (no `gallery-dl` OAuth required).
  - **Video frame capture & DOM assets**: captures the current frame of regular `<video>` elements as PNG, plus CSS background images, `<canvas>` PNGs, and inline `<svg>` vector files.
- **Current-tab stream sniffer**: inspect passively sniffed video, audio, HLS (`.m3u8`), and GIF streams in the expandable drawer to download, extract audio, or copy direct URLs.
- **Custom filename templates & per-category folders**: configure separate save folders for videos, audio, and images, plus customizable templates with `{title}`, `{site}`, `{timestamp}`, `{date}`, `{time}`, and `{index}`.
- **Dark mode & persistent dock position**: follows system theme or manual Light/Dark toggle with zero-flash painting and remembers your dragged dock position across tabs.

### 2. Zero-Config Dual-Mode Architecture (Standalone + Local Auto-Boost)
- **Standalone Browser Mode (Zero Dependencies, < 100 KB, No WASM)**
  - Works immediately after installing the extension — no CLI, no Python, no FFmpeg needed.
  - Includes non-blocking `webRequest` media sniffing, scoped `declarativeNetRequest` anti-hotlink `Referer`/UA injection, pure-JS Douyin / Xiaohongshu / Kuaishou / X / Bilibili / Pixiv Ugoira parsers, pure-JS lossless MP4 & unencrypted HLS (`.m3u8`) audio extraction (`.aac`) and segment merging, pure-JS streaming GIF89a encoding, and a shared 260 MiB memory budget with `AbortController` cancellation.
- **Local Boost Mode (Automatic Zero-Token Loopback Handshake)**
  - When `udl-daemon` or `udl serve` is running locally on `127.0.0.1:17890`, the extension automatically detects it and upgrades seamlessly — unlocking:
    - **`yt-dlp` + `gallery-dl` (1,300+ sites)**: YouTube 4K, Bilibili 4K/DASH, TikTok, Instagram, Reddit, Twitch, Pixiv, Vimeo, and more.
    - **Native FFmpeg transcoding**: high-quality MP3 extraction and palette-optimized GIF conversion inside isolated per-task `.udl-*` workspaces (no leftover `.mp4` files, concurrent tasks never collide).
    - **Multi-connection large file transfers & resume**: automatic 2 / 4 / 8 segmented connections on range-capable direct downloads (10 MiB / 100 MiB / 1 GiB+), pause/resume, expired signed-URL refresh, and optional regular file link takeover (ZIP, 7Z, ISO, PDF, installers).

### 3. Five-Layer Headless CLI Router (`udl`)
1. **`direct`**: direct image/GIF/video/audio links with magic-byte extension correction and segmented resume.
2. **`cn`**: built-in watermark-free parsers for Douyin, Xiaohongshu (RedNote), and Kuaishou with automatic fallback.
3. **`gallery`**: `gallery-dl` + embedded `yt-dlp` + direct web-session Pixiv Ugoira GIF reconstruction.
4. **`ytdlp`**: `yt-dlp[default,curl-cffi]` + Node.js/Deno JS runtime + FFmpeg muxing.
5. **`sniff`**: static HTML & same-origin `<iframe>` media sniffer for niche sites (DRM-protected streams are detected and reported, never bypassed).

---

## Quick Start

**Full setup on Windows** — [Download uni-dl-Setup.exe](https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe). Run it, choose your options and follow the local guide that opens in your browser. The installer downloads missing dependencies and includes the Chrome / Edge extension folder. Enable Developer mode and load the folder once. For Firefox, use the dedicated ZIP in the guide. Close the installer when the guide confirms the connection.

### Have your agent install uni-dl

Copy this prompt to your agent. [中文版提示词](README.zh-CN.md#如何让你的-agent-安装)

```text
Install the full version of uni-dl from https://github.com/kkchara/uni-dl on this computer.
Check the OS, browser and existing installation first. Preserve my settings and any running or paused downloads.
Review and run the appropriate official script from Quick Start, Option B. Set up the local service, FFmpeg, login autostart and browser extension.
Run udl doctor and udl serve --status, then open the local guide with udl ext --guide.
If a browser step needs my confirmation, give me the exact action and folder or ZIP. Keep browser policies unchanged and do not print tokens or cookies.
Report the service and browser connection separately, including anything you could not verify.
```

### Option A: Browser Extension Only (Zero Dependencies — Chrome / Edge / Firefox)
1. **Chrome / Edge**:
   - Download the latest `uni-dl-extension-v*.zip` from [GitHub Releases](https://github.com/kkchara/uni-dl/releases/latest) and extract it (or clone this repo and use `extension/`).
   - Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select the extracted folder.
2. **Firefox (140+ / 128+)**:
   - Download `uni-dl-extension-firefox-v*.zip` from [GitHub Releases](https://github.com/kkchara/uni-dl/releases/latest) (or run `python scripts/build_extensions.py --out dist`).
   - Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → select the `.zip` or `manifest.json` (grant site access in Add-ons Manager for full-site sniffing).
3. Open any webpage, click the **uni-dl** toolbar icon (or press `Alt + Shift + D`), and drag **Video / Audio / Image** onto any media element.

### Option B: One-Line Local CLI + Background Daemon (Windows / macOS / Linux)

Installs `uv` (with Python), `FFmpeg`, optional `Node.js`, `udl`, and `udl-daemon`, registers silent login autostart, and starts the local boost daemon automatically.

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/kkchara/uni-dl/main/install.ps1 | iex
```

**macOS / Linux (Bash):**
```bash
curl -LsSf https://raw.githubusercontent.com/kkchara/uni-dl/main/install.sh | bash
```

> Local source install: `.\install.ps1 -Local -OpenExt` (Windows) or `./install.sh --local --open-ext` (macOS/Linux).  
> Once running, the extension automatically switches to **Local Boost** mode — no manual token copy-paste required.

After script installation, run `udl ext --guide` to open the same local guide. Use `udl ext --open` to open the folder directly or `udl ext --path` to print its location.

---

## Download controls and local distribution

- Drop as usual for immediate downloads. Hold **Shift** on release to choose format, quality and destination. Hold **Ctrl** or **⌘** to choose a folder once or use the browser's Save As dialog. If the system picker is hidden, enter a path in the dock. Local tasks enter the queue only after confirmation. Custom conversions and available quality estimates depend on the matching local service and the source.
- Repeated drops locate active jobs or offer to reveal or download an existing file again. Expand a batch to retry failed items or copy their links. Pasted links do not automatically forward browser cookies. Retry links expire with the browser session.
- Filter download history by name, path, date, site, media type and status. Cleaning missing records leaves downloaded files untouched. Only the local service generates file previews.
- Site preferences use exact hostnames. Along with filename and folder templates they cover formats, quality, cookie forwarding, sniffing and file interception. Templates also support `{author}`, `{author_id}`, `{post_id}`, `{upload_date}`, `{resolution}` and `{duration}`. On macOS, use `brew install webp` if FFmpeg lacks the WebP encoder. Missing fields render as `unknown`.
- Windows Setup uses `%LOCALAPPDATA%\uni-dl\extension` by default. Use `udl ext --path` to check the bound folder. Reopen Setup to check releases, reinstall, roll back to a cached version or uninstall the service. Rollback pauses automatic updates. Reload the unpacked extension in the browser after updates.
- On Windows, `python scripts/build_release.py --tag v0.6.6` builds matched ZIPs, a wheel, Setup and checksums in `dist/release`. Use the tag matching the project version. The Release workflow creates a GitHub draft on version tags. Python package indexes still supply upstream dependencies.

## CLI Usage

**On Windows, upgrade from 0.6.2 or earlier using the [new Setup executable](https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe).** An older CLI can lock its own Python interpreter while replacing the installation. Close other udl commands and let downloads finish first.

Starting with 0.6.5, manual and scheduled updates of Windows uv tool installations use an external process. It stages the release, waits for the old processes to exit, and retains the original environment through verification. A locked executable stops the switch. An installation or service verification failure triggers rollback. The CLI exits after preflight to release its own launcher. Check the final outcome with `udl update --status` or read `%LOCALAPPDATA%\uni-dl\updates\last-update.json`.

```bash
# 1. Download single or multiple URLs (supports messy share text, bare Bilibili BV IDs, thunder://)
udl "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
udl "https://x.com/user/status/1234567890"
udl "https://v.douyin.com/xxxxx/"
udl BV1xx411c7mD -q 1080

# 2. Extract MP3 audio or convert animated media to palette-optimized GIF
udl "https://v.douyin.com/xxxxx/" -a
udl "https://x.com/user/status/1234567890" -g

# 3. Batch download from file, stdin pipe, or clipboard
udl -f urls.txt -j 4
cat urls.txt | udl
udl clip

# 4. Route preview, daemon management, diagnostics, and one-command updates
udl probe "https://x.com/user/status/123" "https://v.douyin.com/abc/"
udl serve --bg | --status | --stop
udl doctor
udl update              # Update uni-dl, synced extension folder, yt-dlp, gallery-dl, curl-cffi, rich
udl update --check      # Check GitHub releases and upstream dependency versions
udl update --status     # Show the latest Windows update result
udl update --deps       # Quickly upgrade yt-dlp / gallery-dl when site extractors change
udl update --ext-dir <path> # Bind an unpacked extension directory for automatic syncing
udl config show
```

---

## How `uni-dl` Compares

| Tool | Primary Workflow | Zero-Install Browser Use | Local `yt-dlp` / `gallery-dl` / FFmpeg | Drag-to-Element & Marquee UI | Pixiv Ugoira & Single X GIF → `.gif` | Encrypted HLS / Live Recording / BT |
| --- | --- | --- | --- | --- | --- | --- |
| **`uni-dl`** | Drag-to-element / marquee extension + headless CLI router | Yes (< 100 KB, zero WASM, 260 MiB cap) | Yes (automatic loopback boost) | **Yes** | **Yes (both modes)** | No (respects DRM; no BT/Magnet) |
| **`yt-dlp` / `gallery-dl`** | Terminal CLI | No | Core engines (`uni-dl` builds on them) | No | Requires flags / OAuth | Live HLS/DASH yes; no BT |
| **Cat-Catch / Stream Sniffers** | Sniffed stream list popup | Yes | No | No (list-based) | No (saves raw `.mp4` / frames) | **Strong** (AES HLS, MSE recording) |
| **`cobalt.tools`** | Web app (paste URL) | Yes (web UI) | Self-hosted server | No (copy/paste URL) | Partial (login-gated sites limited) | No |

---

## FAQ

- **How do I download a single GIF from a multi-media X/Twitter post as a real `.gif` (not `.mp4`)?**  
  Open the floating dock (`Alt + Shift + D`) and drag the **Image** button directly onto that specific GIF player. `uni-dl` targets only that clip and converts it into a looping `.gif` without downloading the rest of the tweet. Drag **Image** onto the tweet text instead to save the full post gallery.
- **How do I save a Pixiv Ugoira animation as a timed GIF without configuring `gallery-dl` OAuth?**  
  Log in to Pixiv in your browser, then drag **Image** onto the Ugoira canvas or cover thumbnail (or marquee-select it). Both standalone mode and local boost mode fetch `ugoira_meta` and assemble all 2–2,000 frames with their original delays.
- **Why does dragging `Image` onto a normal video save a PNG instead of a GIF?**  
  For ordinary videos (YouTube, Bilibili, regular MP4s), **Image** grabs the exact current frame as PNG so you don't accidentally encode a multi-minute video into a huge GIF. True animated media (X GIFs, Pixiv Ugoira, native GIFs, LivePhotos) always keep full animation.
- **Does `uni-dl` bypass DRM or collect telemetry?**  
  No. `uni-dl` never breaks DRM/Widevine/FairPlay streams and never sends analytics or telemetry to any developer server. See [PRIVACY.md](https://github.com/kkchara/uni-dl/blob/main/PRIVACY.md) for full details.
- **Is the local daemon required?**  
  No. Standalone mode handles direct media, images, lossless MP4/HLS audio extraction, X GIFs, Pixiv Ugoira, and major social links inside the browser. Install the local daemon only when you want 1,300+ `yt-dlp`/`gallery-dl` sites, native FFmpeg MP3/GIF transcoding, or multi-connection resumable large-file downloads.

---

## Security & Privacy

- Full policy: [PRIVACY.md](https://github.com/kkchara/uni-dl/blob/main/PRIVACY.md).
- The local daemon listens on `127.0.0.1` by default and enables token-free extension auto-auth **only** on loopback listen + loopback client addresses. To enforce strict Bearer Token authentication for extensions too, run `udl config set allow_extension_origin false`, restart the daemon, and copy the token from `udl token`.
- Browser cookies are transmitted **only** to loopback addresses (`127.0.0.1` / `localhost` / `[::1]`) when enabled by the user, scoped per target domain (including across redirects), and deleted immediately when external tools finish. Remote custom endpoints require HTTPS and an explicit Bearer Token and never receive browser cookies.
- For personal learning, archiving, and research only. Please respect website Terms of Service and applicable laws.

## License

[MIT License](https://github.com/kkchara/uni-dl/blob/main/LICENSE)
