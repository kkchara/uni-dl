# uni-dl (`udl`)

> 免配置拖放下载浏览器插件（独立模式 + 本机自动加速双模引擎） + 万能无头命令行媒体下载路由器  
> 装好 Chrome / Edge 插件即可开箱即用；按住「视频 / 音频 / 泛图片」拖到网页任意元素上松手即下。

## 核心亮点

### 1. 网页拖放即下（告别繁琐右键菜单）
- 点击工具栏 **uni-dl** 图标或按 `Alt + Shift + D`，页面右上角立即呼出轻量平面悬浮工具条（Shadow DOM 隔离，收起时零页面侵入、零常驻内存）。
- 三个直觉化拖放按钮，**拖动哪个就下载哪个**：
  - **视频**：拖到任意播放器、信息流卡片、嵌入框架或链接上松手即下；自动穿透透明遮罩、绕过 MSE `blob:` 地址反查真实作品链接或匹配页面嗅探流。
  - **音频**：拖到任意视频/音频元素上直接提取纯音轨（独立模式内置纯 JS 零 WASM 的 MP4→AAC 无损分离 + B站 DASH 纯音轨直下；连接本机 `udl` 后自动以 FFmpeg 提取 MP3）。
  - **泛图片**：拖到具体单张图片/单个动图（含 X/Twitter 4 图网格与 GIF、微博九宫格、小红书/抖音轮播、Instagram 遮罩）时精准仅下该单项；拖到整条推文/卡片文字区域时下载整组图集并将动图（Twitter GIF / Pixiv Ugoira / Imgur / Tenor / Giphy / 实况图）自动转为真 `.gif`（无残留 `.mp4`）；同时支持 CSS 背景图、`<canvas>` 导出 PNG 与内嵌 `<svg>` 矢量图。
- **自定义分类下载位置**：在管理面板（或 `udl config set video_dir / audio_dir / image_dir`）可分别为视频、音频、泛图片指定默认目录（本地加速支持系统目录选择器与任意硬盘绝对路径，纯浏览器独立模式支持分类子目录）。
- **工具栏动态下载图标**：下载进行中扩展图标实时呈现动态旋转进度环与下落箭头 + 活跃任务数角标，完成后闪现绿色对勾，闲置时自动还原并保持 0% CPU 占用。
- **本页已嗅探流列表 & 悬浮条位置记忆**：展开二级面板即可查看当前网页被动嗅探到的视频 / 音频 / HLS (`.m3u8`) / GIF 流列表，支持一键下载、提音频或复制直链；拖拽移动悬浮条后位置自动持久化保存，并支持一键明暗主题同步。
- **启动自动更新与版本不一致提醒**：本机守护进程启动时后台静默检查更新，有新版自动升级并优雅重启（可通过 `udl config set auto_update_on_start false` 关闭）；若浏览器插件与本机服务版本不一致，界面自动弹出提醒。
- 单击任意按钮也可作为快捷方式直接下载当前标签页媒体；拖回工具条或按 `Esc` 即可取消。

### 2. 方案 C 双模架构：独立可用 + 本机零配置自动加速
- **纯浏览器独立模式（零依赖，仅装插件即用，整包 < 40 KB）**：
  - 内置非阻塞 `webRequest` 实时媒体流嗅探、`declarativeNetRequest` 自动防盗链 `Referer` / UA 注入、纯 JS 抖音/小红书/快手/X/B站解析器、纯 JS MP4 无损音轨分离（`.aac`）与未加密 HLS (`.m3u8`) 分片合并，以及按需创建/自动销毁的 Offscreen Worker。
- **本机自动加速模式（免复制 Token，即插即用）**：
  - 若本机同时运行 `udl serve` / `udl-daemon`，插件自动探测 `127.0.0.1:17890` 并通过浏览器强制校验的扩展来源头（`Origin: chrome-extension://...` + `X-UniDL-Client`）**零配置自动握手**（外部网页仍被 CORS 与鉴权严格拦截），自动解锁：
    - `yt-dlp` + `gallery-dl` **1300+ 全网站点**（YouTube 4K、B站 4K/杜比混流、TikTok、Instagram、Pixiv Ugoira、Reddit、Twitch 等）；
    - 原生 **FFmpeg** MP3 音频提取与高清调色板 **GIF** 转换（自动清理中间 `.mp4`）。

### 3. 五层无头命令行路由（`udl`）
1. **直链媒体（`direct`）**：图片、GIF、MP4、音频直链，按文件头魔数自动修正错误后缀。
2. **国内社媒无水印解析（`cn`）**：内置抖音、小红书、快手定制解析，失败自动回退。
3. **图集与社交混合平台（`gallery`）**：集成 `gallery-dl` + 内嵌 `yt-dlp` + Pixiv Ugoira 转码。
4. **千站视频与流媒体（`ytdlp`）**：集成 `yt-dlp[default,curl-cffi]` + Node / Deno JS 运行时 + FFmpeg 混流。
5. **未知小站静态嗅探（`sniff`）**：自动抓取 HTML 与同源 `<iframe>` 识别直链与流媒体（遇 DRM 仅提示，不做破解）。

---

## 快速上手

### 方式 A：只安装浏览器插件（推荐，零依赖开箱即用，支持 Chrome / Edge / Firefox）
1. **Chrome / Edge**：前往 [Releases](https://github.com/kkchara/uni-dl/releases) 下载最新 `uni-dl-extension-v*.zip` 并解压（或直接克隆本仓库使用 `extension/` 目录），打开 `chrome://extensions`（或 `edge://extensions`）→ 开启右上角**开发者模式** → **加载已解压的扩展程序** → 选择该目录。
2. **Firefox (128+)**：前往 [Releases](https://github.com/kkchara/uni-dl/releases) 下载最新 `uni-dl-extension-firefox-v*.zip`（或运行 `python scripts/build_extensions.py` 本地打包），打开 `about:debugging#/runtime/this-firefox` → **临时载入附加组件** → 选择 zip 包或解压后的 `manifest.json`（Firefox 需在扩展管理中授予站点权限以支持全站嗅探）。
3. 打开任意网页，点击工具栏 **uni-dl** 图标（或按 `Alt + Shift + D`），按住 **视频 / 音频 / 泛图片** 拖到网页元素上松手即可开始下载！

### 方式 B：一键安装本机 CLI + 后台守护进程（跨平台，解锁 1300+ 站点与原生 FFmpeg）

脚本会自动检查并补齐 `uv`（含 Python）、`FFmpeg`、可选 `Node.js` 运行时，安装 `udl` / `udl-daemon`，开启开机静默自启动（Windows 注册表 / macOS `LaunchAgents` / Linux `systemd --user` 或 XDG 自启）并立即拉起服务。

**Windows (PowerShell)：**
```powershell
irm https://raw.githubusercontent.com/kkchara/uni-dl/main/install.ps1 | iex
```

**macOS / Linux (Bash)：**
```bash
curl -LsSf https://raw.githubusercontent.com/kkchara/uni-dl/main/install.sh | bash
```

> 本地源码安装可分别运行 `.\install.ps1 -Local -OpenExt` 或 `./install.sh --local --open-ext`；无需自动安装 Node.js 可加 `-SkipNode` / `--skip-node`。  
> 启动后**无需复制粘贴 Token**，浏览器插件会自动切换为绿色 **「本地加速」** 状态（macOS 呼出快捷键：`Option + Shift + D`）。

---

## 命令行用法

```bash
# 1. 下载任意单个或多个链接（支持整段分享文案、裸 BV 号、thunder://）
udl "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
udl "https://x.com/user/status/1234567890"
udl "复制打开抖音，看看这个作品 https://v.douyin.com/xxxxx/"
udl BV1xx411c7mD -q 1080

# 2. 仅提取音频 (MP3) 或转为高清 GIF
udl "https://v.douyin.com/xxxxx/" -a
udl "https://x.com/user/status/1234567890" -g

# 3. 批量下载（文本文件 / 管道 / 剪贴板）
udl -f urls.txt -j 4
cat urls.txt | udl
udl clip

# 4. 预览路由方案、服务控制、环境体检与一键更新
udl probe "https://x.com/user/status/123" "https://v.douyin.com/abc/"
udl serve --bg | --status | --stop
udl doctor
udl update              # 一键同步 uni-dl 本体 + 浏览器插件 + yt-dlp/gallery-dl/curl-cffi/rich（自动重启守护进程）
udl update --check      # 仅检查当前 vs PyPI / GitHub 最新版本（含浏览器插件）
udl update --deps       # 仅快速升级依赖开源引擎（推荐 YouTube/X 解析失效时执行）
udl update --self       # 仅更新 uni-dl 本体（含同步浏览器插件）
udl update --ext        # 仅更新浏览器插件文件（需在 chrome://extensions 点一次刷新）
udl update --ext-dir <路径> # 绑定 Release zip 解压目录，后续 `udl update` 自动同步至此
udl update --system     # 顺便通过 winget/brew 升级 FFmpeg / Node.js / Deno
udl config show
```

---

## 安全与隐私说明

- 本地服务仅绑定 `127.0.0.1`，对浏览器扩展通过不可伪造的 `Origin: chrome-extension://` + 自定义预检头 `X-UniDL-Client` 实现免密安全握手；非扩展来源（脚本、外部网页、curl）一律严格要求 `Authorization: Bearer <token>`。如需强制扩展也使用 Token，可执行 `udl config set allow_extension_origin false`。
- 透传的浏览器 Cookie 仅在当次任务期间临时写入 `~/.uni-dl/tmp_cookies/`，完成后立即删除，绝不上传第三方服务器。
- 本项目仅供个人学习、备份与技术研究使用，请遵守各平台服务条款与当地法律法规。

## 许可证

[MIT License](LICENSE)
