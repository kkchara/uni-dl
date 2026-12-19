"""Configuration management for uni-dl (~/.uni-dl/config.json)."""

from __future__ import annotations

import json
import os
import secrets
import tempfile
import threading
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any

CONFIG_DIR = Path.home() / ".uni-dl"
CONFIG_FILE = CONFIG_DIR / "config.json"
HISTORY_FILE = CONFIG_DIR / "history.json"
TEMP_COOKIE_DIR = CONFIG_DIR / "tmp_cookies"
PID_FILE = CONFIG_DIR / "serve.pid"
LOG_FILE = CONFIG_DIR / "serve.log"


def default_download_dir() -> str:
    """Return ~/Downloads/uni-dl as the default download folder."""
    downloads = Path.home() / "Downloads"
    if downloads.exists():
        return str(downloads / "uni-dl")
    return str(Path.home() / "uni-dl-downloads")


@dataclass
class Config:
    download_dir: str = field(default_factory=default_download_dir)
    video_dir: str = ""
    audio_dir: str = ""
    image_dir: str = ""
    extension_dir: str = ""
    auto_update_on_start: bool = True
    host: str = "127.0.0.1"
    port: int = 17890
    token: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    allow_extension_origin: bool = True
    proxy: str = ""
    cookies_browser: str = ""  # e.g. "edge", "chrome", "firefox"
    cookies_file: str = ""
    quality: str = "best"  # best | 2160 | 1080 | 720 | 480
    jobs: int = 3
    prefer_mp4: bool = True
    embed_metadata: bool = True
    embed_thumbnail: bool = False
    gif_fps: int = 15
    gif_width: int = 720
    extra_ytdlp_args: list[str] = field(default_factory=list)
    extra_gallery_args: list[str] = field(default_factory=list)

    def ensure_dirs(self) -> None:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        TEMP_COOKIE_DIR.mkdir(parents=True, exist_ok=True)
        Path(self.download_dir).mkdir(parents=True, exist_ok=True)

    def resolve_output_dir(self, category: str = "", override: str = "") -> str:
        """Resolve effective output folder by media category (video | audio | image)."""
        if override and override.strip():
            return override.strip()
        cat = (category or "").strip().lower()
        if cat == "video" and self.video_dir.strip():
            return self.video_dir.strip()
        if cat == "audio" and self.audio_dir.strip():
            return self.audio_dir.strip()
        if cat == "image" and self.image_dir.strip():
            return self.image_dir.strip()
        return self.download_dir

    def effective_proxy(self, override: str = "") -> str:
        if override:
            return override.strip()
        if self.proxy.strip():
            return self.proxy.strip()
        for env_key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
            val = os.environ.get(env_key, "").strip()
            if val:
                return val
        return ""


_config_mutex = threading.Lock()


@contextmanager
def _config_lock(path: Path):
    """Coordinate CLI and HTTP writers across processes, even when replacing the JSON file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with _config_mutex, path.with_suffix(".lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)


def write_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _read_config(path: Path, defaults: Config | None = None) -> Config:
    if not path.exists():
        return defaults or Config()
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Expected a JSON object in {path}")
    raw.setdefault("token", "")
    return Config(**{k: v for k, v in raw.items() if k in Config.__dataclass_fields__})


def load_config(path: Path = CONFIG_FILE) -> Config:
    """Create only missing config files. Never overwrite unreadable settings."""
    with _config_lock(path):
        cfg = _read_config(path)
        if not path.exists() or not cfg.token:
            cfg.token = cfg.token or secrets.token_urlsafe(24)
            write_json_atomic(path, asdict(cfg))
        return cfg


def save_config(cfg: Config, path: Path = CONFIG_FILE) -> None:
    with _config_lock(path):
        write_json_atomic(path, asdict(cfg))


def update_config(changes: dict[str, Any], path: Path = CONFIG_FILE, *, defaults: Config | None = None) -> Config:
    """Merge just the fields being edited into the most recent disk snapshot."""
    with _config_lock(path):
        cfg = replace(_read_config(path, defaults), **changes)
        if not cfg.token:
            cfg.token = secrets.token_urlsafe(24)
        write_json_atomic(path, asdict(cfg))
        return cfg


def set_config_value(key: str, raw_value: str, path: Path = CONFIG_FILE) -> Config:
    """Update a single typed config field and save."""
    fields = Config.__dataclass_fields__
    if key not in fields:
        valid = ", ".join(sorted(fields))
        raise KeyError(f"Unknown config key '{key}'. Valid keys: {valid}")
    current = getattr(Config(), key)
    value: Any = raw_value
    if isinstance(current, bool):
        low = raw_value.strip().lower()
        if low in ("1", "true", "yes", "on"):
            value = True
        elif low in ("0", "false", "no", "off"):
            value = False
        else:
            raise ValueError(f"Expected boolean for '{key}', got '{raw_value}'")
    elif isinstance(current, int):
        value = int(raw_value)
    elif isinstance(current, list):
        value = [x for x in raw_value.split() if x] if raw_value.strip() else []
    else:
        value = raw_value.strip()
    return update_config({key: value}, path)
