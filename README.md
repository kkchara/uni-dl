# uni-dl (`udl`)

> 万能无头命令行媒体下载路由器 + Chrome / Edge 右键联动插件  
> 一条命令（或一次右键）自动路由并下载全网视频、图集、动图（GIF）与音频（MP3）。

## 特性亮点

- **五层智能路由 + 自动兜底**：
  1. **直链媒体（`direct`）**：图片、GIF、MP4、音频直链，自动按文件头魔数校验并修正错误后缀。
  2. **国内社媒无水印解析（`cn`）**：内置抖音（视频 / 图文 / 实况）、小红书（无水印原图 / 实况 / 视频）、快手（视频 / 图集）定制解析，失败自动回退。
  3. **图集与社交混合平台（`gallery`）**：集成 `gallery-dl` 并默认打通内嵌 `yt-dlp` 与 Pixiv Ugoira 转码，覆盖 X / Twitter（多图 + GIF + 视频）、Pixiv、微博、Instagram、Reddit、Danbooru、Imgur、Tenor 等数百站点。
  4. **千站视频与流媒体（`ytdlp`）**：集成 `yt-dlp[default,curl-cffi]` + Node / Deno JS 运行时 + FFmpeg 自动混流，支持 YouTube、B站、TikTok、Twitch、Vimeo、HLS/DASH（`.m3u8` / `.mpd`）等上千站点。
  5. **未知小站静态嗅探（`sniff`）**：前序引擎均不支持时，自动以 `curl_cffi` 抓取 HTML 与同源 `<iframe>`，识别 `<video>`、`og:video`、播放器 JSON 配置与流媒体地址并回流下载（遇到 DRM 仅提示，不做破解）。
- **保证格式纯净**：
  - `-a` / 仅音频：全平台统一保证输出纯音频（`.mp3` / `.m4a`），自动提取完整音轨并清理临时视频与附带图片；
  - `-g` / 转 GIF：调用 FFmpeg 调色板算法生成高清 GIF，并自动删除中间 `.mp4` 文件。
- **开箱即用的批量与分享文案解析**：直接粘贴整段抖音/小红书/B站分享文案、裸 `BV` 号、`thunder://` 链接、文本文件（`-f`）、管道 stdin 或剪贴板（`udl clip`）。
- **现代平面设计 Chrome / Edge 配套插件**：
  - 右键网页 / 视频 / 链接 / 图片 / 选中文本直接唤起下载，自动穿透透明遮罩并绕过 MSE `blob:` 链接反查真实作品链接，右下角无侵入浮层提示；
  - 弹窗支持明暗双主题、实时路由预览、批量粘贴与实时队列管理；
  - 自动透传浏览器实时 Cookie 与 `Referer`，轻松应对需登录或防盗链站点。
- **极低内存的 Windows 无窗口后台守护进程**：`udl-daemon` 闲置仅占约 **16–18 MB 专用内存**，支持 Windows 开机静默自启动，下载全程零黑框弹窗。

---

## 快速安装

### 前置依赖
- **Python 3.11+**
- **FFmpeg**（用于音视频混流、MP3 提取与 GIF 转换，请确保在 `PATH` 中）
- **Node.js 或 Deno**（可选，建议安装，用于 YouTube JS 验证）

### 方式一：使用 `uv` 一键全局安装（推荐）

```bash
# 无需手动克隆，直接从 GitHub 安装全局命令 udl 与无窗口守护进程 udl-daemon
uv tool install git+https://github.com/kkchara/uni-dl.git
uv tool update-shell
```

或者从源码目录以可编辑模式安装：

```bash
git clone https://github.com/kkchara/uni-dl.git
cd uni-dl
uv tool install --editable .
uv tool update-shell
```

安装完成后重开终端，运行 `udl doctor` 检查依赖状态。

### 方式二：使用 `pip` 安装

```bash
pip install git+https://github.com/kkchara/uni-dl.git
```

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

# 4. 预览链接路由方案（不实际下载）
udl probe "https://x.com/user/status/123" "https://v.douyin.com/abc/"

# 5. 环境体检与配置管理
udl doctor
udl config show
udl config set download_dir "/path/to/downloads"
udl config set proxy "http://127.0.0.1:7890"
```

---

## 浏览器插件联动（Chrome / Edge）

1. **启动本地队列服务**（仅监听 `127.0.0.1`，默认端口 `17890`，强制 Bearer Token 鉴权）：
   ```powershell
   # Windows 推荐：开启开机静默自启动并立即后台运行（无控制台窗口）
   udl autostart enable

   # 或手动控制后台服务 / 查看状态与内存占用
   udl serve --bg
   udl serve --status
   udl serve --stop
   ```
   > macOS / Linux 可直接使用 `udl serve` 前台或配合 systemd / launchd 后台运行。

2. **加载配套扩展程序**：
   - 运行 `udl ext --open`（或直接打开仓库内的 `extension/` 目录）；
   - 打开 `chrome://extensions` 或 `edge://extensions` → 开启**开发者模式** → 点击**加载已解压的扩展程序** → 选择 `extension` 目录。

3. **填入本机 Token**：
   - 在终端执行 `udl token` 查看本机自动生成的随机 Token；
   - 点击浏览器工具栏 **uni-dl** 图标 → 右上角设置图标 → 粘贴 Token 保存即可。

4. **开始使用**：
   - 在任意网页、视频、链接、图片或框选文本上**右键 → uni-dl 快捷下载**，即可直接选择画质、提取 MP3、转 GIF 或批量下载；
   - 点击工具栏图标可查看实时队列、切换明暗主题或批量粘贴链接。

---

## 安全与隐私说明

- 本地服务默认只绑定 `127.0.0.1`，且严格校验 `Authorization: Bearer <token>` 与扩展来源（`chrome-extension://` / `moz-extension://` / `localhost`），外部网页无法跨域调用。
- 插件透传的 Cookie 仅临时写入用户目录 `~/.uni-dl/tmp_cookies/` 供当次任务读取，任务结束即自动删除，不会写入历史记录或上传至任何第三方服务器。
- 本项目仅供个人学习、备份与技术研究使用，请遵守各平台服务条款与当地法律法规，切勿用于侵权用途。

## 许可证

[MIT License](LICENSE)
