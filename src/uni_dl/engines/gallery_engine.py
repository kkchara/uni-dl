"""gallery-dl subprocess engine: handles images, galleries, GIFs, and embedded videos via yt-dlp."""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
import threading
import zipfile
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

from .ytdlp_engine import _format_selector
from ..cookies import get_with_cookies, load_netscape_cookies
from .base import (
    DESKTOP_UA,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    console_python_executable,
    download_workspace,
    finish_download,
    find_ffmpeg,
    make_http_session,
    media_process,
    sniff_magic_ext,
)
from .direct_engine import download_file_url


def _ugoira_gif_args(width: int) -> list[str]:
    # Generate a palette per frame so a long Ugoira needn't buffer all decoded images.
    return [
        "-filter_complex",
        f"[0:v]scale='min({max(160, width)},iw)':-1:flags=lanczos,split[a][b];"
        "[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1",
        "-loop", "0",
    ]


def _ugoira_manifest(
    archive: Path, frames: list[dict], cancel: threading.Event | None,
) -> tuple[Path, int]:
    """Stage only the listed images, in playback order, under generated local names."""
    manifest = archive.parent / "frames.ffconcat"
    total_bytes = remainder = 0
    with zipfile.ZipFile(archive) as source, manifest.open("w", encoding="ascii") as fp:
        entries = {info.filename: info for info in source.infolist()}
        if len(entries) != len(source.infolist()):
            raise ValueError("Duplicate Pixiv Ugoira ZIP entries")
        fp.write("ffconcat version 1.0\n")
        for index, frame in enumerate(frames):
            if cancel and cancel.is_set():
                raise InterruptedError("Download cancelled")
            if not isinstance(frame, dict):
                raise ValueError("Invalid Pixiv Ugoira frame metadata")
            name, delay = frame.get("file"), frame.get("delay")
            if not isinstance(name, str) or not re.fullmatch(r"[\w.-]+\.(?:jpe?g|png)", name, re.I):
                raise ValueError("Invalid Pixiv Ugoira frame name")
            if type(delay) is not int or not 1 <= delay <= 655350:
                raise ValueError("Invalid Pixiv Ugoira frame delay")
            info = entries.pop(name, None)
            if not info or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ValueError("Missing or unsupported Pixiv Ugoira frame")
            total_bytes += info.file_size
            if max(info.compress_size, info.file_size) > 32 * 1024**2 or total_bytes > 1024**3:
                raise ValueError("Pixiv Ugoira frames exceed the extraction limit")
            data = source.read(info)
            ext = sniff_magic_ext(data[:16])
            if ext != ("png" if name.lower().endswith(".png") else "jpg"):
                raise ValueError("Invalid Pixiv Ugoira image data")
            local = f"{index}.{ext}"
            (archive.parent / local).write_bytes(data)
            # The default 25 Hz image timebase rounds each timestamp to 40 ms.
            # Quantize cumulative times to GIF centiseconds, including the last delay.
            duration = max(1, (delay + remainder + 5) // 10)
            remainder = max(-5, delay + remainder - duration * 10)
            fp.write(f"file {local}\noption framerate 100\nduration {duration / 100:.2f}\n")
    return manifest, duration


def _download_ugoira(
    req: DownloadRequest, out_dir: Path, on_progress: ProgressCallback | None,
    cancel: threading.Event | None,
) -> Path:
    """Use the web session for an explicit Ugoira. gallery-dl's app API requires OAuth."""
    parsed = urlsplit(req.url)
    match = re.fullmatch(r"/(?:en/)?artworks/([0-9]+)/?", parsed.path)
    if (parsed.scheme not in ("http", "https") or parsed.hostname not in ("www.pixiv.net", "pixiv.net")
            or not match or not req.as_gif or req.audio_only):
        raise ValueError("Expected a Pixiv artwork URL and GIF output")
    if cancel and cancel.is_set():
        raise InterruptedError("Download cancelled")
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("FFmpeg not found in PATH; cannot convert Pixiv Ugoira to GIF")
    work_id = match[1]
    headers = {
        "Referer": f"https://www.pixiv.net/artworks/{work_id}",
        "User-Agent": req.user_agent or DESKTOP_UA,
    }
    cookies = req.cookies or (load_netscape_cookies(req.cookies_file) if req.cookies_file else [])
    api_url = f"https://www.pixiv.net/ajax/illust/{work_id}/ugoira_meta"
    with closing(make_http_session(proxy=req.proxy)) as session:
        with closing(get_with_cookies(session, api_url, cookies=cookies, headers=headers, timeout=20)) as response:
            response.raise_for_status()
            meta = response.json()
    if not isinstance(meta, dict):
        raise ValueError("Invalid Pixiv Ugoira metadata")
    body = meta.get("body")
    if meta.get("error") or not isinstance(body, dict):
        raise RuntimeError(f"Pixiv Ugoira metadata unavailable: {meta.get('message') or 'check Pixiv login'}")
    frames = body.get("frames")
    if not isinstance(frames, list) or not 2 <= len(frames) <= 2000:
        raise ValueError("Pixiv Ugoira requires 2–2000 frames")
    urls = []
    for key in ("originalSrc", "src"):
        url = body.get(key)
        if not isinstance(url, str) or url in urls:
            continue
        parts = urlsplit(url)
        if (parts.scheme == "https" and (parts.hostname or "").endswith(".pximg.net")
                and parts.path.lower().endswith(".zip") and not parts.username):
            urls.append(url)
    if not urls:
        raise ValueError("Pixiv Ugoira metadata contains no valid archive URL")

    target = out_dir / f"{work_id}_ugoira.gif"
    # finish_download publishes all files in the workspace. Keep the ZIP, manifest
    # and extracted frames in a nested temporary directory and remove them first.
    with tempfile.TemporaryDirectory(dir=out_dir) as scratch:
        archive = download_file_url(
            urls[0], Path(scratch), filename="animation.zip", alt_urls=urls[1:],
            headers=headers, cookies=cookies, proxy=req.proxy, on_progress=on_progress, cancel=cancel,
        )
        if on_progress:
            on_progress(None, f"Pixiv Ugoira: converting {len(frames)} frames to GIF")
        manifest, last_delay = _ugoira_manifest(archive, frames, cancel)
        cmd = [
            ffmpeg, "-nostdin", "-v", "error", "-xerror", "-f", "concat", "-safe", "0",
            "-protocol_whitelist", "file", "-i", str(manifest), *_ugoira_gif_args(req.gif_width),
            "-fps_mode", "vfr", "-final_delay", str(last_delay), "-progress", "pipe:1", str(target),
        ]
        with media_process(cmd, cancel, stderr=subprocess.PIPE) as proc:
            progress, err = proc.communicate()
        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")
        counts = re.findall(r"^frame=\s*(\d+)", progress, re.MULTILINE)
        if proc.returncode != 0 or not counts or int(counts[-1]) != len(frames):
            raise RuntimeError(f"Pixiv Ugoira GIF conversion failed: {err.strip() or 'incomplete animation'}")
        with target.open("rb") as result:
            if sniff_magic_ext(result.read(8)) != "gif":
                raise RuntimeError("Pixiv Ugoira conversion produced no GIF")
    return target


def _write_temp_config(req: DownloadRequest, out_dir: Path) -> Path:
    """Create a transient gallery-dl JSON config enabling yt-dlp & Ugoira/GIF conversion."""
    ffmpeg = find_ffmpeg()
    ugoira_ext = "gif" if req.as_gif else "mp4"
    postprocessors = []
    if ffmpeg:
        processor = {
            "name": "ugoira",
            "extension": ugoira_ext,
            "ffmpeg-location": ffmpeg,
            "keep-files": False,
        }
        if req.as_gif:
            processor["ffmpeg-args"] = _ugoira_gif_args(req.gif_width)
            processor["repeat-last-frame"] = False
        postprocessors.append(processor)

    headers: dict[str, str] = {}
    if req.referer:
        headers["Referer"] = req.referer
    if req.user_agent:
        headers["User-Agent"] = req.user_agent

    cfg: dict = {
        "extractor": {
            "base-directory": str(out_dir),
            "retries": 3,
            "timeout": 20.0,
            "ytdl": {
                "enabled": True,
                "module": "yt_dlp",
                "format": _format_selector(req),
            },
            "twitter": {
                "videos": True,
                "cards": "ytdl",
                "retweets": False,
            },
            "imgur": {
                "mp4": not req.as_gif,
            },
            "tenor": {
                "format": ["gif", "mp4", "webm", "webp"] if req.as_gif else ["mp4", "gif", "webm", "webp"],
            },
            "giphy": {
                "format": ["gif", "mp4", "webp"] if req.as_gif else ["mp4", "gif", "webp"],
            },
            "pixiv": {
                "ugoira": True,
                "postprocessors": postprocessors,
            },
        },
        "downloader": {
            "retries": 3,
            "timeout": 20.0,
            "part": True,
        },
    }
    if headers:
        cfg["extractor"]["headers"] = headers

    fd, path = tempfile.mkstemp(prefix="unidl_gdl_", suffix=".json")
    with open(fd, "w", encoding="utf-8") as fp:
        json.dump(cfg, fp, ensure_ascii=False, indent=2)
    return Path(path)


def build_command(req: DownloadRequest, cfg_path: Path) -> list[str]:
    cmd = [
        console_python_executable(),
        "-m",
        "gallery_dl",
        "--no-colors",
        "-c", str(cfg_path),
    ]
    if req.proxy:
        cmd.extend(["--proxy", req.proxy])
    if req.cookies_file:
        cmd.extend(["--cookies", req.cookies_file])
    elif req.cookies_browser:
        cmd.extend(["--cookies-from-browser", req.cookies_browser])
    if req.extra_gallery_args:
        cmd.extend(req.extra_gallery_args)
    cmd.append(req.url)
    return cmd


def run(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    try:
        with download_workspace(req) as out_dir:
            if req.media_hint == "ugoira":
                reported = [str(_download_ugoira(req, out_dir, on_progress, cancel))]
            else:
                reported = _download(req, out_dir, on_progress, cancel)
            files = finish_download(reported, req, out_dir, cancel)
        if not files:
            raise RuntimeError("gallery-dl found no downloadable media")
        return DownloadResult(
            ok=True,
            url=req.url,
            engine="gallery",
            files=files,
            title=Path(files[0]).stem,
            message=(
                "Saved Pixiv Ugoira as GIF" if req.media_hint == "ugoira"
                else f"Downloaded {len(files)} file(s) via gallery-dl"
            ),
        )
    except Exception as exc:
        return DownloadResult(ok=False, url=req.url, engine="gallery", error=str(exc))


def _download(
    req: DownloadRequest,
    out_dir: Path,
    on_progress: ProgressCallback | None,
    cancel: threading.Event | None,
) -> list[str]:
    cfg_path = _write_temp_config(req, out_dir)
    try:
        with media_process(build_command(req, cfg_path), cancel) as proc:
            files = []
            error = last_line = ""
            assert proc.stdout is not None
            for raw_line in proc.stdout:
                line = raw_line.strip()
                if not line:
                    continue
                last_line = line
                # Skipped files are still valid results for a normal download. For
                # conversions finish_download only uses files in the private directory.
                candidate = line.removeprefix("# ").strip()
                if Path(candidate).is_file():
                    files.append(candidate)
                    if on_progress:
                        on_progress(None, f"gallery-dl: saved {len(files)} item(s)")
                elif any(marker in line.lower() for marker in ("[error]", "error:", "unsupported url")):
                    error = line

        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")
        if proc.returncode != 0:
            raise RuntimeError(error or last_line or f"gallery-dl exited with code {proc.returncode}")
        return files
    finally:
        cfg_path.unlink(missing_ok=True)
