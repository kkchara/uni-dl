"""Configuration management for uni-dl (~/.uni-dl/config.json)."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import asdict, dataclass, field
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


def load_config(path: Path = CONFIG_FILE) -> Config:
    """Load config from disk, auto-creating with a fresh token on first run."""
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                known = {f.name for f in Config.__dataclass_fields__.values()}
                filtered = {k: v for k, v in raw.items() if k in known}
                cfg = Config(**filtered)
                if not cfg.token:
                    cfg.token = secrets.token_urlsafe(24)
                    save_config(cfg, path)
                return cfg
        except (OSError, ValueError, TypeError):
            pass
    cfg = Config()
    save_config(cfg, path)
    return cfg


def save_config(cfg: Config, path: Path = CONFIG_FILE) -> None:
    """Atomically write config JSON to disk."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(asdict(cfg), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def set_config_value(key: str, raw_value: str, path: Path = CONFIG_FILE) -> Config:
    """Update a single typed config field and save."""
    cfg = load_config(path)
    fields = Config.__dataclass_fields__
    if key not in fields:
        valid = ", ".join(sorted(fields))
        raise KeyError(f"Unknown config key '{key}'. Valid keys: {valid}")
    current = getattr(cfg, key)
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
    setattr(cfg, key, value)
    save_config(cfg, path)
    return cfg
