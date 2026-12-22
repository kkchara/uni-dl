"""Release artifacts shared by Setup, the CLI and the deferred Windows updater."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import ssl
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from .config import write_json_atomic

_VERSION = re.compile(r"\d+\.\d+\.\d+(?:\.\d+)?", re.ASCII)
_RELEASE = "https://github.com/kkchara/uni-dl/releases/download"
_checked: dict[str, set[str]] = {}


def open_update(request: str | urllib.request.Request, *, timeout: float):
    """Use system trust first. A Windows issuer lookup can fail for a valid public chain."""
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.URLError as exc:
        error = exc.reason
        # Retry only missing issuers. Honour explicitly configured trust stores
        # and never retry expiry, hostname mismatch or other verification errors.
        if (sys.platform != "win32" or os.getenv("SSL_CERT_FILE") or os.getenv("SSL_CERT_DIR")
                or not isinstance(error, ssl.SSLCertVerificationError)
                or getattr(error, "verify_code", None) not in (2, 20, 21)):
            raise
    import certifi

    context = ssl.create_default_context(cafile=certifi.where())
    return urllib.request.urlopen(request, timeout=timeout, context=context)


def app_dir() -> Path:
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "uni-dl"
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/uni-dl"
    return Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share") / "uni-dl"


def register(tag: str, assets: list) -> None:
    _checked[tag] = {str(a.get("name")) for a in assets if isinstance(a, dict)}


def wheel_name(version: str) -> str:
    if not _VERSION.fullmatch(version):
        raise ValueError("Invalid version")
    return f"uni_dl-{version}-py3-none-any.whl"


def has_wheel(tag: str) -> bool:
    return wheel_name(tag.lstrip("vV")) in _checked.get(tag, set()) or os.getenv("UNIDL_CHECKED_WHEEL") == tag


def fetch_asset(tag: str, name: str) -> Path:
    """Download a named artifact from the checked release, validate before publishing."""
    if not _VERSION.fullmatch(tag.lstrip("vV")) or not re.fullmatch(r"[\w.-]+\.(whl|zip)", name):
        raise ValueError("Invalid release artifact")
    url = f"{_RELEASE}/{tag}/"
    with open_update(url + "checksums.sha256", timeout=20) as response:
        rows = response.read(16384).decode("ascii").splitlines()
    hashes = [line[:64] for line in rows if re.fullmatch(r"[a-f0-9]{64}  " + re.escape(name), line)]
    if len(hashes) != 1:
        raise ValueError(f"缺少有效的 {name} 校验值")
    root = app_dir() / "updates"
    root.mkdir(parents=True, exist_ok=True)
    target = root / name
    with tempfile.TemporaryDirectory(dir=root) as temp:
        stage = Path(temp) / name
        with open_update(url + name, timeout=60) as response, stage.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        if hashlib.sha256(stage.read_bytes()).hexdigest() != hashes[0]:
            raise ValueError(f"{name} 校验失败")
        with zipfile.ZipFile(stage) as archive:
            path = "uni_dl/_extension/manifest.json" if name.endswith(".whl") else "manifest.json"
            if archive.testzip() or json.loads(archive.read(path))["version"] != tag.lstrip("vV"):
                raise ValueError("发布包版本不一致")
        stage.replace(target)
    return target


def _state() -> dict:
    try:
        return json.loads((app_dir() / "updates/installed.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def record_install(wheel: Path, version: str) -> None:
    """Only rotate the rollback pointer after a successful installation."""
    if wheel.name != wheel_name(version):
        raise ValueError("安装包与运行版本不一致")
    root = app_dir() / "updates"
    root.mkdir(parents=True, exist_ok=True)
    dest = root / wheel.name
    if wheel.resolve() != dest.resolve():
        with tempfile.TemporaryDirectory(dir=root) as temp:
            stage = Path(temp) / wheel.name
            shutil.copyfile(wheel, stage)
            stage.replace(dest)
    state = _state()
    if state.get("current", {}).get("version") != version:
        state["previous"] = state.get("current", {})
    state["current"] = {"version": version, "sha256": hashlib.sha256(dest.read_bytes()).hexdigest()}
    write_json_atomic(root / "installed.json", state)


def saved_wheel(which: str = "previous") -> Path:
    item = _state().get(which, {})
    version = item.get("version")
    if not version:
        raise ValueError("暂无可回退的已安装版本")
    wheel = app_dir() / "updates" / wheel_name(version)
    if not wheel.is_file() or hashlib.sha256(wheel.read_bytes()).hexdigest() != item.get("sha256"):
        raise ValueError("缓存安装包已丢失或校验失败")
    return wheel
