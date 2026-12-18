"""Direct HTTP media file downloader with magic-byte extension detection."""

from __future__ import annotations

import os
import re
import threading
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

from ..cookies import cookies_for_url, load_netscape_cookies
from .base import (
    DESKTOP_UA,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    build_cookie_header,
    ensure_output_dir,
    is_html_bytes,
    make_http_session,
    maybe_convert_videos_to_gif,
    maybe_extract_audio,
    parse_content_disposition_filename,
    sanitize_filename,
    sniff_magic_ext,
    unique_path,
)

DIRECT_MEDIA_EXTS = {
    ".mp4", ".m4v", ".webm", ".mkv", ".mov", ".flv", ".avi",
    ".gif", ".jpg", ".jpeg", ".png", ".webp", ".avif", ".heic", ".bmp",
    ".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac",
}

_MIME_TO_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/heic": "heic",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/x-flv": "flv",
    "video/x-matroska": "mkv",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/flac": "flac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
}


def is_direct_media_url(url: str) -> bool:
    path = urlparse(url).path.lower()
    dot = path.rfind(".")
    if dot <= path.rfind("/"):
        return False
    return path[dot:] in DIRECT_MEDIA_EXTS


def _guess_name_and_ext(url: str, headers: dict[str, str], title_hint: str = "") -> tuple[str, str]:
    cd_name = parse_content_disposition_filename(headers.get("content-disposition") or "")
    raw_name = cd_name or unquote(Path(urlparse(url).path).name)
    stem = ""
    ext = ""
    if raw_name and "." in raw_name:
        stem, ext = raw_name.rsplit(".", 1)
        ext = re.sub(r"[^a-zA-Z0-9]", "", ext).lower()
        if ext == "jpeg":
            ext = "jpg"
    elif raw_name:
        stem = raw_name
    if title_hint and (not stem or stem.lower() in ("index", "video", "image", "media", "file", "download", "play")):
        stem = title_hint
    if not ext:
        ctype = (headers.get("content-type") or "").split(";")[0].strip().lower()
        ext = _MIME_TO_EXT.get(ctype, "")
    if not stem:
        stem = f"media_{int(time.time())}"
    return sanitize_filename(stem), ext


def download_file_url(
    url: str,
    dest_dir: Path,
    *,
    filename: str = "",
    headers: dict[str, str] | None = None,
    proxy: str = "",
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
    alt_urls: list[str] | None = None,
    timeout: int = 30,
) -> Path:
    """Download a single HTTP media URL (with optional fallback alt_urls) into dest_dir."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    session = make_http_session(proxy=proxy)
    req_headers = {"User-Agent": DESKTOP_UA}
    if headers:
        req_headers.update({k: v for k, v in headers.items() if v})

    candidates = [url, *(alt_urls or [])]
    last_err: Exception | None = None

    for cand in candidates:
        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")
        part_path: Path | None = None
        try:
            resp = session.get(cand, headers=req_headers, stream=True, timeout=timeout, allow_redirects=True)
            try:
                if resp.status_code >= 400:
                    raise OSError(f"HTTP {resp.status_code} for {cand}")
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                ctype = resp_headers.get("content-type", "").split(";")[0].strip().lower()
                if "text/html" in ctype or "application/json" in ctype:
                    raise OSError(f"Server returned {ctype}, not a media file")

                total_str = resp_headers.get("content-length", "")
                total = int(total_str) if total_str.isdigit() else 0

                if filename:
                    if "." in filename:
                        stem, ext = filename.rsplit(".", 1)
                        stem = sanitize_filename(stem)
                        ext = ext.lower().replace("jpeg", "jpg")
                    else:
                        stem, ext = sanitize_filename(filename), _MIME_TO_EXT.get(ctype, "")
                else:
                    stem, ext = _guess_name_and_ext(str(getattr(resp, "url", cand) or cand), resp_headers)

                target = unique_path(dest_dir / (f"{stem}.{ext}" if ext else stem))
                part_path = target.with_name(target.name + ".part")

                downloaded = 0
                first_chunk = b""
                with open(part_path, "wb") as fp:
                    for chunk in resp.iter_content(chunk_size=128 * 1024):
                        if cancel and cancel.is_set():
                            raise InterruptedError("Download cancelled")
                        if not chunk:
                            continue
                        if not first_chunk:
                            first_chunk = chunk[:64]
                            if is_html_bytes(first_chunk):
                                raise OSError("Server returned an HTML page instead of media")
                        fp.write(chunk)
                        downloaded += len(chunk)
                        if on_progress:
                            pct = (downloaded / total * 100.0) if total > 0 else None
                            on_progress(pct, f"{downloaded / (1024 * 1024):.1f} MB")

                if downloaded == 0:
                    raise OSError("Downloaded file is empty")

                # Verify real extension from magic bytes
                magic_ext = sniff_magic_ext(first_chunk)
                if magic_ext and magic_ext != ext:
                    target = unique_path(dest_dir / f"{stem}.{magic_ext}")
                elif not ext:
                    target = unique_path(dest_dir / f"{stem}.bin")

                os.replace(part_path, target)
                part_path = None
                return target
            finally:
                resp.close()
        except InterruptedError:
            if part_path and part_path.exists():
                part_path.unlink(missing_ok=True)
            raise
        except Exception as exc:
            last_err = exc
            if part_path and part_path.exists():
                part_path.unlink(missing_ok=True)

    raise last_err or OSError("No downloadable URL succeeded")


def run(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    out_dir = ensure_output_dir(req.output_dir)
    headers: dict[str, str] = {"User-Agent": req.user_agent or DESKTOP_UA}
    if req.referer:
        headers["Referer"] = req.referer

    cookie_list = list(req.cookies)
    if not cookie_list and req.cookies_file:
        cookie_list = load_netscape_cookies(req.cookies_file)
    matched_cookies = cookies_for_url(cookie_list, req.url)
    if matched_cookies:
        headers["Cookie"] = build_cookie_header(matched_cookies)

    try:
        path = download_file_url(
            req.url,
            out_dir,
            filename=sanitize_filename(req.title_hint) if req.title_hint else "",
            headers=headers,
            proxy=req.proxy,
            on_progress=on_progress,
            cancel=cancel,
        )
        files = maybe_extract_audio([str(path)], req)
        files = maybe_convert_videos_to_gif(files, req)
        return DownloadResult(
            ok=True,
            url=req.url,
            engine="direct",
            files=files,
            title=Path(files[0]).stem if files else path.stem,
            message=f"Downloaded {Path(files[0]).name}",
        )
    except Exception as exc:
        return DownloadResult(
            ok=False,
            url=req.url,
            engine="direct",
            error=str(exc),
        )
