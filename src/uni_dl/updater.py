"""One-click updater for uni-dl itself and its upstream open-source dependencies."""

from __future__ import annotations

import importlib.metadata
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import __version__, releases
from .engines.base import NO_WINDOW_FLAGS, console_python_executable
from .extension_files import (
    download_extension_zip_to_dir,
    extract_extension_zip_safely as extract_extension_zip_safely,
    is_firefox_extension_dir,
    is_unidl_extension_dir as is_unidl_extension_dir,
    read_extension_version,
    sync_extension_files,
)
from .versions import is_newer_version

REPO_SLUG = "kkchara/uni-dl"
REPO_GIT_URL = f"git+https://github.com/{REPO_SLUG}.git"
GITHUB_RELEASE_API = f"https://api.github.com/repos/{REPO_SLUG}/releases/latest"
_RELEASE_TAG = re.compile(r"[vV]?\d+\.\d+\.\d+(?:\.\d+)?", re.ASCII)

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
    reason: str = ""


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
    with releases.open_update(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return str((data.get("info") or {}).get("version") or "")


def fetch_latest_github_release_info(timeout: float = 6.0) -> dict[str, str]:
    """Return version, release page URL, and extension zip asset URL from GitHub Releases API."""
    req = urllib.request.Request(
        GITHUB_RELEASE_API,
        headers={
            "User-Agent": f"uni-dl/{__version__}",
            "Accept": "application/vnd.github+json",
        },
    )
    with releases.open_update(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        raw_tag = str(data.get("tag_name") or "")
        if data.get("draft") or data.get("prerelease") or not _RELEASE_TAG.fullmatch(raw_tag):
            raise ValueError("Not a stable release")
        releases.register(raw_tag, data.get("assets") or [])
        tag = raw_tag.lstrip("vV")
        url = str(data.get("html_url") or f"https://github.com/{REPO_SLUG}/releases/tag/{raw_tag}")
        ext_zip_url = ""
        firefox_zip_url = ""
        for asset in data.get("assets") or []:
            if not isinstance(asset, dict):
                continue
            name = str(asset.get("name") or "").lower()
            dl_url = str(asset.get("browser_download_url") or "")
            if not dl_url or not name.endswith(".zip"):
                continue
            if "firefox" in name and name.startswith("uni-dl-extension"):
                firefox_zip_url = dl_url
            elif name.startswith("uni-dl-extension") and not ext_zip_url:
                ext_zip_url = dl_url
        return {
            "version": tag,
            "tag": raw_tag,
            "url": url,
            "extension_zip_url": ext_zip_url,
            "firefox_extension_zip_url": firefox_zip_url,
        }


def fetch_latest_github_release(timeout: float = 6.0) -> tuple[str, str]:
    """Return (latest_tag, html_url) from GitHub Releases API."""
    info = fetch_latest_github_release_info(timeout=timeout)
    return info["version"], info["url"]


def find_bundled_extension_dir() -> Path | None:
    """Return repo extension/ (editable) or wheel-bundled _extension/ if present."""
    here = Path(__file__).resolve()
    if len(here.parents) >= 3:
        repo_ext = here.parents[2] / "extension"
        if (repo_ext / "manifest.json").is_file():
            return repo_ext
    bundled = here.parent / "_extension"
    if (bundled / "manifest.json").is_file():
        return bundled
    return None


def extension_dir_hint(custom: str = "") -> Path:
    if custom.strip() and (Path(custom).expanduser() / "manifest.json").is_file():
        return Path(custom).expanduser().resolve()
    return find_bundled_extension_dir() or Path.cwd() / "extension"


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
        stdin=subprocess.DEVNULL,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", "PIP_NO_INPUT": "1"},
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


def check_updates(extension_dir: str = "") -> list[dict[str, Any]]:
    """Read-only check comparing installed versions vs latest PyPI / GitHub releases."""
    rows: list[dict[str, Any]] = []
    latest_self = ""
    release_url = ""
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

    ext_path = Path(extension_dir).expanduser() if extension_dir else find_bundled_extension_dir()
    ext_cur = read_extension_version(ext_path)
    rows.append(
        {
            "name": "浏览器插件",
            "current": ext_cur or "-",
            "latest": latest_self,
            "outdated": is_newer_version(ext_cur, latest_self) if latest_self else False,
            "url": release_url,
            "error": "" if latest_self else "未获取到远端版本",
        }
    )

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


def _find_uv() -> str | None:
    """Login services may start without the user's interactive shell PATH."""
    if found := shutil.which("uv"):
        return found
    exe = "uv.exe" if sys.platform == "win32" else "uv"
    for folder in (Path.home() / ".local" / "bin", Path.home() / "bin", Path.home() / ".cargo" / "bin"):
        if (folder / exe).is_file():
            return str(folder / exe)
    return None


def build_python_deps_upgrade_cmd(python_exe: str = sys.executable) -> list[str]:
    """Choose `uv pip install` when uv is available, otherwise `python -m pip install`."""
    specs = [spec for _, spec in CORE_PY_PACKAGES]
    uv = _find_uv()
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


def upgrade_self(*, release_tag: str = "", python_exe: str = "") -> tuple[UpdateStepResult, bool, str]:
    """Upgrade uni-dl itself (git pull for editable checkout, else uv tool / pip)."""
    before = __version__
    python_exe = python_exe or console_python_executable()
    if release_tag and not _RELEASE_TAG.fullmatch(release_tag):
        raise ValueError("Invalid release tag")
    if not release_tag:
        try:
            info = fetch_latest_github_release_info()
            release_tag = info["tag"]
            if not is_newer_version(before, info["version"]):
                return UpdateStepResult("uni-dl", True, before, before, "无需更新，已保留当前版本"), False, ""
        except Exception as exc:
            return UpdateStepResult("uni-dl", False, before=before, message=f"读取正式版本失败：{exc}"), False, ""
    repo_root = find_editable_repo_root()
    if sys.platform == "win32" and repo_root is None and (Path(python_exe).parent.parent / "uv-receipt.toml").is_file():
        # Defence in depth. No legacy entry point may run uv tool install
        # against a Windows tool that could still own its Python redirector.
        return UpdateStepResult("uni-dl", False, before=before, reason="external_update_required",
                                message="Windows uv 工具必须通过独立更新程序升级"), False, ""
    if repo_root is not None:
        if not shutil.which("git"):
            return UpdateStepResult(name="uni-dl", ok=False, before=before, message="未检测到 git，无法拉取更新"), False, ""
        status_proc = _run_capture(["git", "status", "--porcelain"], cwd=repo_root, timeout=15)
        dirty = status_proc.returncode != 0 or bool((status_proc.stdout or "").strip())
        if dirty:
            return (
                UpdateStepResult(
                    name="uni-dl",
                    ok=False,
                    before=before,
                    message=f"本地源码目录 {repo_root} 未确认干净，已跳过 git pull",
                    reason="dirty_checkout",
                ),
                False,
                str(repo_root / "extension"),
            )
        # A scheduled update must not advance a feature branch or pull unreleased commits.
        branch = _run_capture(["git", "branch", "--show-current"], cwd=repo_root, timeout=15)
        if branch.returncode or branch.stdout.strip() not in ("main", "master"):
            return UpdateStepResult("uni-dl", False, before=before, message="非主分支，已跳过自动更新",
                                    reason="dirty_checkout"), False, ""
        pull = _run_capture(
            ["git", "pull", "--ff-only", "--no-rebase", "origin", f"refs/tags/{release_tag}"],
            cwd=repo_root, timeout=120,
        )
        if pull.returncode != 0:
            err = (pull.stderr or pull.stdout or "").strip().splitlines()
            return (
                UpdateStepResult(name="uni-dl", ok=False, before=before, message=err[-1] if err else "git pull 失败"),
                False,
                str(repo_root / "extension"),
            )
        out = (pull.stdout or "").strip()
        already = "already up to date" in out.lower() or "已经是最新的" in out
        # Editable package metadata can retain its installation-time version after a pull.
        version = _run_capture([python_exe, "-c", "import uni_dl; print(uni_dl.__version__)"], cwd=repo_root, timeout=10)
        after = version.stdout.strip() if version.returncode == 0 else before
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

    # Older releases did not publish a wheel. Pin those to the exact tag.
    version = release_tag.lstrip("vV")
    wheel = None
    if releases.has_wheel(release_tag):
        try:
            wheel = releases.fetch_asset(release_tag, releases.wheel_name(version))
        except Exception as exc:
            return UpdateStepResult("uni-dl", False, before=before, message=f"安装包校验失败：{exc}"), False, ""
        source = str(wheel)
    elif shutil.which("git"):
        source = REPO_GIT_URL + "@" + release_tag
    else:
        source = f"https://github.com/{REPO_SLUG}/archive/refs/tags/{release_tag}.zip"
    uv = _find_uv()
    uv_tool = (Path(python_exe).parent.parent / "uv-receipt.toml").is_file()
    if uv_tool and not uv:
        return UpdateStepResult("uni-dl", False, before=before, message="未检测到 uv"), False, ""
    if uv and uv_tool:
        proc = _run_capture([uv, "tool", "install", "--force", "--upgrade", source], timeout=300)
        fallback_cmd = f"uv tool install --force --upgrade {source}"
    else:
        proc = _run_capture([python_exe, "-m", "pip", "install", "--upgrade", source], timeout=300)
        fallback_cmd = f"pip install --upgrade {source}"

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

    after = _read_version_via_subprocess(python_exe, "uni-dl") or before
    if after != version:
        return UpdateStepResult("uni-dl", False, before, after, "安装后版本与目标不一致"), False, ""
    if wheel:
        releases.record_install(wheel, after)
    bundled_ext = find_bundled_extension_dir()
    return (
        UpdateStepResult(
            name="uni-dl",
            ok=True,
            before=before,
            after=after,
            message="已升级" if after != before else "已重新同步远端最新版",
        ),
        bool(bundled_ext),
        str(bundled_ext) if bundled_ext else "",
    )


def upgrade_extension(
    target_dir: str = "",
    *,
    before_version: str = "",
    force_remote: bool = False,
    browser: str = "auto",
) -> tuple[UpdateStepResult, bool, str]:
    """Update/sync unpacked browser extension files from local install or latest GitHub Release zip."""
    bundled = find_bundled_extension_dir()
    explicit = Path(target_dir).expanduser().resolve() if target_dir.strip() else None
    dest = explicit or bundled
    if dest is None:
        return (
            UpdateStepResult(
                name="浏览器插件",
                ok=False,
                message="未找到本地扩展目录，请用 `udl update --ext-dir <解压目录>` 指定",
            ),
            False,
            "",
        )

    before = before_version or read_extension_version(dest)
    repo_root = find_editable_repo_root()
    is_editable_ext = repo_root is not None and dest == (repo_root / "extension").resolve()
    target_browser = (browser or "auto").strip().lower()
    if target_browser == "auto":
        target_browser = "firefox" if is_firefox_extension_dir(dest) else "chrome"

    try:
        # 1. Editable repo extension without custom target dir: updated via `git pull` (do not overwrite working tree with zip).
        if is_editable_ext:
            after = read_extension_version(dest)
            changed = bool(before and after and before != after)
            return (
                UpdateStepResult(
                    name="浏览器插件",
                    ok=True,
                    before=before or "-",
                    after=after or "-",
                    message="已随源码目录更新" if changed else f"随源码目录保持同步 ({dest})",
                ),
                changed,
                str(dest),
            )

        # 2. Custom unpacked Chrome dir: prefer syncing from freshly installed bundled dir when not forcing remote download.
        if target_browser == "chrome" and bundled is not None and bundled.resolve() != dest.resolve() and not force_remote:
            installed = read_extension_version(dest)
            if is_newer_version(read_extension_version(bundled), installed):
                return (
                    UpdateStepResult(name="浏览器插件", ok=True, before=installed, after=installed,
                                     message="保留已安装的较新版本"),
                    False, str(dest),
                )
            sync_extension_files(bundled, dest)
            after = read_extension_version(dest)
            changed = bool(after and after != before)
            return (
                UpdateStepResult(
                    name="浏览器插件",
                    ok=True,
                    before=before or "-",
                    after=after or "-",
                    message=f"已同步至 {dest}" if changed else f"已同步校对 ({dest})",
                ),
                changed,
                str(dest),
            )

        # 3. Standalone --ext check, Firefox target, or no newer local source: fetch latest Release zip if newer (or target missing).
        if force_remote or target_browser == "firefox" or not (dest / "manifest.json").is_file():
            info = fetch_latest_github_release_info()
            latest = info["version"]
            zip_url = info["firefox_extension_zip_url"] if target_browser == "firefox" else info["extension_zip_url"]
            if (dest / "manifest.json").is_file() and latest and not is_newer_version(before, latest):
                return (
                    UpdateStepResult(
                        name=f"浏览器插件 ({target_browser})",
                        ok=True,
                        before=before or "-",
                        after=before or "-",
                        message=f"已是最新 ({dest})",
                    ),
                    False,
                    str(dest),
                )
            if zip_url:
                tag = info.get("tag", "v" + latest)
                if releases.has_wheel(tag):
                    name = "uni-dl-extension-" + ("firefox-" if target_browser == "firefox" else "") + "v" + latest + ".zip"
                    artifact = releases.fetch_asset(tag, name)
                    after, count = extract_extension_zip_safely(artifact, dest)
                else:
                    after, count = download_extension_zip_to_dir(zip_url, dest)
                return (
                    UpdateStepResult(
                        name=f"浏览器插件 ({target_browser})",
                        ok=True,
                        before=before or "-",
                        after=after or "-",
                        message=f"已从 GitHub Release 更新 {count} 个文件 ({dest})",
                    ),
                    True,
                    str(dest),
                )
            if target_browser == "chrome" and bundled is not None and bundled.resolve() != dest.resolve():
                sync_extension_files(bundled, dest)
                after = read_extension_version(dest)
                changed = bool(after and after != before)
                return (
                    UpdateStepResult(
                        name="浏览器插件",
                        ok=True,
                        before=before or "-",
                        after=after or "-",
                        message=f"已从本地安装包同步 ({dest})",
                    ),
                    changed,
                    str(dest),
                )
            asset_hint = "uni-dl-extension-firefox*.zip" if target_browser == "firefox" else "uni-dl-extension*.zip"
            return (
                UpdateStepResult(
                    name=f"浏览器插件 ({target_browser})",
                    ok=False,
                    before=before or "-",
                    message=f"未在最新 Release 中找到 {asset_hint} 资产",
                ),
                False,
                str(dest),
            )

        # 4. Bundled dir updated via `upgrade_self()` right before this call.
        after = read_extension_version(dest)
        changed = bool(before and after and before != after)
        return (
            UpdateStepResult(
                name="浏览器插件",
                ok=True,
                before=before or "-",
                after=after or "-",
                message="已随本体升级" if changed else f"已是最新 ({dest})",
            ),
            changed,
            str(dest),
        )
    except Exception as exc:
        return (
            UpdateStepResult(name="浏览器插件", ok=False, before=before or "-", message=str(exc)),
            False,
            str(dest),
        )


def check_startup_updates(
    extension_dir: str = "", timeout: float = 4.0, *, include_deps: bool = True,
) -> dict[str, Any]:
    """Read-only probe. Periodic checks request only the GitHub release."""
    result: dict[str, Any] = {
        "self_outdated": False,
        "deps_outdated": [],
        "ext_outdated": False,
        "latest_self": "",
        "release_tag": "",
        "error": "",
    }
    try:
        latest_self, url = fetch_latest_github_release(timeout=timeout)
        tag = url.rstrip("/").rsplit("/", 1)[-1]
        if tag.lstrip("vV") != latest_self:
            tag = "v" + latest_self
        if not _RELEASE_TAG.fullmatch(tag):
            raise ValueError("Invalid release tag")
        result["release_tag"] = tag
        result["latest_self"] = latest_self
        result["self_outdated"] = is_newer_version(__version__, latest_self)
        ext_path = Path(extension_dir).expanduser() if extension_dir else find_bundled_extension_dir()
        ext_cur = read_extension_version(ext_path)
        result["ext_outdated"] = bool(extension_dir.strip() and is_newer_version(ext_cur, latest_self))
    except Exception:
        result["error"] = "check_failed"

    if not include_deps:
        return result
    for dist_name in ("yt-dlp", "gallery-dl"):
        try:
            cur = get_installed_version(dist_name)
            latest = fetch_latest_pypi_version(dist_name, timeout=timeout)
            if is_newer_version(cur, latest):
                result["deps_outdated"].append(dist_name)
        except Exception:
            continue
    return result


def perform_startup_update(
    extension_dir: str = "",
    *,
    defer_self_upgrade: bool = False,
    timeout: float = 4.0,
) -> dict[str, Any]:
    """Check and apply available updates on daemon startup without breaking offline launches."""
    chk = check_startup_updates(extension_dir=extension_dir, timeout=timeout)
    return apply_checked_update(chk, extension_dir, defer_self_upgrade=defer_self_upgrade)


def apply_checked_update(
    chk: dict[str, Any], extension_dir: str, *, defer_self_upgrade: bool = False, python_exe: str = "",
) -> dict[str, Any]:
    """Apply a previously checked plan only after the queue is idle."""
    self_outdated = bool(chk["self_outdated"])
    deps_outdated: list[str] = list(chk["deps_outdated"])
    ext_outdated = bool(chk["ext_outdated"])
    error = chk.get("error", "")
    notes: list[str] = []
    updated = False
    restart_needed = False
    deferred_self = False

    if deps_outdated:
        try:
            dep_results = upgrade_python_deps(console_python_executable())
            if any(r.ok and r.before != r.after for r in dep_results):
                updated = True
                restart_needed = True
                notes.append("deps:" + ",".join(f"{r.name}={r.after}" for r in dep_results if r.ok and r.before != r.after))
            if any(not r.ok for r in dep_results):
                error = "dependency_failed"
        except (OSError, subprocess.SubprocessError) as exc:
            notes.append(f"deps:{exc}")
            error = "dependency_failed"

    if self_outdated:
        if defer_self_upgrade:
            deferred_self = True
            restart_needed = True
            notes.append(f"self:deferred->{chk['latest_self']}")
        else:
            self_res, _, _ = upgrade_self(release_tag=chk["release_tag"], python_exe=python_exe)
            if self_res.ok and is_newer_version(self_res.before, self_res.after):
                updated = True
                restart_needed = True
                notes.append(f"self:{self_res.before}->{self_res.after}")
            else:
                error = self_res.reason or "upgrade_failed"
                notes.append(f"self_skip:{self_res.message}")

    if extension_dir.strip() and ext_outdated and not deferred_self and error not in ("dirty_checkout", "upgrade_failed"):
        target = Path(extension_dir).expanduser().resolve()
        if (target / ".git").exists() or (target.parent / ".git").exists():
            # The repository update above owns an editable extension. Never mirror
            # an archive over another checkout the user has bound as --ext-dir.
            if is_newer_version(read_extension_version(target), chk["latest_self"]):
                error = "dirty_checkout"
                notes.append("extension checkout skipped")
        else:
            ext_res, ext_changed, _ = upgrade_extension(target_dir=extension_dir, force_remote=not self_outdated)
            if ext_res.ok and ext_changed:
                updated = True
                notes.append(f"ext:{ext_res.before}->{ext_res.after}")
            elif not ext_res.ok:
                error = "extension_failed"
                notes.append(f"ext_skip:{ext_res.message}")

    return {
        "checked": bool(chk["latest_self"]),
        "error": error,
        "updated": updated,
        "restart_needed": restart_needed,
        "deferred_self_upgrade": deferred_self,
        "summary": "; ".join(notes) if notes else error or "already up to date",
    }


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
