#!/usr/bin/env bash
# One-click installer for uni-dl (CLI + background daemon + browser extension helper)
# Supports macOS (LaunchAgents) and Linux (systemd --user / XDG autostart).
#
# Usage:
#   curl -LsSf https://raw.githubusercontent.com/kkchara/uni-dl/main/install.sh | bash
#   ./install.sh --local --open-ext

set -euo pipefail

REPO_URL="${UNIDL_REPO_URL:-git+https://github.com/kkchara/uni-dl.git}"
LOCAL_INSTALL=0
SKIP_NODE=0
NO_AUTOSTART=0
OPEN_EXT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) LOCAL_INSTALL=1 ;;
    --skip-node) SKIP_NODE=1 ;;
    --no-autostart) NO_AUTOSTART=1 ;;
    --open-ext) OPEN_EXT=1 ;;
    -h|--help)
      echo "Usage: install.sh [--local] [--skip-node] [--no-autostart] [--open-ext]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

step() { printf '\n\033[36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[32m[OK]\033[0m %s\n' "$1"; }
warn() { printf '    \033[33m[!]\033[0m %s\n' "$1"; }

has_cmd() { command -v "$1" >/dev/null 2>&1; }

add_local_bin_to_path() {
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
}

install_pkg() {
  local pkg_name="$1"
  local os
  os="$(uname -s)"

  if [[ "$os" == "Darwin" ]]; then
    if has_cmd brew; then
      brew install "$pkg_name" && return 0
    else
      warn "Homebrew not found. Please install Homebrew (https://brew.sh) or install '$pkg_name' manually."
      return 1
    fi
  fi

  local sudo_cmd=""
  if [[ "$(id -u)" -ne 0 ]] && has_cmd sudo; then
    sudo_cmd="sudo"
  fi

  if has_cmd apt-get; then
    $sudo_cmd apt-get update -y && $sudo_cmd apt-get install -y "$pkg_name" && return 0
  elif has_cmd dnf; then
    $sudo_cmd dnf install -y "$pkg_name" && return 0
  elif has_cmd pacman; then
    $sudo_cmd pacman -Sy --noconfirm "$pkg_name" && return 0
  elif has_cmd zypper; then
    $sudo_cmd zypper --non-interactive install "$pkg_name" && return 0
  fi

  warn "Could not auto-install '$pkg_name' with a supported package manager. Please install it manually."
  return 1
}

echo "uni-dl 一键安装程序 ($(uname -s))"
add_local_bin_to_path

# 1. Ensure uv
step "1/5 检查 uv (Python 工具管理器)"
if has_cmd uv; then
  ok "已安装: $(uv --version)"
else
  if has_cmd curl; then
    curl -LsSf https://astral.sh/uv/install.sh | sh
  elif has_cmd wget; then
    wget -qO- https://astral.sh/uv/install.sh | sh
  else
    echo "需要 curl 或 wget 来安装 uv。" >&2
    exit 1
  fi
  add_local_bin_to_path
  if ! has_cmd uv; then
    echo "uv 安装失败，请重新打开终端或访问 https://docs.astral.sh/uv/" >&2
    exit 1
  fi
  ok "安装完成: $(uv --version)"
fi

# 2. Ensure FFmpeg
step "2/5 检查 FFmpeg (音视频混流 / MP3 提取 / GIF 转换)"
if has_cmd ffmpeg; then
  ok "已安装: $(command -v ffmpeg)"
else
  if install_pkg ffmpeg && has_cmd ffmpeg; then
    ok "安装完成: $(command -v ffmpeg)"
  else
    warn "FFmpeg 暂未安装成功，部分转码/混流功能将不可用。"
  fi
fi

if [[ "$(uname -s)" == Darwin ]] && has_cmd ffmpeg && ! has_cmd cwebp; then
  if ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -E ' (libwebp|webp) ' >/dev/null; then
    install_pkg webp || warn "如需转换 WebP，请安装 cwebp 或支持 WebP 的 FFmpeg。"
  fi
fi

# 3. Optional JS runtime (Node.js / Deno)
step "3/5 检查 JS 运行时 (Node.js / Deno，用于 YouTube 解析)"
if has_cmd deno; then
  ok "已安装 Deno: $(command -v deno)"
elif has_cmd node; then
  ok "已安装 Node.js: $(node --version)"
elif [[ "$SKIP_NODE" -eq 1 ]]; then
  warn "已跳过 Node.js 安装。"
else
  NODE_PKG="nodejs"
  [[ "$(uname -s)" == "Darwin" ]] && NODE_PKG="node"
  if install_pkg "$NODE_PKG" && has_cmd node; then
    ok "安装完成: Node.js $(node --version)"
  else
    warn "未自动安装 Node.js（国内站点/直链/图集不受影响，YouTube 建议安装 Node.js 或 Deno）。"
  fi
fi

# 4. Install / upgrade uni-dl
if [[ "$LOCAL_INSTALL" != 1 && "$REPO_URL" == "git+https://github.com/kkchara/uni-dl.git" ]]; then
  # Resolve a stable release before stopping the running service.
  release="$(curl -fsSL https://api.github.com/repos/kkchara/uni-dl/releases/latest)"
  tag="$(printf '%s' "$release" | sed -nE 's/.*"tag_name" *: *"([^"]+)".*/\1/p' | head -n1)"
  [[ "$tag" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || { echo "无法确认正式版本" >&2; exit 1; }
  name="uni_dl-${tag#v}-py3-none-any.whl"
  if [[ "$release" == *"$name"* ]]; then
    work="$(mktemp -d)"
    trap 'rm -f "$work/$name" "$work/checksums.sha256"; rmdir "$work"' EXIT
    base="https://github.com/kkchara/uni-dl/releases/download/$tag"
    curl -fsSL "$base/$name" -o "$work/$name"
    curl -fsSL "$base/checksums.sha256" -o "$work/checksums.sha256"
    expected="$(awk -v name="$name" '$2==name {print $1}' "$work/checksums.sha256")"
    if has_cmd sha256sum; then actual="$(sha256sum "$work/$name")"; else actual="$(shasum -a 256 "$work/$name")"; fi
    [[ "${actual%% *}" == "$expected" ]] || { echo "下载校验失败" >&2; exit 1; }
    REPO_URL="$work/$name"
  else
    REPO_URL="https://github.com/kkchara/uni-dl/archive/refs/tags/$tag.zip"
  fi
fi
step "4/5 安装 / 升级 uni-dl (udl 与后台守护进程 udl-daemon)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"
if has_cmd udl; then
  udl serve --stop >/dev/null 2>&1 || true
fi

if [[ "$LOCAL_INSTALL" -eq 1 && -f "$SCRIPT_DIR/pyproject.toml" ]]; then
  uv tool install --force --editable "$SCRIPT_DIR"
else
  uv tool install --force --upgrade "$REPO_URL"
fi

uv tool update-shell >/dev/null 2>&1 || true
add_local_bin_to_path

if ! has_cmd udl; then
  echo "未在 PATH 中找到 udl，请重新打开终端后重试。" >&2
  exit 1
fi
ok "安装成功: $(command -v udl)"

if [[ "$LOCAL_INSTALL" != 1 && "$REPO_URL" == *.whl && -f "$REPO_URL" ]]; then
  udl ext --sync --path --wheel "$REPO_URL" >/dev/null
fi
# 5. Start daemon & register login autostart
step "5/5 启动后台守护进程并配置开机自启动"
if [[ "$NO_AUTOSTART" -eq 1 ]]; then
  udl serve --bg
else
  udl autostart enable
fi

EXT_DIR="$(udl ext --path 2>/dev/null || true)"
printf '\n\033[32m================ 安装完成 ================\033[0m\n'
echo "浏览器插件目录: ${EXT_DIR:-<未找到>}"
echo "下一步（免填 Token，装好插件即自动加速）："
echo "  1. 打开 chrome://extensions 或 edge://extensions"
echo "  2. 开启「开发者模式」 -> 「加载已解压的扩展程序」 -> 选择上方目录"
echo "  3. 在任意网页点击 uni-dl 图标或按 Alt+Shift+D (Mac: Option+Shift+D) 呼出拖放条"
echo "常用命令: udl doctor | udl serve --status | udl autostart disable"
echo "在浏览器中继续安装并检查连接: udl ext --guide"

if [[ "$OPEN_EXT" -eq 1 && -n "$EXT_DIR" && -d "$EXT_DIR" ]]; then
  if [[ "$(uname -s)" == "Darwin" ]]; then
    open "$EXT_DIR"
  elif has_cmd xdg-open; then
    xdg-open "$EXT_DIR" >/dev/null 2>&1 &
  fi
fi
