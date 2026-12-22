# uni-dl (`udl`)

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="PRIVACY.md">隐私政策</a>
</p>

[![uni-dl 目前最好用的媒体下载器插件，用视频、音频、图片三个按钮拖放下载](docs/media/live-wide.jpg)](https://github.com/kkchara/uni-dl/releases/latest)

<p align="center">
  <a href="https://kkchara.github.io/uni-dl/"><strong>在线体验 · 免安装</strong></a>　·
  <a href="https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe"><strong>Windows 安装器</strong></a>　·
  <a href="https://github.com/kkchara/uni-dl/releases/latest"><strong>下载浏览器扩展</strong></a>　·
  <a href="#快速上手">安装指南</a>　·
  <a href="#命令行用法">命令行用法</a>　·
  <a href="docs/media/">宣传图与动图</a>
</p>

**想存什么，就拖什么。** 按 `Alt + Shift + D` 唤出工具条，把「视频」「音频」或「图片」拖到网页里的内容上，看到高亮后松手。想一次保存多项，单击对应的按钮，再在网页上拉出选框。

同一段视频，拖「音频」只存音轨，拖「视频」保存视频，拖「图片」会截取松手时的画面，保存为 PNG。遇到 X 的 GIF 或 Pixiv 动图，则保留完整动画。扩展可独立使用，也能自动连接本机 `udl` 服务加速下载。

<p align="center">
  <img src="docs/media/quick-cuts.gif" width="592" alt="10 秒看六次拖放，依次保存城市车流、咖啡拉花、吉他图片、滑板短片、鱼群动图和海岸航拍">
</p>

<details>
<summary><strong>只想存一张，还是整组都要？</strong> 展开看两次拖放的区别</summary>

把「图片」拖到海报上，只保存选中的那一张。拖到帖子标题上，整组高亮，松手就能一起保存。

![同一个图片按钮，拖到单张海报和帖子标题时分别高亮一张和整组](docs/media/single-vs-gallery.gif)

</details>

<details>
<summary>另一款 3D 封面与竖屏宣传图</summary>

![uni-dl 3D 版宣传图，按住工具条上的按钮直接拖放](docs/media/orb-wide.jpg)

[3D 版竖屏封面](docs/media/orb-vertical.jpg) · [实拍版竖屏封面](docs/media/live-vertical.jpg)

</details>

演示使用早期版本的真实扩展在本地模拟页面录制，已剪短等待时间。新版使用「图片」按钮，拖到普通视频时保存当前帧。实际支持情况取决于站点和媒体类型，部分站点需要登录或本机加速。[素材与署名](docs/media/#素材来源)

## 核心亮点

### 1. 网页拖放即下（告别繁琐右键菜单）
- 点击工具栏 **uni-dl** 图标或按 `Alt + Shift + D`，页面右上角立即呼出悬浮工具条。工具条使用 Shadow DOM 隔离，收起时移除界面并停止轮询。
- 三个直觉化拖放按钮，**拖动哪个就下载哪个**：
  - **视频**　拖到播放器、视频卡片、嵌入播放器或媒体链接上松手下载。支持识别透明遮罩下的媒体，遇到 MSE `blob:` 地址时通过作品链接或页面嗅探流解析。
  - **音频**：独立模式支持从 MP4 和常见未加密 HLS 中分离音轨，也可直接下载 B 站 DASH 纯音轨。连接本机 `udl` 后可用 FFmpeg 从视频提取 MP3，已有的纯音频直链保留原格式。
  - **图片**：拖到具体单张图片/单个动图（含 X/Twitter 4 图网格与 GIF、微博九宫格、小红书/抖音轮播、Instagram 遮罩）时精准仅下该单项；拖到整条推文/卡片文字区域时下载整组图集并将动图（Twitter GIF / Pixiv Ugoira / Imgur / Tenor / Giphy / 实况图）自动转为真 `.gif`（无残留 `.mp4`）；同时支持 CSS 背景图、`<canvas>` 导出 PNG 与内嵌 `<svg>` 矢量图。
- **嵌入播放器**　同源 iframe 支持逐层定位媒体。跨域时，「视频」和「音频」会尝试使用可识别的嵌入地址。若无法识别，请打开原播放页，或在工具条中手动选择媒体流。要截帧，请在原播放页播放视频后拖动「图片」。
- **自定义分类下载位置**：在管理面板（或 `udl config set video_dir / audio_dir / image_dir`）可分别为视频、音频、图片指定默认目录（本地加速支持系统目录选择器与任意硬盘绝对路径，纯浏览器独立模式支持分类子目录）。
- **工具栏动态下载图标**：下载时显示旋转进度环、下落箭头与活跃任务数。完成后闪现绿色对勾，闲置时停止动画并恢复原图标。
- **本页已嗅探流列表 & 悬浮条位置记忆**：展开二级面板即可查看当前网页被动嗅探到的视频 / 音频 / HLS (`.m3u8`) / GIF 流列表，支持一键下载、提音频或复制直链；拖拽移动悬浮条后位置自动持久化保存，并支持一键明暗主题同步。
- **松手前确认目标**　拖动时四角高亮选中范围，鼠标旁显示将保存的内容。能从页面确认时还会显示图片尺寸、当前视频分辨率、时长、图集数量或动图帧数。预告不请求缩略图，视频的实际下载画质由可用资源和下载引擎决定。只有出现高亮和“松手下载”才会提交。拖到点赞、评论、分享等操作按钮或无关空白处时不提交。
- **框选批量下载**　单击按钮后页面变暗，出现十字准星。按住鼠标左键向任意方向拖动，和选框相交的可识别媒体会高亮并编号。松手仅提交选中项，同一资源在这次选区里只提交一次。按 `Esc` 或右键取消。没有选中目标时不会下载整页。
- **按类型选择**　「视频」选择视频，「音频」选择音频和可提取音轨的视频，「图片」选择图片、动图及视频当前帧。需要完整图集时，仍可将「图片」直接拖到帖子文字上。
- **批量进度与补下**　网页图集和多项框选会在任务列表中按组显示进度。展开可查看单项结果。个别下载失败时其他项目继续，整组结束后点「重试失败项」只补失败的内容。重试信息仅保留在当前浏览器会话中。
- **对准正在看的内容**　同页有多段视频时优先匹配指针下的播放器。若无法确定媒体流归属，可在「本页已嗅探流」中手选。保存图片时优先使用网页提供的原图链接或当前画面对应的高清版本。
- **拖动取消**　拖动时悬浮条和展开的抽屉会变成半透明取消区。移回该区域松手或按 `Esc` 即可取消。
- **拖动轨迹与完成提示**　拖尾颜色跟随按钮，停止移动后淡出。开启系统的“减少动态效果”时不绘制拖尾。点击右下角放大的完成提示可定位文件。
- **下载队列**　展开原有面板即可查看进度、速度和预计剩余时间。任务支持时才会显示暂停、继续或重试。完整管理面板可以把排队中的任务置顶，正在下载的任务会继续运行。
- **更新提醒**　守护进程启动时和运行期间每 30 分钟检查 GitHub 正式发布。扩展图标空闲时显示 ↑ 提示可用更新，展开面板可查看操作指引。

**截图与动图**　普通视频按松手时的画面保存 PNG，不截图整个网页。画面未加载、受保护或无法读取时会提示。原生 GIF 等动图保留原始文件，明确以视频承载的动图会转成完整时长的 GIF。浏览器转码会在完整时长内抽取最多 600 帧，超出处理能力时会提示使用本机加速。本机转换使用任务独立的临时目录，结束后清理中间文件。之前单独下载的视频、其他任务的文件都保留。同名文件会自动编号。转换失败会显示错误。

**Pixiv 动图（Ugoira）**　把「图片」拖到播放器或封面上，也可以单击「图片」再框选动图。扩展会按作品的帧顺序和播放时长生成一个 GIF。独立模式等比缩放至最大 720×960，本机加速使用配置的 GIF 宽度。两种模式均支持 2 至 2000 帧。若作品需要登录，请先在浏览器中登录 Pixiv。本机加速还需要允许扩展向本机服务传递该站点的 Cookie，或配置可用的 Cookie 文件。

### 2. 方案 C 双模架构：独立可用 + 本机零配置自动加速
- **纯浏览器独立模式（零依赖，仅装插件即用）**
  - 内置非阻塞 `webRequest` 实时媒体流嗅探、`declarativeNetRequest` 自动防盗链 `Referer` / UA 注入、纯 JS 抖音/小红书/快手/X/B站解析器、纯 JS MP4 无损音轨分离（`.aac`）与未加密 HLS (`.m3u8`) 分片合并，以及按需创建/自动销毁的 Offscreen Worker。
- **本机自动加速模式（默认免复制 Token）**
  - 若本机同时运行 `udl serve` 或 `udl-daemon`，插件自动探测 `127.0.0.1:17890` 并核对服务标识，连接后支持以下功能。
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

**Windows 完整版**　[下载 uni-dl-Setup.exe](https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe)，双击后选择安装选项。安装器联网补齐依赖，启动本机服务，自动打开引导页。Chrome / Edge 的扩展文件已随附，按引导复制目录并在开发者模式加载一次即可。Firefox 请按指引使用专用 ZIP。看到「扩展已连接」就可以关闭安装器了。

### 如何让你的 Agent 安装

复制这段话给你的 Agent

```text
请帮我安装 uni-dl 完整版，官方仓库是 https://github.com/kkchara/uni-dl 。
先检查我的系统、浏览器和已有安装，保留现有配置，别打断下载或暂停的任务。
按仓库中文 README 的方式 B 检查并运行对应的官方安装脚本，安装本机服务、FFmpeg 和浏览器扩展，开启当前用户登录自启动。
运行 udl doctor 和 udl serve --status 核实结果，再用 udl ext --guide 打开本机安装指引。
需要我在浏览器确认时，告诉我该点哪里、选择哪个目录或 ZIP。不要修改浏览器策略，不要输出 Token 或 Cookie。
最后分别报告本机服务和浏览器扩展的连接状态，未确认的步骤请标明。
```

### 方式 A：只安装浏览器插件（推荐，零依赖开箱即用，支持 Chrome / Edge / Firefox）
1. **Chrome / Edge**：前往 [Releases](https://github.com/kkchara/uni-dl/releases) 下载最新 `uni-dl-extension-v*.zip` 并解压（或直接克隆本仓库使用 `extension/` 目录），打开 `chrome://extensions`（或 `edge://extensions`）→ 开启右上角**开发者模式** → **加载已解压的扩展程序** → 选择该目录。
2. **Firefox (128+)**：前往 [Releases](https://github.com/kkchara/uni-dl/releases) 下载最新 `uni-dl-extension-firefox-v*.zip`（或运行 `python scripts/build_extensions.py` 本地打包），打开 `about:debugging#/runtime/this-firefox` → **临时载入附加组件** → 选择 zip 包或解压后的 `manifest.json`（Firefox 需在扩展管理中授予站点权限以支持全站嗅探）。
3. 打开普通网页，点击工具栏 **uni-dl** 图标（或按 `Alt + Shift + D`），把 **视频 / 音频 / 图片** 拖到媒体或帖子，看到高亮后松手。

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

脚本安装后运行 `udl ext --guide` 打开同一引导页。也可用 `udl ext --open` 直接打开扩展目录，或用 `udl ext --path` 输出路径。

---

## 拖放选项、批量重试与下载记录

| 操作 | 效果 |
| --- | --- |
| 拖动按钮到媒体上松手 | 按默认值下载。重复拖放同一资源时会定位进行中的任务。已保存的文件仍在时，可选「查看文件」或「重新下载」。 |
| 按住 `Shift` 松手 | 临时选格式、画质上限和保存位置。勾选记住后只影响当前域名。 |
| 按住 `Ctrl` 或 `⌘` 松手 | 选择本次保存目录。没看到系统窗口时可以在页面内手动输入路径。确认后任务入队，取消不会下载。纯浏览器模式使用「另存为」。 |
| 展开「批量下载」 | 查看每项结果、复制失败链接、仅重试失败项。切到自动模式并连接本机后，可以用本机重试。 |
| 打开面板的「下载记录」 | 按名称、路径、时间、站点、类型或状态筛选，复制路径、定位文件、回到原页，或清理已缺失的记录。 |

- 两端请使用同一批构建的扩展和服务。纯浏览器模式不自动探测本机。显式转码和画质查询需要新版服务，可用画质和大小取决于站点。直链通常只有当前规格。macOS 上如缺少 WebP 编码器，可用 `brew install webp` 安装。MP4 仅尝试重新封装，保留原始音轨时可能使用 MKA 容器。转换 FLAC 无法补回原始音源已丢失的细节。
- 「站点偏好」按完整域名设置目录、模板、画质、格式、Cookie 透传、嗅探和普通文件接管。全局关闭 Cookie 透传优先。粘贴的批量链接不会自动透传 Cookie。带临时参数的重试链接仅在浏览器会话中保留。过期后需要回原页重新获取。
- 记录可保留每个引擎最近 30、100 或 200 条。清理记录不会删除下载文件。缩略图由本机 FFmpeg 按需生成，浏览器独立下载显示类型。浏览器下载记录被外部清除时，文件状态可能无法确认。

## 自定义媒体文件名

在管理面板展开「默认下载位置 → 媒体文件名模板」，点击变量插入到光标处，查看示例后点「保存模板」。默认 `{title}_{timestamp}` 会生成类似 `海岸航拍_20261220_081212_345.mp4` 的文件名。只想保留原名时可填 `{title}`。

| 变量 | 内容 |
| --- | --- |
| `{title}` | 页面或媒体标题，或下载引擎给出的原文件名（不含扩展名） |
| `{site}` | 来源站点域名 |
| `{timestamp}` | 本地日期和时间，精确到毫秒 |
| `{date}`、`{time}` | 分开插入日期和时间，如 `20261220`、`081212_345` |
| `{index}` | 文件序号，从 `01` 开始 |
| `{author}`、`{author_id}`、`{post_id}` | 作者、作者 ID、作品 ID |
| `{upload_date}`、`{resolution}`、`{duration}` | 发布日期、分辨率、时长（秒） |

缺少的元数据用 `unknown` 代替。站点偏好里可以分别填子目录 `{author}` 和文件名 `{post_id}_{title}`。子目录只生成一层，避免站点字段改变保存路径。

模板只写文件名，扩展名由最终格式决定。多文件图集会自动补齐序号，同名文件保留并自动编号。纯浏览器模式和本机加速共用同一设置，本机服务需更新到 v0.5.9 或更高版本。普通文件接管和命令行下载沿用原有命名规则。

## 大文件下载与恢复

- **本机直链**　服务器支持分段且能核实文件版本时，按文件大小选择连接数。小于 10 MiB 使用单连接，从 10 MiB、100 MiB、1 GiB 起分别最多使用 2、4、8 个连接。短暂断线会重试，分段响应异常时回退到单连接。
- **暂停和继续**　可续传的直链暂停后会释放下载名额。服务重启时，有有效断点的公开直链会继续，手动暂停的任务保持暂停。带临时参数、登录会话的任务可能需要换链接。取消任务会清理它的断点，清空历史不会移除已暂停的任务。浏览器独立模式使用浏览器自身的暂停和继续能力。转码时不显示暂停按钮。
- **临时地址失效**　原标签页还开着时，扩展会尝试一次从页面查找同一资源的新地址。未能恢复时，在任务上点「换链接」，30 秒内回到原网页把「视频」重新拖到同一媒体上，普通文件则再次点击原链接。续传会核对来源、路径、文件版本和长度。不能确认一致时会从头下载。
- **普通文件接管（默认关闭）**　在管理面板的高级设置里开启并保存。本机服务在线时，直接左键点击 ZIP、7Z、ISO、PDF、Office 文档和常见安装包等文件链接，会交给本机队列并保存到默认下载目录。右键另存、带修饰键的点击、隐私窗口、脚本触发的下载和新窗口链接仍由浏览器处理。接管不成功时回到浏览器原有行为。

## 登录自启动与自动更新

**Windows 用户从 0.6.2 或更早版本升级时，请先运行新版 [uni-dl-Setup.exe](https://github.com/kkchara/uni-dl/releases/latest/download/uni-dl-Setup.exe)。** 旧版命令行手动升级时可能占用自己的 Python 解释器，导致环境只删除了一部分。关闭其他正在运行的 udl 命令，等下载完成再安装。已损坏的安装也可以用新版安装器覆盖修复。

从 0.6.5 起，Windows 上由 uv 管理的正式安装采用独立更新程序。手动运行 `udl update` 或后台发现新版时，会先在临时目录预装，再等旧进程退出。文件仍被占用时保留旧版。切换期间原环境和启动器单独保存，新版本通过命令行、扩展与服务检查后才确认安装。安装或启动验证失败时恢复旧版，并尝试重启原本运行的服务。

命令行显示「预检已通过」后会退出以释放文件。稍后运行 `udl update --status` 查看最终结果，也可查看 `%LOCALAPPDATA%\uni-dl\updates\last-update.json`。如有占用提示，先关闭对应进程再试。后台运行期间使用 `--no-restart` 会暂缓需要切换环境的更新。

- 一键安装默认注册**当前用户登录时启动**。已单独安装 CLI 的用户可运行 `udl autostart enable` 注册并立即启动，用 `udl serve --status` 查看自启动、运行版本和最近一次检查。运行 `udl autostart disable` 取消注册。
- 后台服务使用 `udl-daemon` 或 `udl serve --bg`。启动时检查 GitHub 正式版与下载引擎依赖，此后每 30 分钟仅检查 GitHub。新版会等队列空闲且没有暂停任务时安装，服务更新成功后静默重启，网络失败在后续轮询重试。仅扩展变化时不重启服务。前台 `udl serve` 只检查与提示。
- `udl config set auto_update_on_start false` 关闭本机自动检查和安装，改用 `true` 恢复，下一轮检查时生效。源码模式仅在干净的 main 或 master 分支尝试快进到发布标签，避免覆盖开发中的修改。未提交、分支不符或无法快进时请先自行处理源码。
- 插件独立运行时也会每 30 分钟检查一次。使用自定义解压目录时，可用 `udl update --ext --ext-dir <目录>` 绑定并同步。出现“下载新版”时，将对应浏览器的压缩包解压到原目录。出现“插件文件已就绪”时，直接打开“管理扩展”，在 Chrome / Edge 的开发者模式下点 uni-dl 的“重新加载”，或在 Firefox 的 `about:debugging#/runtime/this-firefox` 中重新载入。最后刷新使用中的网页。

### 给朋友安装和维护

Windows 可以直接发 `uni-dl-Setup.exe`。首次安装需要联网。默认扩展目录为 `%LOCALAPPDATA%\uni-dl\extension`，安装日志、缓存安装包和上一版扩展备份分别放在同级的 `logs`、`updates`、`backup` 目录。运行 `udl ext --path` 可确认实际路径，用 `udl ext --sync` 可从已安装的 wheel 同步。已有的自定义目录和开发源码目录会保留。曾从 Python 安装目录加载扩展的用户需要在浏览器中改为加载固定目录。

再次打开安装器可以检查正式版、重新安装缓存的当前版本、回退到上一份有校验记录的安装包，或卸载本机服务。回退同时恢复默认扩展并暂停自动更新，之后可用 `udl config set auto_update_on_start true` 重新开启。配置、历史和下载文件保留，浏览器里的扩展需要自行重新加载或移除。缓存不可用时，直接使用对应版本的安装器。

发布使用 GitHub Releases。Windows 上在仓库根目录运行 `python scripts/build_release.py --tag v0.6.6` 可在 `dist/release` 生成配套的安装器、wheel、两种扩展 ZIP 和 `checksums.sha256`。标签需要与源码中的版本一致。手动运行 Release 工作流可下载构建产物，推送版本标签会生成待审核草稿。uni-dl 本体不发布到 PyPI，上游依赖仍可从 Python 包源安装。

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
udl update --check      # 检查 GitHub 正式版和上游依赖版本
udl update --status     # 查看 Windows 独立更新程序的最终结果
udl update --deps       # 仅快速升级依赖开源引擎（推荐 YouTube/X 解析失效时执行）
udl update --self       # 仅更新 uni-dl 本体（含同步浏览器插件）
udl update --ext        # 仅更新浏览器插件文件（需在 chrome://extensions 点一次刷新）
udl update --ext-dir <路径> # 绑定 Release zip 解压目录，后续 `udl update` 自动同步至此
udl update --system     # 顺便通过 winget/brew 升级 FFmpeg / Node.js / Deno
udl config show
```

---

## 安全与隐私说明

- 完整隐私政策请查阅 [PRIVACY.md](PRIVACY.md)。
- 服务默认监听 `127.0.0.1`。只有回环监听和回环连接才允许扩展免密。此模式检查扩展来源格式和客户端标识，依赖对本机进程和其他扩展的信任，无法证明扩展身份。需要严格鉴权时执行 `udl config set allow_extension_origin false` 并重启服务，用 `udl token` 查看令牌后填入面板。
- 浏览器 Cookie 仅可透传给本机回环地址，可在高级设置关闭。自定义远程服务需要 HTTPS 和手动 Token，插件不会向其透传站点 Cookie。本机直链、页面和媒体请求分别按目标地址筛选 Cookie，外部下载引擎所需的临时 Cookie 文件在任务结束时清理。
- 选择“仅本机加速”后，服务离线会提示连接失败。需要浏览器独立下载时请切换为“自动切换”或“纯浏览器”。
- 扩展同步只清理上次同步后未被修改的过期文件。首次同步到旧目录时会保留来源不明的其他文件。如果目标版本比内置版本新，默认保留较新版本。
- 本项目仅供个人学习、备份与技术研究使用，请遵守各平台服务条款与当地法律法规。

## 许可证

[MIT License](LICENSE)
