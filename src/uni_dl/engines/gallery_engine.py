"""gallery-dl subprocess engine: handles images, galleries, GIFs, and embedded videos via yt-dlp."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

from .base import (
    NO_WINDOW_FLAGS,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    console_python_executable,
    diff_new_files,
    ensure_output_dir,
    find_ffmpeg,
    maybe_convert_videos_to_gif,
    maybe_extract_audio,
    pop_env_no_color,
    snapshot_files,
    watch_cancel,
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
    out_dir = ensure_output_dir(req.output_dir)
    before = snapshot_files(out_dir)
    cfg_path = _write_temp_config(req, out_dir)
    cmd = build_command(req, cfg_path)

    try:
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=pop_env_no_color(),
                creationflags=NO_WINDOW_FLAGS,
            )
        except Exception as exc:
            return DownloadResult(ok=False, url=req.url, engine="gallery", error=f"Failed to start gallery-dl: {exc}")

        watch_cancel(proc, cancel)
        stdout_files: list[str] = []
        error_lines: list[str] = []
        last_line = ""
        count = 0

        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            last_line = line
            # gallery-dl prints downloaded file paths (prefixed with "# " if already exists)
            candidate = line[2:].strip() if line.startswith("# ") else line
            if Path(candidate).is_file():
                stdout_files.append(candidate)
                count += 1
                if on_progress:
                    on_progress(None, f"gallery-dl: saved {count} item(s)")
            elif "[error]" in line.lower() or "error:" in line.lower() or "unsupported url" in line.lower():
                error_lines.append(line)

        rc = proc.wait()
        if cancel and cancel.is_set():
            return DownloadResult(ok=False, url=req.url, engine="gallery", error="Download cancelled")

        # Merge stdout-reported paths and filesystem diff so embedded yt-dlp outputs
        # (such as Twitter GIF MP4s alongside static images) are never missed by post-processors.
        files = list(dict.fromkeys([*stdout_files, *diff_new_files(before, out_dir)]))
        if rc == 0 and files:
            try:
                files = maybe_extract_audio(files, req)
            except Exception as exc:
                return DownloadResult(ok=False, url=req.url, engine="gallery", error=str(exc))
            files = maybe_convert_videos_to_gif(files, req)
            return DownloadResult(
                ok=True,
                url=req.url,
                engine="gallery",
                files=files,
                title=Path(files[0]).stem,
                message=f"Downloaded {len(files)} file(s) via gallery-dl",
            )

        if rc == 0 and not files:
            return DownloadResult(
                ok=False,
                url=req.url,
                engine="gallery",
                error="gallery-dl found no downloadable media",
            )

        err_msg = error_lines[-1] if error_lines else (last_line or f"gallery-dl exited with code {rc}")
        return DownloadResult(ok=False, url=req.url, engine="gallery", error=err_msg)
    finally:
        cfg_path.unlink(missing_ok=True)
