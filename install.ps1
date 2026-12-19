<#
.SYNOPSIS
    One-click installer for uni-dl (CLI + silent background daemon + browser extension helper) on Windows.

.DESCRIPTION
    Automatically checks and installs:
      1. uv (Python package/tool manager; also manages Python 3.12 automatically)
      2. FFmpeg (via winget)
      3. Node.js LTS (optional, via winget; recommended for YouTube JS challenges)
      4. uni-dl (udl + udl-daemon)
    Then enables Windows silent login autostart, starts the daemon, and prints the extension folder.

.EXAMPLE
    irm https://raw.githubusercontent.com/kkchara/uni-dl/main/install.ps1 | iex

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Local -OpenExt
#>
param(
    [switch]$Local,
    [switch]$SkipNode,
    [switch]$NoAutostart,
    [switch]$OpenExt,
    [string]$RepoUrl = "git+https://github.com/kkchara/uni-dl.git"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Step([string]$Msg) {
    Write-Host ""
    Write-Host "==> $Msg" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
    Write-Host "    [OK] $Msg" -ForegroundColor Green
}

function Write-Warn([string]$Msg) {
    Write-Host "    [!] $Msg" -ForegroundColor Yellow
}

function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $combined = @($machine, $user, (Join-Path $HOME ".local\bin")) | Where-Object { $_ }
    $env:Path = ($combined -join ";")
}

function Test-Cmd([string]$Name) {
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Install-WithWinget([string]$Id, [string]$DisplayName) {
    if (-not (Test-Cmd "winget")) {
        Write-Warn "未检测到 winget，请手动安装 $DisplayName。"
        return $false
    }
    Write-Host "    正在通过 winget 安装 $DisplayName ($Id)..." -ForegroundColor DarkGray
    winget install --id $Id -e --accept-source-agreements --accept-package-agreements --silent
    $ok = ($LASTEXITCODE -eq 0)
    Refresh-SessionPath
    return $ok
}

Write-Host "uni-dl Windows 一键安装程序" -ForegroundColor White

# 1. Ensure uv
Write-Step "1/5 检查 uv (Python 工具管理器)"
Refresh-SessionPath
if (Test-Cmd "uv") {
    Write-Ok ("已安装: " + (& uv --version))
} else {
    Write-Host "    正在安装 uv..." -ForegroundColor DarkGray
    Invoke-RestMethod "https://astral.sh/uv/install.ps1" | Invoke-Expression
    Refresh-SessionPath
    if (-not (Test-Cmd "uv")) {
        throw "uv 安装失败，请重新打开终端后再试，或访问 https://docs.astral.sh/uv/"
    }
    Write-Ok ("安装完成: " + (& uv --version))
}

# 2. Ensure FFmpeg
Write-Step "2/5 检查 FFmpeg (用于音视频混流、MP3 提取与真 GIF 转换)"
if (Test-Cmd "ffmpeg") {
    Write-Ok ("已安装: " + (Get-Command ffmpeg).Source)
} else {
    if ((Install-WithWinget "Gyan.FFmpeg" "FFmpeg") -and (Test-Cmd "ffmpeg")) {
        Write-Ok ("安装完成: " + (Get-Command ffmpeg).Source)
    } else {
        Write-Warn "FFmpeg 暂未出现在当前 PATH 中；若刚安装完成，请重启终端后再运行 udl doctor。"
    }
}

# 3. Optional JS runtime (Node.js LTS)
Write-Step "3/5 检查 JS 运行时 (Node.js / Deno，用于 YouTube 解析)"
if (Test-Cmd "deno") {
    Write-Ok ("已安装 Deno: " + (Get-Command deno).Source)
} elseif (Test-Cmd "node") {
    Write-Ok ("已安装 Node.js: " + (& node --version))
} elseif ($SkipNode) {
    Write-Warn "已按参数跳过 Node.js 安装（可随时手动安装）。"
} else {
    if ((Install-WithWinget "OpenJS.NodeJS.LTS" "Node.js LTS") -and (Test-Cmd "node")) {
        Write-Ok ("安装完成: Node.js " + (& node --version))
    } else {
        Write-Warn "跳过或未检测到 Node.js（国内站点/直链/图集不受影响，YouTube 建议安装 Node.js 或 Deno）。"
    }
}

# 4. Install / upgrade uni-dl
Write-Step "4/5 安装 / 升级 uni-dl (udl 与无窗口守护进程 udl-daemon)"
$sourceSpec = $RepoUrl
if ($Local) {
    $scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    if (Test-Path (Join-Path $scriptRoot "pyproject.toml")) {
        $sourceSpec = $scriptRoot
    } else {
        Write-Warn "未在 $scriptRoot 找到 pyproject.toml，改为从 GitHub 安装。"
    }
}

if (Test-Cmd "udl") {
    # Stop running daemon cleanly before upgrading binaries on Windows
    & udl serve --stop 2>$null | Out-Null
}

if ($Local -and (Test-Path (Join-Path $sourceSpec "pyproject.toml"))) {
    & uv tool install --force --editable $sourceSpec
} else {
    & uv tool install --force --upgrade $sourceSpec
}
if ($LASTEXITCODE -ne 0) {
    throw "uni-dl 安装失败，请检查网络或 Python/git 环境。"
}

& uv tool update-shell | Out-Null
Refresh-SessionPath

if (-not (Test-Cmd "udl")) {
    throw "未在 PATH 中找到 udl，请重新打开终端后重试。"
}
Write-Ok ("安装成功: " + (Get-Command udl).Source)

# 5. Start background daemon & configure autostart
Write-Step "5/5 启动后台守护进程并配置开机自启动"
if ($NoAutostart) {
    & udl serve --bg
} else {
    & udl autostart enable
}
if ($LASTEXITCODE -ne 0) {
    throw "后台启动或自启动配置失败，请运行 udl serve --status 检查。"
}

$extDir = (& udl ext --path 2>$null | Out-String).Trim()
Write-Host ""
Write-Host "================ 安装完成 ================" -ForegroundColor Green
Write-Host "浏览器插件目录: $extDir" -ForegroundColor Cyan
Write-Host "下一步（免填 Token，装好插件即自动加速）："
Write-Host "  1. 打开 chrome://extensions 或 edge://extensions"
Write-Host "  2. 开启「开发者模式」 -> 「加载已解压的扩展程序」 -> 选择上方目录"
Write-Host "  3. 在任意网页点击 uni-dl 图标或按 Alt+Shift+D 呼出拖放条"
Write-Host "  （如已加载过插件，直接刷新扩展卡片即可自动切换为绿色「本地加速」）"
Write-Host ""
Write-Host "常用命令: udl doctor | udl serve --status | udl autostart disable" -ForegroundColor DarkGray

if ($OpenExt -and $extDir -and (Test-Path $extDir)) {
    Start-Process explorer.exe $extDir
}
