"""Queries for the local download library. Only operate on queue-owned file paths."""

from __future__ import annotations

import base64
import json
import re
import subprocess
import threading
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .cookies import remove_temp_cookie_file, write_netscape_cookies
from .engines.base import NO_WINDOW_FLAGS, DownloadRequest, console_python_executable, find_ffmpeg
from .queue_mgr import QueueManager

_preview_slots = threading.BoundedSemaphore(2)
_probe_slots = threading.BoundedSemaphore(2)


def source_page(value: str) -> str:
    try:
        u = urlsplit(value)
        if u.scheme not in ("http", "https") or not u.hostname or "@" in u.netloc:
            return ""
        # Only retain the public video id, never arbitrary query strings.
        query = ""
        video = parse_qs(u.query).get("v", [""])[0]
        if ((u.hostname == "youtube.com" or u.hostname.endswith(".youtube.com"))
                and u.path == "/watch" and re.fullmatch(r"[\w-]{6,32}", video)):
            query = "v=" + video
        return u._replace(query=query, fragment="").geturl()
    except ValueError:
        return ""


def metadata(body: dict) -> dict[str, str]:
    source = body.get("metadata")
    if not isinstance(source, dict):
        return {}
    return {key: str(source[key])[:128]
            for key in ("author", "author_id", "post_id", "duration", "resolution", "upload_date")
            if source.get(key) and "://" not in str(source[key])}


def file_info(task: dict) -> dict:
    files = task.get("files", [])
    if task.get("status") == "done" and files:
        total = found = 0
        for name in files:
            try:
                path = Path(name)
                if path.is_file():
                    total += path.stat().st_size
                    found += 1
            except OSError:
                continue
        task.update(size=total, missing=found == 0, missing_count=len(files) - found)
    return task


def history(queue: QueueManager, body: dict) -> dict:
    if body.get("clear_done") is True:
        return {"ok": True, "removed": queue.clear_finished(completed_only=True)}
    if "remove" in body:
        ids = body["remove"]
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
            raise ValueError("无效的记录编号")
        return {"ok": True, "removed": queue.clear_finished(set(ids))}
    if body.get("task_id"):
        task = queue.get(str(body["task_id"]))
        return {"ok": True, "tasks": [file_info(task.to_dict())] if task else []}
    key = body.get("media_key")
    rows = queue.match_media(str(key)) if key else queue.list_tasks(200)
    return {"ok": True, "tasks": [file_info(t) for t in rows]}


def preview(queue: QueueManager, task_id: str) -> str:
    task = queue.get(task_id)
    if not task or task.status != "done" or not task.files:
        return ""
    path = Path(task.files[0])
    if path.suffix.lower() not in {".jpg", ".jpeg", ".webp", ".png", ".gif", ".mp4", ".mkv", ".mov", ".webm"}:
        return ""
    try:
        if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(Path(task.output_dir).resolve()):
            return ""
        return _thumbnail(str(path), path.stat().st_mtime_ns)
    except OSError:
        return ""


@lru_cache(maxsize=64)
def _thumbnail(path: str, mtime: int) -> str:
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return ""
    with _preview_slots:
        try:
            image = subprocess.run([
                ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file",
                "-format_whitelist", "mov,matroska,webm,jpeg_pipe,png_pipe,webp_pipe,gif",
                "-threads", "1", "-i", path, "-frames:v", "1", "-vf",
                "scale=112:84:force_original_aspect_ratio=decrease", "-f", "image2pipe", "-c:v", "mjpeg", "-",
            ], timeout=5, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW_FLAGS).stdout
        except (OSError, subprocess.TimeoutExpired):
            return ""
    return "data:image/jpeg;base64," + base64.b64encode(image).decode() if image.startswith(b"\xff\xd8") else ""


def formats(req: DownloadRequest) -> list[dict]:
    """Explicit Shift dialog only. Return dimensions and estimates, never stream URLs."""
    if not source_page(req.url) or not _probe_slots.acquire(blocking=False):
        return []
    jar = None
    try:
        cmd = [console_python_executable(), "-m", "yt_dlp", "--ignore-config", "--no-playlist",
               "--no-warnings", "--skip-download", "--retries", "0", "--socket-timeout", "6",
               "--print", "%(formats.:.{height,filesize,filesize_approx,vcodec,acodec,has_drm})j"]
        if req.cookies:
            jar = write_netscape_cookies(req.cookies)
            if jar:
                cmd.extend(["--cookies", str(jar)])
        for flag, value in (("--proxy", req.proxy), ("--referer", req.referer), ("--user-agent", req.user_agent)):
            if value:
                cmd.extend([flag, value])
        result = subprocess.run([*cmd, "--", req.url], timeout=14, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, creationflags=NO_WINDOW_FLAGS)
        streams = json.loads(result.stdout)
        sizes = {}
        for item in streams if isinstance(streams, list) else ():
            h = item.get("height")
            if not isinstance(h, int) or h < 1 or item.get("vcodec") == "none" or item.get("has_drm"):
                continue
            sizes[h] = item.get("filesize") or item.get("filesize_approx") or 0
        return [{"height": h, "size": sizes[h]} for h in sorted(sizes, reverse=True)[:24]]
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return []
    finally:
        remove_temp_cookie_file(jar)
        _probe_slots.release()
