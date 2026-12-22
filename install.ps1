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
    [switch]$Setup,
    [ValidateSet("Install", "Check", "Repair", "Uninstall", "Rollback")]
    [string]$Maintenance = "Install",
    [string]$RepoUrl = "git+https://github.com/kkchara/uni-dl.git"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Step([string]$Msg) {
    if ($Setup) { [Console]::WriteLine("UDL_STEP " + $Msg.Substring(0, 1)) }
    Write-Host ""
    Write-Host "==> $Msg" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
    Write-Host "    [OK] $Msg" -ForegroundColor Green
}

function Write-Warn([string]$Msg) {
    if ($Setup) { [Console]::WriteLine("UDL_WARN " + $Msg) }
    Write-Host "    [!] $Msg" -ForegroundColor Yellow
}

function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $combined = @($machine, $user, (Join-Path $HOME ".local\bin"), $env:Path) -split ";" | Where-Object { $_ } | Select-Object -Unique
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
    winget install --id $Id -e --source winget --accept-source-agreements --accept-package-agreements --silent | Out-Host
    $ok = ($LASTEXITCODE -eq 0)
    Refresh-SessionPath
    return $ok
}

$appRoot = Join-Path $env:LOCALAPPDATA "uni-dl"
function Get-UniDlInstalledVersion {
    if (-not (Test-Cmd "udl")) { return "" }
    # The launcher can survive an interrupted uv install without site-packages.
    $ErrorActionPreference = "Continue"
    $text = (& udl --version 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $text -match '^uni-dl ([0-9.]+)$') { return $Matches[1] }
    return ""
}

function Get-UniDlCachedWheel([string]$Slot) {
    # Repair and rollback must also work when importing uni_dl is impossible.
    $updates = Join-Path $appRoot "updates"
    $state = Join-Path $updates "installed.json"
    if (-not (Test-Path -LiteralPath $state -PathType Leaf)) { return }
    $item = (Get-Content -LiteralPath $state -Raw -Encoding UTF8 | ConvertFrom-Json).$Slot
    if (-not $item -or $item.version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { return }
    $path = Join-Path $updates "uni_dl-$($item.version)-py3-none-any.whl"
    if ((Test-Path -LiteralPath $path -PathType Leaf) -and
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $item.sha256) { return $path }
}

function Get-UniDlRelease {
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/kkchara/uni-dl/releases/latest" -TimeoutSec 20
    if ($release.draft -or $release.prerelease -or $release.tag_name -notmatch '^v?\d+\.\d+\.\d+(\.\d+)?$') {
        throw "没有可用的正式版本"
    }
    return $release
}
function Get-UniDlPackage {
    $release = Get-UniDlRelease
    $tag = $release.tag_name
    $version = $tag.TrimStart("v", "V")
    $name = "uni_dl-$version-py3-none-any.whl"
    if ($name -notin $release.assets.name) {
        return "https://github.com/kkchara/uni-dl/archive/refs/tags/$tag.zip"
    }
    $updates = Join-Path $appRoot "updates"
    New-Item -ItemType Directory -Force -Path $updates | Out-Null
    $dest = Join-Path $updates $name
    $temp = "$dest.$PID.part"
    $base = "https://github.com/kkchara/uni-dl/releases/download/$tag"
    try {
        $sums = (Invoke-WebRequest -UseBasicParsing "$base/checksums.sha256" -TimeoutSec 20).Content
        if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
        if ($sums -notmatch ("(?m)^([a-f0-9]{64})  " + [regex]::Escape($name) + "\r?$")) { throw "缺少安装包校验值" }
        $expected = $Matches[1]
        Invoke-WebRequest -UseBasicParsing "$base/$name" -TimeoutSec 90 -OutFile $temp
        if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $expected) { throw "安装包校验失败" }
        Move-Item -LiteralPath $temp -Destination $dest -Force
        return $dest
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
    }
}
Write-Host "uni-dl Windows 一键安装程序" -ForegroundColor White
if ($Setup) {
    $env:PYTHONUTF8 = "1"
    $env:PYTHONIOENCODING = "utf-8"
    $env:UV_NO_PROGRESS = "1"
    $wheel = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter "uni_dl*-py3-none-any.whl" -File)
    if ($wheel.Count -ne 1) { throw "安装包不完整，请重新下载。" }
    $RepoUrl = $wheel[0].FullName
    $logs = Join-Path $appRoot "logs"
    New-Item -ItemType Directory -Force -Path $logs | Out-Null
    $logFile = Join-Path $logs "setup.log"
    Add-Content -LiteralPath $logFile -Encoding UTF8 -Value "$(Get-Date -Format s) $Maintenance $($wheel[0].Name)"
    if ($Maintenance -eq "Check") {
        $latest = (Get-UniDlRelease).tag_name
        $installed = Get-UniDlInstalledVersion
        $current = if ($installed) { "uni-dl $installed" } else { "未检测到可用安装" }
        [Console]::WriteLine("UDL_WARN $current · 最新正式版 $latest · 可从 GitHub Releases 下载安装器。")
        exit 0
    }
    if ($Maintenance -eq "Install" -and (Test-Cmd "udl") -and
            $wheel[0].Name -match '^uni_dl-([0-9.]+)-py3-none-any\.whl$') {
        $incoming = [version]$Matches[1]
        $existing = Get-UniDlInstalledVersion
        if ($existing -and [version]$existing -gt $incoming) {
            [Console]::WriteLine("UDL_WARN 当前版本较新，已保留。如需恢复上一版，请点「回退版本」。")
            exit 1
        }
    }
    if ($Maintenance -ne "Install") {
        if (-not (Test-Cmd "uv")) { throw "未检测到 uv" }
        $uvBin = (& uv tool dir --bin | Out-String).Trim()
        if ((Test-Cmd "udl") -and (Get-Command udl).Source -ne (Join-Path $uvBin "udl.exe")) {
            throw "请使用 uv 管理的 uni-dl"
        }
        if ($Maintenance -in @("Repair","Rollback")) {
            $slot = if ($Maintenance -eq "Rollback") { "previous" } else { "current" }
            $saved = Get-UniDlCachedWheel $slot
            if ($saved) {
                $RepoUrl = $saved
            } else {
                [Console]::WriteLine("UDL_WARN 暂无对应的缓存版本，当前安装已保留。可用同版本安装器重新安装。")
                exit 1
            }
        }
    }
}

# 1. Ensure uv
if ($Maintenance -eq "Install") {
Write-Step "1/5 检查 uv (Python 工具管理器)"
Refresh-SessionPath
if (Test-Cmd "uv") {
    Write-Ok ("已安装: " + (& uv --version))
} else {
    Write-Host "    正在安装 uv..." -ForegroundColor DarkGray
    if ($Setup -and (Test-Cmd "winget")) {
        Install-WithWinget "astral-sh.uv" "uv" | Out-Null
    } else {
        Invoke-RestMethod "https://astral.sh/uv/install.ps1" | Invoke-Expression
    }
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

if ($sourceSpec -eq "git+https://github.com/kkchara/uni-dl.git") {
    $sourceSpec = Get-UniDlPackage
}
if ($Setup -and $Maintenance -eq "Install") {
    # uv records the source in its receipt. Resolve it outside Setup's temporary folder.
    $updates = Join-Path $appRoot "updates"
    New-Item -ItemType Directory -Force -Path $updates | Out-Null
    $cached = Join-Path $updates $wheel[0].Name
    if ($cached -ne $sourceSpec) {
        $staged = "$cached.$PID.part"
        try {
            Copy-Item -LiteralPath $sourceSpec -Destination $staged
            if ((Get-FileHash -LiteralPath $staged).Hash -ne (Get-FileHash -LiteralPath $sourceSpec).Hash) {
                throw "安装包复制失败"
            }
            Move-Item -LiteralPath $staged -Destination $cached -Force
        } finally {
            if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Force }
        }
    }
    $sourceSpec = $cached
}
$restart = $false
if (Test-Path -LiteralPath "$HOME\.uni-dl\config.json") {
    $cfg = Get-Content -LiteralPath "$HOME\.uni-dl\config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.host -notin @("127.0.0.1", "localhost")) { throw "本机向导仅支持回环地址" }
    $api = "http://127.0.0.1:$([int]$cfg.port)/api"
    try { $health = Invoke-RestMethod "$api/health" -TimeoutSec 3 -MaximumRedirection 0 }
    catch [System.Net.WebException] {
        if ($_.Exception.Status -ne "ConnectFailure") { throw }
        $health = $null
    }
    if ($health) {
        if ($health.app -ne "uni-dl") { throw "本机服务端口被占用" }
        $queue = Invoke-RestMethod "$api/tasks" -Headers @{Authorization="Bearer $($cfg.token)"} -TimeoutSec 3 -MaximumRedirection 0
        if ($health.updating -or $queue.active_count -or ($queue.tasks | Where-Object { $_.status -in @("queued","running","paused","pausing") })) {
            [Console]::WriteLine("UDL_BUSY")
            throw "请等现有任务和更新结束后重试"
        }
        $restart = $true
    }
}
$toolDir = Join-Path ((& uv tool dir | Out-String).Trim()) "uni-dl"
$existingTool = Test-Path -LiteralPath (Join-Path $toolDir "uv-receipt.toml") -PathType Leaf
$transaction = $existingTool -and -not $Local -and $Maintenance -ne "Uninstall" -and $sourceSpec.EndsWith(".whl")
if (-not $transaction -and ($restart -or (-not $Setup -and (Test-Cmd "udl")))) {
    # Stop running daemon cleanly before upgrading binaries on Windows
    & udl serve --stop 2>$null | Out-Null
    if ($restart -and $LASTEXITCODE -ne 0) { throw "本机服务未安全停止" }
}
if ($Maintenance -eq "Uninstall") {
    if (-not $Setup) { throw "请通过安装向导卸载" }
    $run = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    $entry = Get-ItemPropertyValue -LiteralPath $run -Name UniDLServer -ErrorAction SilentlyContinue
    if ($entry -and $entry.Trim('"') -eq (Join-Path $uvBin "udl-daemon.exe")) {
        Remove-ItemProperty -LiteralPath $run -Name UniDLServer
    }
    & uv tool uninstall uni-dl
    if ($LASTEXITCODE -ne 0) { throw "卸载失败" }
    Add-Content -LiteralPath $logFile -Encoding UTF8 -Value "$(Get-Date -Format s) uninstalled"
    exit 0
}

if ($transaction) {
    # Load the coordinator out of the new installer, never the running tool.
    # The currently installed CLI may already be missing its Python modules.
    $bootstrap = if ($Setup) { $wheel[0].FullName } else { $sourceSpec }
    $external = (& uv python find --system 3.12 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $external) { throw "未找到工具环境外的 Python 3.12" }
    $entry = 'import sys; sys.path.insert(0, sys.argv[1]); from uni_dl.win_update import setup; sys.exit(setup(*sys.argv[2:]))'
    # -I ignores PYTHONUTF8. Explicitly match the installer's UTF-8 pipe even
    # when Windows uses a legacy ANSI code page for redirected output.
    $result = & $external -I -B -X utf8 -c $entry $bootstrap $sourceSpec (Get-Command uv).Source $toolDir $Maintenance
    if ($LASTEXITCODE -ne 0) {
        if ($result) { Write-Warn ($result | Select-Object -Last 1) }
        throw "未完成版本切换，请检查更新结果"
    }
    Write-Ok ($result | Out-String).Trim()
} elseif ($Setup) {
    & uv tool install --upgrade --python 3.12 $sourceSpec
} elseif ($Local -and (Test-Path (Join-Path $sourceSpec "pyproject.toml"))) {
    & uv tool install --force --editable $sourceSpec
} else {
    & uv tool install --force --upgrade $sourceSpec
}
if ($LASTEXITCODE -ne 0) {
    if ($restart -and (Test-Cmd "udl")) { & udl serve --bg | Out-Null }
    throw "uni-dl 安装失败，请检查网络或 Python/git 环境。"
}

$toolBin = (& uv tool dir --bin | Out-String).Trim()
if ($toolBin -notin ($env:Path -split ";")) {
    & uv tool update-shell | Out-Null
    Refresh-SessionPath
}
if ($toolBin) { $env:Path = "$toolBin;$env:Path" }

if (-not (Test-Cmd "udl")) {
    throw "未在 PATH 中找到 udl，请重新打开终端后重试。"
}
Write-Ok ("安装成功: " + (Get-Command udl).Source)

if (-not $transaction -and -not $Local -and $sourceSpec.EndsWith(".whl")) {
    $sync = @("ext", "--sync", "--wheel", $sourceSpec, "--path")
    if ($Maintenance -eq "Rollback") { $sync += "--rollback" }
    & udl @sync | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "扩展同步失败，请检查原扩展目录" }
}
# 5. Start background daemon & configure autostart
Write-Step "5/5 启动后台守护进程并配置开机自启动"
if ($NoAutostart -or $Maintenance -in @("Repair", "Rollback")) {
    & udl serve --bg
} else {
    & udl autostart enable
}
if ($LASTEXITCODE -ne 0) {
    throw "后台启动或自启动配置失败，请运行 udl serve --status 检查。"
}

$extDir = (& udl ext --path 2>$null | Out-String).Trim()
if ($Setup) {
    if (-not $extDir -or -not (Test-Path -LiteralPath (Join-Path $extDir "manifest.json"))) {
        throw "未找到随附的扩展"
    }
    $guide = (& udl ext --guide-url | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "无法连接安装向导" }
    Add-Content -LiteralPath $logFile -Encoding UTF8 -Value "$(Get-Date -Format s) ready $extDir"
    [Console]::WriteLine("UDL_DIR " + $extDir)
    [Console]::WriteLine("UDL_URL " + $guide)
}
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
Write-Host "在浏览器中继续安装并检查连接: udl ext --guide" -ForegroundColor Cyan

if ($OpenExt -and $extDir -and (Test-Path $extDir)) {
    Start-Process explorer.exe $extDir
}
