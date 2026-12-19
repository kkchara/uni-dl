"""Direct HTTP media file downloader with magic-byte extension detection."""

from __future__ import annotations

import re
import tempfile
import threading
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import unquote, urlparse

from ..cookies import get_with_cookies, load_netscape_cookies
from .base import (
    DESKTOP_UA,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    download_workspace,
    finish_download,
    is_html_bytes,
    make_http_session,
    parse_content_disposition_filename,
    publish_file,
    sanitize_filename,
    sniff_magic_ext,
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
    "audio/aac": "aac",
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
    cookies: list[dict] | None = None,
    proxy: str = "",
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
    alt_urls: list[str] | None = None,
    timeout: int = 30,
) -> Path:
    """Download a single HTTP media URL (with optional fallback alt_urls) into dest_dir."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    req_headers = {"User-Agent": DESKTOP_UA}
    if headers:
        req_headers.update({k: v for k, v in headers.items() if v})

    session = make_http_session(proxy=proxy)
    last_err: Exception | None = None
    try:
        for cand in [url, *(alt_urls or [])]:
            if cancel and cancel.is_set():
                raise InterruptedError("Download cancelled")
            try:
                resp = get_with_cookies(
                    session, cand, cookies=cookies, headers=req_headers, stream=True, timeout=timeout
                )
                with closing(resp):
                    return _save_response(resp, cand, dest_dir, filename, on_progress, cancel)
            except InterruptedError:
                raise
            except Exception as exc:
                last_err = exc
        raise last_err or OSError("No downloadable URL succeeded")
    finally:
        if hasattr(session, "close"):
            session.close()


def _save_response(
    resp, cand: str, dest_dir: Path, filename: str,
    on_progress: ProgressCallback | None, cancel: threading.Event | None,
) -> Path:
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
            ext = re.sub(r"[^a-zA-Z0-9]", "", ext).lower().replace("jpeg", "jpg")
        else:
            stem, ext = sanitize_filename(filename), _MIME_TO_EXT.get(ctype, "")
    else:
        stem, ext = _guess_name_and_ext(str(getattr(resp, "url", cand) or cand), resp_headers)

    # curl_cffi streams its own chunk sizes and warns if passed a nonzero one.
    chunk_size = None if hasattr(resp, "curl") else 128 * 1024
    downloaded = 0
    first_chunk = b""
    part_path = None
    try:
        with tempfile.NamedTemporaryFile(
            prefix=".udl-", suffix=".part", dir=dest_dir, delete=False
        ) as fp:
            part_path = Path(fp.name)
            for chunk in resp.iter_content(chunk_size=chunk_size):
                if cancel and cancel.is_set():
                    raise InterruptedError("Download cancelled")
                if not chunk:
                    continue
                if len(first_chunk) < 64:
                    first_chunk += chunk[:64 - len(first_chunk)]
                    if is_html_bytes(first_chunk):
                        raise OSError("Server returned an HTML page instead of media")
                fp.write(chunk)
                downloaded += len(chunk)
                if on_progress:
                    pct = (downloaded / total * 100.0) if total > 0 else None
                    on_progress(pct, f"{downloaded / (1024 * 1024):.1f} MB")

        if downloaded == 0:
            raise OSError("Downloaded file is empty")
        if cancel and cancel.is_set():
            raise InterruptedError("Download cancelled")

        ext = sniff_magic_ext(first_chunk) or ext or "bin"
        target = publish_file(part_path, dest_dir / f"{stem}.{ext}")
        part_path = None
        return target
    finally:
        if part_path is not None:
            part_path.unlink(missing_ok=True)


def run(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    headers: dict[str, str] = {"User-Agent": req.user_agent or DESKTOP_UA}
    if req.referer:
        headers["Referer"] = req.referer

    try:
        cookie_list = req.cookies or (load_netscape_cookies(req.cookies_file) if req.cookies_file else [])
        with download_workspace(req) as out_dir:
            path = download_file_url(
                req.url,
                out_dir,
                filename=sanitize_filename(req.title_hint) if req.title_hint else "",
                headers=headers,
                cookies=cookie_list,
                proxy=req.proxy,
                on_progress=on_progress,
                cancel=cancel,
            )
            files = finish_download([str(path)], req, out_dir, cancel)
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
