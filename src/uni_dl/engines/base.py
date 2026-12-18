"""Shared data structures, HTTP session helpers, magic-byte sniffing, and FFmpeg utilities."""

from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

ProgressCallback = Callable[[float | None, str], None]
NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def console_python_executable() -> str:
    """Use python.exe (with CREATE_NO_WINDOW) instead of pythonw.exe so grandchild tools (ffmpeg/node) never flash windows."""
    exe = Path(sys.executable)
    if sys.platform == "win32" and exe.name.lower() == "pythonw.exe":
        cand = exe.with_name("python.exe")
        if cand.is_file():
            return str(cand)
    return str(exe)

DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1"
)
ANDROID_UA = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
)

_WINDOWS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_VIDEO_EXTS = {".mp4", ".webm", ".mkv", ".mov", ".flv", ".m4v", ".ts", ".avi"}
_AUDIO_EXTS = {".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac"}
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".avif", ".bmp"}


@dataclass
class DownloadRequest:
    url: str
    output_dir: str
    engine: str = "auto"  # auto | ytdlp | gallery | cn | direct | sniff
    quality: str = "best"  # best | 2160 | 1080 | 720 | 480
    audio_only: bool = False
    as_gif: bool = False
    prefer_mp4: bool = True
    embed_metadata: bool = True
    embed_thumbnail: bool = False
    gif_fps: int = 15
    gif_width: int = 720
    proxy: str = ""
    cookies_file: str = ""
    cookies_browser: str = ""
    cookies: list[dict[str, Any]] = field(default_factory=list)
    referer: str = ""
    user_agent: str = ""
    title_hint: str = ""
    media_hint: str = ""  # image | video | audio | page | ""
    extra_ytdlp_args: list[str] = field(default_factory=list)
    extra_gallery_args: list[str] = field(default_factory=list)


@dataclass
class DownloadResult:
    ok: bool
    url: str
    engine: str
    files: list[str] = field(default_factory=list)
    title: str = ""
    message: str = ""
    error: str = ""
    attempted: list[str] = field(default_factory=list)


def sanitize_filename(name: str, max_len: int = 100, fallback: str = "media") -> str:
    """Produce a safe cross-platform / Windows filename stem."""
    cleaned = _BAD_CHARS.sub("_", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned:
        cleaned = fallback
    if cleaned.upper() in _WINDOWS_RESERVED:
        cleaned = f"_{cleaned}"
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" .")
    return cleaned or fallback


def unique_path(path: Path) -> Path:
    """Avoid clobbering an existing file by appending ' (2)', ' (3)', etc."""
    if not path.exists():
        return path
    stem, suffix = path.stem, path.suffix
    for idx in range(2, 10000):
        candidate = path.with_name(f"{stem} ({idx}){suffix}")
        if not candidate.exists():
            return candidate
    return path.with_name(f"{stem}_{int(time.time())}{suffix}")


def sniff_magic_ext(head: bytes) -> str:
    """Detect real media file extension from leading bytes."""
    if len(head) < 4:
        return ""
    if head[:3] == b"\xff\xd8\xff":
        return "jpg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if head[:4] == b"GIF8":
        return "gif"
    if head[:4] == b"RIFF" and len(head) >= 12:
        if head[8:12] == b"WEBP":
            return "webp"
        if head[8:12] == b"WAVE":
            return "wav"
        if head[8:12] == b"AVI ":
            return "avi"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"heic", b"heix", b"hevc", b"heim", b"heis", b"mif1", b"msf1"):
            return "heic"
        if brand in (b"avif", b"avis"):
            return "avif"
        if brand == b"qt  ":
            return "mov"
        if brand in (b"M4A ", b"M4B "):
            return "m4a"
        return "mp4"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if head[:3] == b"FLV":
        return "flv"
    if head[:3] == b"ID3" or (head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
        return "mp3"
    if head[:4] == b"fLaC":
        return "flac"
    if head[:4] == b"OggS":
        return "ogg"
    return ""


def probe_mp4_header(data: bytes) -> tuple[int | None, int | None, str | None]:
    """Parse width, height, and codec from leading MP4 moov/tkhd/stsd boxes."""
    codecs = {
        b"avc1": "h264", b"avc3": "h264",
        b"hvc1": "h265", b"hev1": "h265",
        b"av01": "av1", b"vp09": "vp9",
    }
    width = height = codec = None
    pos = 0
    while True:
        pos = data.find(b"tkhd", pos)
        if pos < 4 or pos + 92 > len(data):
            break
        base = pos - 4
        version = data[base + 8]
        off = base + 8 + 4 + (32 if version == 1 else 20) + 16
        if off + 44 > len(data):
            break
        mat_a, mat_b = struct.unpack(">ii", data[off:off + 8])
        w, h = struct.unpack(">II", data[off + 36:off + 44])
        w, h = w >> 16, h >> 16
        if w and h:
            if mat_a == 0 and mat_b != 0:
                w, h = h, w
            width, height = w, h
            break
        pos += 4
    pos = 0
    while True:
        pos = data.find(b"stsd", pos)
        if pos < 4 or pos + 20 > len(data):
            break
        codec = codecs.get(data[pos + 16:pos + 20])
        if codec:
            break
        pos += 4
    return width, height, codec


def find_ffmpeg() -> str | None:
    return shutil.which("ffmpeg")


def find_js_runtime() -> tuple[str, str] | None:
    """Locate an available JS runtime (deno > node > bun) for yt-dlp EJS."""
    for name in ("deno", "node", "bun"):
        found = shutil.which(name)
        if found:
            return name, found
    return None


def make_http_session(proxy: str = "", impersonate: str = "chrome"):
    """Create a curl_cffi Session (TLS-impersonated) with fallback to requests."""
    proxies = {"http": proxy, "https": proxy} if proxy else None
    try:
        from curl_cffi import requests as cffi_requests

        sess = cffi_requests.Session(impersonate=impersonate)
        if proxies:
            sess.proxies = proxies
        return sess
    except ImportError:
        import requests

        sess = requests.Session()
        if proxies:
            sess.proxies = proxies
        return sess


def extract_audio_mp3(video_path: Path) -> Path:
    """Extract audio track from a video/media file into high-quality MP3 via FFmpeg."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("FFmpeg not found in PATH; cannot extract audio")
    out_path = unique_path(video_path.with_suffix(".mp3"))
    cmd = [
        ffmpeg, "-y", "-v", "error",
        "-i", str(video_path),
        "-vn", "-c:a", "libmp3lame", "-q:a", "0",
        str(out_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW_FLAGS,
    )
    if proc.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
        out_path.unlink(missing_ok=True)
        detail = proc.stderr.strip() or "source may have no audio stream"
        raise RuntimeError(f"FFmpeg audio extraction failed: {detail}")
    return out_path


def maybe_extract_audio(files: list[str], req: DownloadRequest) -> list[str]:
    """Guarantee audio-only output when req.audio_only is True across every engine.

    - Audio files (.mp3/.m4a/...) are kept as-is.
    - Video files (.mp4/.webm/...) are transcoded to .mp3 and the temp video is removed.
    - Non-audio images downloaded incidentally are removed so audio-only never leaves stray images.
    """
    if not req.audio_only or not files:
        return files
    out: list[str] = []
    last_err: Exception | None = None
    for f in files:
        p = Path(f)
        if not p.is_file():
            continue
        ext = p.suffix.lower()
        if ext in _AUDIO_EXTS:
            out.append(str(p))
        elif ext in _VIDEO_EXTS:
            try:
                mp3_path = extract_audio_mp3(p)
                p.unlink(missing_ok=True)
                out.append(str(mp3_path))
            except Exception as exc:
                last_err = exc
                p.unlink(missing_ok=True)
        elif ext in _IMAGE_EXTS:
            p.unlink(missing_ok=True)
    if not out:
        if last_err:
            raise last_err
        raise RuntimeError("No extractable audio track found for this link")
    return out


def convert_to_gif(video_path: Path, fps: int = 15, width: int = 720) -> Path:
    """Convert a video file into a palette-optimized high-quality GIF via FFmpeg."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("FFmpeg not found in PATH; cannot convert to GIF")
    out_path = unique_path(video_path.with_suffix(".gif"))
    vf = (
        f"fps={max(5, min(fps, 30))},"
        f"scale='min({max(160, width)},iw)':-1:flags=lanczos,"
        "split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer"
    )
    cmd = [ffmpeg, "-y", "-v", "error", "-i", str(video_path), "-vf", vf, "-loop", "0", str(out_path)]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW_FLAGS,
    )
    if proc.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
        out_path.unlink(missing_ok=True)
        raise RuntimeError(f"FFmpeg GIF conversion failed: {proc.stderr.strip()}")
    return out_path


def maybe_convert_videos_to_gif(files: list[str], req: DownloadRequest) -> list[str]:
    """If req.as_gif is enabled, convert downloaded video files to GIF and remove intermediate source videos."""
    if not req.as_gif or not files:
        return files
    out: list[str] = []
    for f in files:
        p = Path(f)
        if p.is_file() and p.suffix.lower() in _VIDEO_EXTS:
            try:
                gif_path = convert_to_gif(p, fps=req.gif_fps, width=req.gif_width)
                p.unlink(missing_ok=True)
                out.append(str(gif_path))
                continue
            except Exception:
                out.append(f)
                continue
        out.append(f)
    return out


def snapshot_files(root: Path) -> dict[Path, int]:
    """Snapshot file mtimes under root so we can identify newly written files."""
    if not root.exists():
        return {}
    snap: dict[Path, int] = {}
    for p in root.rglob("*"):
        if p.is_file():
            try:
                snap[p] = p.stat().st_mtime_ns
            except OSError:
                pass
    return snap


def diff_new_files(before: dict[Path, int], root: Path) -> list[str]:
    """Return paths created or modified since snapshot (excluding .part/.ytdl temp files)."""
    if not root.exists():
        return []
    new_files: list[str] = []
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        name_low = p.name.lower()
        if name_low.endswith((".part", ".ytdl", ".tmp")):
            continue
        try:
            mtime = p.stat().st_mtime_ns
        except OSError:
            continue
        if p not in before or before[p] != mtime:
            new_files.append(str(p))
    new_files.sort()
    return new_files


def terminate_process(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def watch_cancel(proc: subprocess.Popen[Any], cancel: threading.Event | None) -> threading.Thread | None:
    if cancel is None:
        return None

    def _watcher() -> None:
        while proc.poll() is None:
            if cancel.wait(0.2):
                terminate_process(proc)
                return

    t = threading.Thread(target=_watcher, daemon=True)
    t.start()
    return t


def is_html_bytes(head: bytes) -> bool:
    return bool(re.match(rb"(?:\xef\xbb\xbf)?\s*<(?:!doctype\s+html|html|head|body|script|meta)\b", head, re.I))


def ensure_output_dir(path: str | Path) -> Path:
    p = Path(path)
    p.mkdir(parents=True, exist_ok=True)
    return p


def build_cookie_header(cookies: dict[str, str]) -> str:
    return "; ".join(f"{k}={v}" for k, v in cookies.items())


def parse_content_disposition_filename(header: str) -> str:
    if not header:
        return ""
    m = re.search(r"filename\*\s*=\s*UTF-8''([^;\r\n]+)", header, re.I)
    if m:
        from urllib.parse import unquote

        return unquote(m.group(1)).strip().strip('"')
    m = re.search(r'filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)', header, re.I)
    if m:
        return (m.group(1) or m.group(2) or "").strip().strip('"')
    return ""


def pop_env_no_color() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env
