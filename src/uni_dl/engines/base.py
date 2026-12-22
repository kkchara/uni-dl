"""Shared data structures, HTTP session helpers, magic-byte sniffing, and FFmpeg utilities."""

from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from itertools import count
from pathlib import Path
from typing import Any, Callable

from ..filenames import render_stem
from .integrity import check_response, check_structure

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
_MEDIA_EXTS = _VIDEO_EXTS | _AUDIO_EXTS | _IMAGE_EXTS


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
    media_hint: str = ""  # image | video | audio | page | ugoira | file | ""
    extra_ytdlp_args: list[str] = field(default_factory=list)
    extra_gallery_args: list[str] = field(default_factory=list)
    transfer_id: str = ""  # Queue-owned identifier for a resumable direct download.
    filename_template: str = ""  # Request metadata bound by the extension API.

    output_format: str = ""
    request_id: str = ""
    media_key: str = ""
    source_page: str = ""
    metadata: dict[str, str] = field(default_factory=dict)
    folder_template: str = ""

    @property
    def needs_workspace(self) -> bool:
        return self.audio_only or self.as_gif or bool(self.filename_template or self.output_format or self.folder_template)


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


@contextmanager
def _reserve_path(path: Path) -> Iterator[Path]:
    """Claim a filename across threads and processes before writing or replacing it."""
    for index in count(1):
        candidate = path if index == 1 else path.with_name(f"{path.stem} ({index}){path.suffix}")
        try:
            candidate.touch(exist_ok=False)
        except FileExistsError:
            continue
        try:
            yield candidate
        except BaseException:
            candidate.unlink(missing_ok=True)
            raise
        return


def publish_file(source: Path, target: Path) -> Path:
    """Move a completed file on the same volume, preserving existing files."""
    with _reserve_path(target) as dest:
        source.replace(dest)
        return dest


def write_unique_bytes(path: Path, data: bytes) -> Path:
    with _reserve_path(path) as dest:
        dest.write_bytes(data)
        return dest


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
    # Some HLS downloads contain a transport stream even when named .mp4.
    if head[:565:188] == b"\x47" * 4 or head[4:581:192] == b"\x47" * 4:
        return "ts"
    if head[:3] == b"FLV":
        return "flv"
    # ADTS and MPEG audio share the sync prefix. ADTS has zero layer bits.
    if head[0] == 0xFF and (head[1] & 0xF6) == 0xF0 and ((head[2] >> 2) & 15) <= 12:
        return "aac"
    if head[:3] == b"ID3" or (
        head[0] == 0xFF and (head[1] & 0xE6) == 0xE2 and (head[1] & 0x18) != 0x08
    ):
        return "mp3"
    if head[:4] == b"fLaC":
        return "flac"
    if head[:4] == b"OggS":
        return "ogg"
    return ""


def verify_media(path: Path, ext: str, head: bytes | None = None, *, animated: bool = False) -> str:
    """Return the actual extension without changing any files."""
    if head is None:
        with path.open("rb") as fp:
            head = fp.read(4096)
        check_response(head)
    magic = sniff_magic_ext(head)
    if animated and magic != "gif":
        raise ValueError("转换结果不是有效的 GIF 动图")
    # Container signatures alone cannot distinguish these more specific suffixes.
    if head.startswith(b"ID3") and ext in ("aac", "flac", "ts"):
        magic = ext
    if (magic, ext) not in {
        ("mp4", "m4a"), ("mp4", "m4v"), ("webm", "mkv"), ("webm", "mka"), ("ogg", "opus"),
        ("jpg", "jpeg"),
    }:
        ext = magic or ext
    if f".{ext}" in _MEDIA_EXTS:
        check_structure(path, head, ext, animated=animated)
    return ext or "bin"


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


def _transcode(
    source: Path,
    suffix: str,
    args: list[str],
    cancel: threading.Event | None,
) -> Path:
    """Write only to a task-owned file. Remove incomplete output on error/cancel."""
    # Some FFmpeg builds lack libwebp. Prefer the dedicated lossless encoder
    # when available, retaining the same cancellation and output checks.
    cwebp = shutil.which("cwebp") if suffix == ".webp" else None
    ffmpeg = find_ffmpeg()
    if not ffmpeg and not cwebp:
        raise RuntimeError(f"FFmpeg not found in PATH; cannot convert to {suffix}")
    if cancel and cancel.is_set():
        raise InterruptedError("Download cancelled")
    with _reserve_path(source.with_suffix(suffix)) as out:
        if cwebp:
            cmd = [cwebp, "-quiet", "-lossless", str(source), "-o", str(out)]
        else:
            cmd = [ffmpeg, "-nostdin", "-y", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
                   "-i", str(source), *args, str(out)]
        with media_process(cmd, cancel, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as proc:
            _, err = proc.communicate()
        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")
        if proc.returncode != 0 or not out.is_file() or not out.stat().st_size:
            if suffix == ".webp" and not cwebp and "encoder" in err.lower():
                raise RuntimeError("FFmpeg 缺少 WebP 编码器，请安装 cwebp 或选择原图")
            tool = "cwebp" if cwebp else "FFmpeg"
            raise RuntimeError(f"{tool} {suffix} conversion failed: {err.strip() or 'empty output'}")
        if verify_media(out, suffix[1:], animated=suffix == ".gif") != suffix[1:]:
            raise RuntimeError(f"FFmpeg produced the wrong format for {suffix}")
        return out


_AUDIO_FORMATS = {
    "mp3-320": (".mp3", ["-c:a", "libmp3lame", "-b:a", "320k"]),
    "mp3-192": (".mp3", ["-c:a", "libmp3lame", "-b:a", "192k"]),
    "m4a": (".m4a", ["-c:a", "aac", "-b:a", "256k"]),
    "flac": (".flac", ["-c:a", "flac"]),
    "copy": (".mka", ["-c:a", "copy"]),
}
_IMAGE_FORMATS = {"jpg": ["-q:v", "2"], "png": [], "webp": ["-lossless", "1"]}


def output_format(value: str, kind: str) -> str:
    choices = _AUDIO_FORMATS if kind == "audio" else _IMAGE_FORMATS if kind == "image" else {"mp4"}
    if value and (kind not in ("audio", "image", "video") or value not in choices):
        raise ValueError("此媒体不支持所选的输出格式")
    return value


def _static_image(source: Path) -> bool:
    with source.open("rb") as fp:
        head = fp.read(32)
        ext = sniff_magic_ext(head)
        if ext == "webp":
            # The VP8X animation flag is independent of the position of the ANIM chunk.
            return head[12:16] != b"VP8X" or (len(head) > 20 and not head[20] & 2)
        if ext != "png":
            return ext == "jpg"
        # APNG must declare acTL before IDAT, possibly after a large colour profile.
        fp.seek(8)
        while len(chunk := fp.read(8)) == 8:
            if chunk[4:] == b"acTL":
                return False
            if chunk[4:] == b"IDAT":
                return True
            fp.seek(int.from_bytes(chunk[:4], "big") + 4, os.SEEK_CUR)
    return False


def convert_output(source: Path, fmt: str, cancel: threading.Event | None = None) -> Path:
    ext = source.suffix.lower()
    if fmt in _AUDIO_FORMATS:
        if fmt == "copy" and ext in _AUDIO_EXTS:
            return source
        suffix, codec = _AUDIO_FORMATS[fmt]
        return _transcode(source, suffix, ["-map", "0:a:0", *codec], cancel)
    if "." + fmt == ext:
        return source
    if fmt == "mp4":
        return _transcode(source, ".mp4", ["-map", "0:v:0", "-map", "0:a?", "-c", "copy"], cancel)
    if not _static_image(source):
        raise ValueError("仅支持静态 PNG、JPEG、WebP 互转，动图或其他图片请选择原图")
    return _transcode(source, "." + fmt, ["-frames:v", "1", *_IMAGE_FORMATS[fmt]], cancel)


def extract_audio_mp3(video_path: Path, cancel: threading.Event | None = None) -> Path:
    """Extract audio track from a video/media file into high-quality MP3 via FFmpeg."""
    return _transcode(video_path, ".mp3", ["-vn", "-c:a", "libmp3lame", "-q:a", "0"], cancel)


def maybe_extract_audio(
    files: list[str], req: DownloadRequest, cancel: threading.Event | None = None
) -> list[str]:
    """Extract audio from task-owned inputs, cleaning intermediates only on success."""
    if not req.audio_only or not files:
        return files
    out: list[str] = []
    cleanup: list[Path] = []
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
                mp3_path = extract_audio_mp3(p, cancel)
            except RuntimeError as exc:
                last_err = exc
                continue
            cleanup.append(p)
            out.append(str(mp3_path))
        elif ext in _IMAGE_EXTS:
            cleanup.append(p)
    if not out:
        if last_err:
            raise last_err
        raise RuntimeError("No extractable audio track found for this link")
    for p in cleanup:
        p.unlink(missing_ok=True)
    return out


def convert_to_gif(
    video_path: Path, fps: int = 15, width: int = 720, cancel: threading.Event | None = None
) -> Path:
    """Convert a video file into a palette-optimized high-quality GIF via FFmpeg."""
    vf = (
        f"fps={max(5, min(fps, 30))},"
        f"scale='min({max(160, width)},iw)':-1:flags=lanczos,"
        "split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer"
    )
    return _transcode(video_path, ".gif", ["-vf", vf, "-loop", "0"], cancel)


def maybe_convert_videos_to_gif(
    files: list[str], req: DownloadRequest, cancel: threading.Event | None = None
) -> list[str]:
    """A requested GIF must be a GIF. Static images are left untouched."""
    if not req.as_gif or not files:
        return files
    out: list[str] = []
    for f in files:
        p = Path(f)
        if p.is_file() and p.suffix.lower() in _VIDEO_EXTS:
            gif_path = convert_to_gif(p, fps=req.gif_fps, width=req.gif_width, cancel=cancel)
            p.unlink()
            out.append(str(gif_path))
        else:
            out.append(f)
    return out


@contextmanager
def download_workspace(req: DownloadRequest) -> Iterator[Path]:
    """Only rename/convert private files. Ordinary downloads keep native skip/resume."""
    root = ensure_output_dir(req.output_dir)
    if req.needs_workspace:
        with tempfile.TemporaryDirectory(prefix=".udl-", dir=root) as private:
            yield Path(private)
    else:
        yield root


def finish_download(
    files: list[str], req: DownloadRequest, workspace: Path, cancel: threading.Event | None = None,
    *, verified: bool = False,
) -> list[str]:
    """Convert only private task files, then publish with the engine's directory structure."""
    if cancel and cancel.is_set():
        raise InterruptedError("Download cancelled")
    if not req.needs_workspace:
        if not verified:
            # A tool can report an existing file it skipped. Never rename or remove it.
            for path in map(Path, files):
                if path.suffix.lower() in _MEDIA_EXTS:
                    verify_media(path, path.suffix[1:].lower())
        return list(dict.fromkeys(files))

    # Tool stdout can include skipped paths or omit embedded media. Only the private
    # directory is authoritative; never infer ownership from changes under output_dir.
    staging = workspace.resolve()
    root = Path(req.output_dir).resolve()
    if staging.parent != root or not staging.name.startswith(".udl-"):
        raise ValueError("Expected a private conversion directory")
    owned = [
        p for p in sorted(staging.rglob("*"))
        if not p.name.lower().endswith((".part", ".ytdl", ".tmp"))
        and p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(staging)
    ]
    if not owned:
        raise RuntimeError("No downloadable media found in the task directory")
    # Preserve the gallery's display order for reveal-file, then append unreported clips.
    order = {Path(f).absolute(): index for index, f in enumerate(files)}
    owned.sort(key=lambda p: order.get(p, len(files)))
    if not verified:
        for index, path in enumerate(owned):
            if cancel and cancel.is_set():
                raise InterruptedError("Download cancelled")
            if path.suffix.lower() not in _MEDIA_EXTS | {".bin", ""}:
                continue  # Subtitles, metadata and other sidecars are not media.
            ext = verify_media(path, path.suffix[1:].lower(), animated=req.media_hint == "ugoira")
            if path.suffix.lower() != f".{ext}":
                owned[index] = publish_file(path, path.with_suffix(f".{ext}"))
    if req.output_format:
        converted = [str(convert_output(p, req.output_format, cancel)) for p in owned
                     if p.suffix.lower() in (_IMAGE_EXTS if req.output_format in _IMAGE_FORMATS
                                             else _VIDEO_EXTS | _AUDIO_EXTS)]
        if not converted:
            raise ValueError("没有可转换的媒体，请尝试原格式")
    else:
        converted = maybe_extract_audio([str(p) for p in owned], req, cancel)
    converted = maybe_convert_videos_to_gif(converted, req, cancel)
    saved = []
    for index, name in enumerate(converted, 1):
        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")
        source = Path(name)
        target = Path(req.output_dir) / source.relative_to(staging)
        if req.folder_template:
            folder = render_stem(req.folder_template, source.stem, metadata=req.metadata)
            target = root / folder / source.relative_to(staging)
        if req.filename_template:
            stem = render_stem(req.filename_template, source.stem, index if len(converted) > 1 else 0, req.metadata)
            target = target.with_name(stem + source.suffix)
        if not target.parent.resolve().is_relative_to(root):
            raise ValueError("Output directory escapes the configured download folder")
        target.parent.mkdir(parents=True, exist_ok=True)
        saved.append(str(publish_file(source, target)))
    return saved


@contextmanager
def media_process(
    cmd: list[str], cancel: threading.Event | None, *,
    stdout: int = subprocess.PIPE, stderr: int = subprocess.STDOUT,
) -> Iterator[subprocess.Popen[str]]:
    """Run a tool with UTF-8 pipes and stop it before unwinding its workspace."""
    if cancel and cancel.is_set():
        raise InterruptedError("Download cancelled")
    with subprocess.Popen(
        cmd,
        stdout=stdout,
        stderr=stderr,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=pop_env_no_color(),
        creationflags=NO_WINDOW_FLAGS,
    ) as proc:
        try:
            watch_cancel(proc, cancel)
            yield proc
            proc.wait()
        except BaseException:
            # A single-file CLI interrupt reaches this point before the caller can
            # set its cancellation event. Popen.__exit__ otherwise waits for the tool.
            terminate_process(proc)
            raise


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


def ensure_output_dir(path: str | Path) -> Path:
    p = Path(path)
    p.mkdir(parents=True, exist_ok=True)
    return p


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
