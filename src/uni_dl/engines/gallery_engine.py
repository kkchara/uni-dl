"""gallery-dl subprocess engine: handles images, galleries, GIFs, and embedded videos via yt-dlp."""

from __future__ import annotations

import json
import tempfile
import threading
from pathlib import Path

from .base import (
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    console_python_executable,
    download_workspace,
    finish_download,
    find_ffmpeg,
    media_process,
)


def _write_temp_config(req: DownloadRequest, out_dir: Path) -> Path:
    """Create a transient gallery-dl JSON config enabling yt-dlp & Ugoira/GIF conversion."""
    ffmpeg = find_ffmpeg()
    ugoira_ext = "gif" if req.as_gif else "mp4"
    postprocessors = []
    if ffmpeg:
        postprocessors.append(
            {
                "name": "ugoira",
                "extension": ugoira_ext,
                "ffmpeg-location": ffmpeg,
                "keep-files": False,
            }
        )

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
                "format": "bestaudio/best" if req.audio_only else "bv*+ba/b",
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
            message=f"Downloaded {len(files)} file(s) via gallery-dl",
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
