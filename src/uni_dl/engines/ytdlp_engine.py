"""yt-dlp subprocess engine: handles 1000+ video, audio, and livestream sites."""

from __future__ import annotations

import re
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
    find_js_runtime,
    media_process,
)

_PCT_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")
_FILE_MARKER = "UNIDL_FILE:"


def _format_selector(req: DownloadRequest) -> str:
    if req.audio_only:
        return "bestaudio/best"
    q = (req.quality or "best").strip().lower()
    if q in ("4k", "2160", "2160p"):
        h = 2160
    elif q in ("2k", "1440", "1440p"):
        h = 1440
    elif q in ("1080", "1080p"):
        h = 1080
    elif q in ("720", "720p"):
        h = 720
    elif q in ("480", "480p"):
        h = 480
    elif q.isdigit():
        h = int(q)
    else:
        return "bv*+ba/b"
    return f"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b"


def build_command(req: DownloadRequest, out_dir: Path) -> list[str]:
    cmd = [
        console_python_executable(),
        "-m",
        "yt_dlp",
        "--newline",
        "--progress",  # --print would otherwise suppress speed and ETA.
        "--no-warnings",
        "--no-playlist",
        "--windows-filenames",
        "--retries", "5",
        "--fragment-retries", "5",
        "--concurrent-fragments", "4",
        "-P", str(out_dir),
        "-o", "%(title).100B [%(id)s].%(ext)s",
        "--print", f"after_move:{_FILE_MARKER}%(filepath)s",
        "-f", _format_selector(req),
    ]

    ffmpeg = find_ffmpeg()
    if ffmpeg:
        cmd.extend(["--ffmpeg-location", str(Path(ffmpeg).parent)])

    js_rt = find_js_runtime()
    if js_rt:
        rt_name, rt_path = js_rt
        cmd.extend(["--js-runtimes", f"{rt_name}:{rt_path}"])

    if req.audio_only:
        cmd.extend(["-x", "--audio-format", "mp3", "--audio-quality", "0"])
    elif req.prefer_mp4:
        cmd.extend(["--merge-output-format", "mp4"])

    if req.embed_metadata:
        cmd.append("--embed-metadata")
    if req.embed_thumbnail:
        cmd.append("--embed-thumbnail")

    if req.proxy:
        cmd.extend(["--proxy", req.proxy])

    if req.cookies_file:
        cmd.extend(["--cookies", req.cookies_file])
    elif req.cookies_browser:
        cmd.extend(["--cookies-from-browser", req.cookies_browser])

    if req.referer:
        cmd.extend(["--referer", req.referer])
    if req.user_agent:
        cmd.extend(["--user-agent", req.user_agent])

    if req.extra_ytdlp_args:
        cmd.extend(req.extra_ytdlp_args)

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
            raise RuntimeError("yt-dlp found no downloadable media")
        return DownloadResult(
            ok=True,
            url=req.url,
            engine="ytdlp",
            files=files,
            title=Path(files[0]).stem,
            message=f"Downloaded {len(files)} file(s) via yt-dlp",
        )
    except Exception as exc:
        return DownloadResult(ok=False, url=req.url, engine="ytdlp", error=str(exc))


def _download(
    req: DownloadRequest,
    out_dir: Path,
    on_progress: ProgressCallback | None,
    cancel: threading.Event | None,
) -> list[str]:
    with media_process(build_command(req, out_dir), cancel) as proc:
        reported_files = []
        error = last_line = ""
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            last_line = line
            if line.startswith(_FILE_MARKER):
                fpath = line[len(_FILE_MARKER):].strip()
                if fpath and Path(fpath).is_file():
                    reported_files.append(fpath)
                continue
            if "ERROR:" in line:
                error = line
            if on_progress:
                m = _PCT_RE.search(line)
                if m:
                    on_progress(float(m.group(1)), line)
                elif line.startswith("[Merger]") or line.startswith("[ExtractAudio]"):
                    on_progress(99.0, line)

    if cancel and cancel.is_set():
        raise InterruptedError("Download cancelled")
    if proc.returncode != 0:
        raise RuntimeError(error or last_line or f"yt-dlp exited with code {proc.returncode}")
    return reported_files
