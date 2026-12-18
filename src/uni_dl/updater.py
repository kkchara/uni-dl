"""One-click updater for uni-dl itself and its upstream open-source dependencies."""

from __future__ import annotations

import importlib.metadata
import json
import shutil
import subprocess
import sys
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import __version__
from .engines.base import NO_WINDOW_FLAGS

REPO_SLUG = "kkchara/uni-dl"
REPO_GIT_URL = f"git+https://github.com/{REPO_SLUG}.git"
GITHUB_RELEASE_API = f"https://api.github.com/repos/{REPO_SLUG}/releases/latest"

# Packages upgraded when running `udl update` / `udl update --deps`
CORE_PY_PACKAGES: tuple[tuple[str, str], ...] = (
    ("yt-dlp", "yt-dlp[default,curl-cffi]"),
    ("gallery-dl", "gallery-dl"),
    ("curl-cffi", "curl-cffi"),
    ("rich", "rich"),
)


@dataclass
class UpdateStepResult:
    name: str
    ok: bool
    before: str = ""
    after: str = ""
    message: str = ""


@dataclass
class UpdateReport:
    results: list[UpdateStepResult] = field(default_factory=list)
    extension_updated: bool = False
    extension_dir: str = ""
    daemon_restarted: bool = False
    notes: list[str] = field(default_factory=list)


def get_installed_version(dist_name: str) -> str:
    """Return installed version string for a Python distribution, or empty string."""
    for candidate in (dist_name, dist_name.replace("-", "_"), dist_name.replace("_", "-")):
        try:
            return importlib.metadata.version(candidate)
        except importlib.metadata.PackageNotFoundError:
            continue
    return ""


def snapshot_dep_versions() -> dict[str, str]:
    return {name: get_installed_version(name) for name, _ in CORE_PY_PACKAGES}


def fetch_latest_pypi_version(pkg_name: str, timeout: float = 6.0) -> str:
    """Query PyPI JSON API for the latest released version of a package."""
    url = f"https://pypi.org/pypi/{pkg_name}/json"
    req = urllib.request.Request(url, headers={"User-Agent": f"uni-dl/{__version__}"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return str((data.get("info") or {}).get("version") or "")


def fetch_latest_github_release(timeout: float = 6.0) -> tuple[str, str]:
    """Return (latest_tag, html_url) from GitHub Releases API."""
    req = urllib.request.Request(
        GITHUB_RELEASE_API,
        headers={
            "User-Agent": f"uni-dl/{__version__}",
            "Accept": "application/vnd.github+json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        tag = str(data.get("tag_name") or "").lstrip("vV")
        url = str(data.get("html_url") or f"https://github.com/{REPO_SLUG}/releases")
        return tag, url


def _version_tuple(ver: str) -> tuple[int, ...]:
    parts: list[int] = []
    for token in ver.strip().lstrip("vV").replace("-", ".").split("."):
        digits = "".join(ch for ch in token if ch.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


def is_newer_version(current: str, latest: str) -> bool:
    if not latest:
        return False
    if not current:
        return True
    cur_t = _version_tuple(current)
    lat_t = _version_tuple(latest)
    if cur_t and lat_t:
        return lat_t > cur_t
    return latest.strip() != current.strip()


def find_editable_repo_root() -> Path | None:
    """Return repo root Path if uni-dl is running from a local git checkout."""
    here = Path(__file__).resolve()
    if len(here.parents) >= 3:
        candidate = here.parents[2]
        if (candidate / ".git").exists() and (candidate / "pyproject.toml").is_file():
            return candidate
    return None


def _run_capture(cmd: list[str], cwd: Path | None = None, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW_FLAGS,
        timeout=timeout,
        check=False,
    )


def _read_version_via_subprocess(python_exe: str, dist_name: str) -> str:
    code = (
        "import importlib.metadata as m, sys\n"
        f"for n in ({dist_name!r}, {dist_name.replace('-', '_')!r}, {dist_name.replace('_', '-')!r}):\n"
        "  try:\n"
        "    print(m.version(n)); sys.exit(0)\n"
        "  except m.PackageNotFoundError:\n"
        "    pass\n"
    )
    proc = _run_capture([python_exe, "-c", code], timeout=10)
    return (proc.stdout or "").strip() if proc.returncode == 0 else ""


def check_updates() -> list[dict[str, Any]]:
    """Read-only check comparing installed versions vs latest PyPI / GitHub releases."""
    rows: list[dict[str, Any]] = []
    try:
        latest_self, release_url = fetch_latest_github_release()
        rows.append(
            {
                "name": "uni-dl",
                "current": __version__,
                "latest": latest_self,
                "outdated": is_newer_version(__version__, latest_self),
                "url": release_url,
                "error": "",
            }
        )
    except Exception as exc:
        rows.append({"name": "uni-dl", "current": __version__, "latest": "", "outdated": False, "url": "", "error": str(exc)})

    for dist_name, _ in CORE_PY_PACKAGES:
        cur = get_installed_version(dist_name)
        try:
            latest = fetch_latest_pypi_version(dist_name)
            rows.append(
                {
                    "name": dist_name,
                    "current": cur or "-",
                    "latest": latest,
                    "outdated": is_newer_version(cur, latest),
                    "url": f"https://pypi.org/project/{dist_name}/",
                    "error": "",
                }
            )
        except Exception as exc:
            rows.append({"name": dist_name, "current": cur or "-", "latest": "", "outdated": False, "url": "", "error": str(exc)})
    return rows


def build_python_deps_upgrade_cmd(python_exe: str = sys.executable) -> list[str]:
    """Choose `uv pip install` when uv is available, otherwise `python -m pip install`."""
    specs = [spec for _, spec in CORE_PY_PACKAGES]
    uv = shutil.which("uv")
    if uv:
        return [uv, "pip", "install", "--python", python_exe, "--upgrade", *specs]
    return [python_exe, "-m", "pip", "install", "--upgrade", *specs]


def upgrade_python_deps(python_exe: str = sys.executable) -> list[UpdateStepResult]:
    before = {name: get_installed_version(name) for name, _ in CORE_PY_PACKAGES}
    cmd = build_python_deps_upgrade_cmd(python_exe)
    proc = _run_capture(cmd, timeout=300)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip().splitlines()
        msg = err[-1] if err else f"exit {proc.returncode}"
        return [
            UpdateStepResult(
                name="依赖引擎 (yt-dlp / gallery-dl / curl-cffi / rich)",
                ok=False,
                message=msg,
            )
        ]

    results: list[UpdateStepResult] = []
    for name, _ in CORE_PY_PACKAGES:
        after = _read_version_via_subprocess(python_exe, name) or get_installed_version(name)
        changed = before[name] != after and bool(after)
        results.append(
            UpdateStepResult(
                name=name,
                ok=True,
                before=before[name] or "-",
                after=after or "-",
                message="已升级" if changed else "已是最新",
            )
        )
    return results


def upgrade_self() -> tuple[UpdateStepResult, bool, str]:
    """Upgrade uni-dl itself (git pull for editable checkout, else uv tool / pip)."""
    before = __version__
    repo_root = find_editable_repo_root()
    if repo_root is not None:
        if not shutil.which("git"):
            return UpdateStepResult(name="uni-dl", ok=False, before=before, message="未检测到 git，无法拉取更新"), False, ""
        status_proc = _run_capture(["git", "status", "--porcelain"], cwd=repo_root, timeout=15)
        dirty = bool((status_proc.stdout or "").strip())
        if dirty:
            return (
                UpdateStepResult(
                    name="uni-dl",
                    ok=False,
                    before=before,
                    message=f"本地源码目录 {repo_root} 有未提交改动，已跳过 git pull（请先提交或暂存）",
                ),
                False,
                str(repo_root / "extension"),
            )
        pull = _run_capture(["git", "pull", "--ff-only"], cwd=repo_root, timeout=120)
        if pull.returncode != 0:
            err = (pull.stderr or pull.stdout or "").strip().splitlines()
            return (
                UpdateStepResult(name="uni-dl", ok=False, before=before, message=err[-1] if err else "git pull 失败"),
                False,
                str(repo_root / "extension"),
            )
        out = (pull.stdout or "").strip()
        already = "already up to date" in out.lower() or "已经是最新的" in out
        after = _read_version_via_subprocess(sys.executable, "uni-dl") or before
        return (
            UpdateStepResult(
                name="uni-dl",
                ok=True,
                before=before,
                after=after,
                message="已是最新" if already else f"已从 Git 拉取最新代码 ({repo_root})",
            ),
            not already,
            str(repo_root / "extension"),
        )

    # Non-editable install: prefer uv tool upgrade, else pip install --upgrade from GitHub
    uv = shutil.which("uv")
    if uv:
        proc = _run_capture([uv, "tool", "install", "--force", "--upgrade", REPO_GIT_URL], timeout=300)
        fallback_cmd = f"uv tool install --force --upgrade {REPO_GIT_URL}"
    else:
        proc = _run_capture([sys.executable, "-m", "pip", "install", "--upgrade", REPO_GIT_URL], timeout=300)
        fallback_cmd = f"pip install --upgrade {REPO_GIT_URL}"

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip().splitlines()
        detail = err[-1] if err else f"exit {proc.returncode}"
        return (
            UpdateStepResult(
                name="uni-dl",
                ok=False,
                before=before,
                message=f"自动升级失败（{detail}）。可手动执行：{fallback_cmd}",
            ),
            False,
            "",
        )

    after = _read_version_via_subprocess(sys.executable, "uni-dl") or before
    return (
        UpdateStepResult(
            name="uni-dl",
            ok=True,
            before=before,
            after=after,
            message="已升级" if after != before else "已重新同步远端最新版",
        ),
        True,
        "",
    )


def upgrade_system_tools() -> list[UpdateStepResult]:
    """Optionally upgrade external system binaries (FFmpeg / Node.js / Deno) via winget or brew."""
    results: list[UpdateStepResult] = []
    if sys.platform == "win32" and shutil.which("winget"):
        for pkg_id, label in (("Gyan.FFmpeg", "ffmpeg"), ("OpenJS.NodeJS.LTS", "node"), ("DenoLand.Deno", "deno")):
            if not shutil.which(label):
                continue
            proc = _run_capture(
                [
                    "winget",
                    "upgrade",
                    "--id",
                    pkg_id,
                    "-e",
                    "--accept-source-agreements",
                    "--accept-package-agreements",
                    "--silent",
                ],
                timeout=300,
            )
            out = (proc.stdout or proc.stderr or "").strip()
            already = "no available upgrade" in out.lower() or "no newer package" in out.lower()
            ok = proc.returncode == 0 or already
            results.append(
                UpdateStepResult(
                    name=f"{label} (system)",
                    ok=ok,
                    message="已是最新" if already else ("已尝试升级" if ok else (out.splitlines()[-1] if out else "升级失败")),
                )
            )
    elif sys.platform == "darwin" and shutil.which("brew"):
        for pkg in ("ffmpeg", "node", "deno"):
            if not shutil.which(pkg):
                continue
            proc = _run_capture(["brew", "upgrade", pkg], timeout=300)
            out = (proc.stdout or proc.stderr or "").strip()
            already = "already installed" in out.lower() or "not outdated" in out.lower()
            results.append(
                UpdateStepResult(
                    name=f"{pkg} (brew)",
                    ok=proc.returncode == 0 or already,
                    message="已是最新" if already else ("已升级" if proc.returncode == 0 else "升级失败"),
                )
            )
    else:
        results.append(
            UpdateStepResult(
                name="系统工具 (ffmpeg/node)",
                ok=True,
                message="当前平台请使用系统包管理器更新（如 sudo apt update && sudo apt install --only-upgrade ffmpeg）",
            )
        )
    return results
