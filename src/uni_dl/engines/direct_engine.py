"""Direct HTTP media file downloader with magic-byte extension detection."""

from __future__ import annotations

import re
import threading
import time
from contextlib import closing, contextmanager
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
    make_http_session,
    parse_content_disposition_filename,
    publish_file,
    sanitize_filename,
    verify_media,
)
from .integrity import text_response
from .transfer import discard_transfer, receive, transfer_progress

FILE_EXTS = frozenset({
    ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".iso", ".dmg",
    ".exe", ".msi", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
})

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
    "image/svg+xml": "svg",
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


def _guess_name_and_ext(url: str, headers: dict[str, str], title_hint: str = "", filename: str = "") -> tuple[str, str]:
    cd_name = filename or parse_content_disposition_filename(headers.get("content-disposition") or "")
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
    transfer_id: str = "",
    checkpoint_dir: Path | None = None,
    expect_media: bool = False,
) -> Path:
    """Download a single HTTP media URL (with optional fallback alt_urls) into dest_dir."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    req_headers = {"User-Agent": DESKTOP_UA, "Accept-Encoding": "identity"}
    if headers:
        req_headers.update({k: v for k, v in headers.items() if v})

    @contextmanager
    def fetch(cand, extra):
        # Sessions are scoped to one stream, including its redirects.
        session = make_http_session(proxy=proxy)
        try:
            resp = get_with_cookies(
                session, cand, cookies=cookies, headers={**req_headers, **extra}, stream=True, timeout=timeout
            )
            with closing(resp):
                yield resp
        finally:
            if hasattr(session, "close"):
                session.close()

    last_err: Exception | None = None
    for cand in [url, *(alt_urls or [])]:
        try:
            # Keep byte ranges in the permanent download directory across pauses,
            # even when the final name will be resolved in a private workspace.
            folder = checkpoint_dir if transfer_id and checkpoint_dir else dest_dir
            with receive(fetch, cand, folder, transfer_id, on_progress, cancel) as (part, final_url, info, head):
                original = Path(unquote(urlparse(url).path))
                if original.suffix.lower() in FILE_EXTS and not filename:
                    # The server may suggest a name, never a new executable suffix.
                    suggested = parse_content_disposition_filename(info.get("content-disposition", ""))
                    base = Path(suggested.replace("\\", "/")).stem if suggested else original.stem
                    stem = sanitize_filename(re.sub(r"[\u202a-\u202e\u2066-\u2069]", "", base))
                    ext = original.suffix[1:].lower()
                else:
                    stem, ext = _guess_name_and_ext(final_url, info, filename=filename)
                    if original.suffix.lower() in DIRECT_MEDIA_EXTS and f".{ext}" not in DIRECT_MEDIA_EXTS:
                        ext = original.suffix[1:].lower()
                    ext = verify_media(part, ext, head)
                    if expect_media and text_response(head):
                        if not re.search(rb"<svg(?:\s|>)", head, re.I):
                            raise ValueError("服务器返回纯文本，未获取到媒体文件")
                        ext = "svg"
                if cancel and cancel.is_set():
                    raise InterruptedError("Download cancelled")
                return publish_file(part, dest_dir / f"{stem}.{ext}")
        except InterruptedError:
            raise
        except Exception as exc:
            last_err = exc
    raise last_err or OSError("No downloadable URL succeeded")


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
                filename=sanitize_filename(req.title_hint) if req.title_hint and req.media_hint != "file" else "",
                headers=headers,
                cookies=cookie_list,
                proxy=req.proxy,
                on_progress=on_progress,
                cancel=cancel,
                transfer_id=req.transfer_id if not req.as_gif and not req.audio_only else "",
                checkpoint_dir=Path(req.output_dir),
                expect_media=req.media_hint in {"image", "video", "audio", "ugoira"},
            )
            files = finish_download([str(path)], req, out_dir, cancel, verified=True)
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
