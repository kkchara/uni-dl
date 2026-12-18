"""Static webpage media sniffer fallback: scans HTML & same-origin iframes for media streams/files."""

from __future__ import annotations

import html
import re
import threading
from dataclasses import dataclass, replace
from urllib.parse import urljoin, urlparse

from ..cookies import cookies_for_url, load_netscape_cookies
from . import direct_engine, ytdlp_engine
from .base import (
    DESKTOP_UA,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    build_cookie_header,
    make_http_session,
)

_MEDIA_EXT = {
    ".m3u8": "hls",
    ".mpd": "dash",
    ".mp4": "file",
    ".m4v": "file",
    ".webm": "file",
    ".flv": "file",
    ".mov": "file",
    ".mkv": "file",
    ".gif": "file",
    ".mp3": "audio",
    ".m4a": "audio",
}
_TYPE_KIND = {
    "hls": "hls",
    "m3u8": "hls",
    "application/x-mpegurl": "hls",
    "application/vnd.apple.mpegurl": "hls",
    "dash": "dash",
    "application/dash+xml": "dash",
    "mp4": "file",
    "video/mp4": "file",
    "webm": "file",
    "video/webm": "file",
    "flv": "file",
    "video/x-flv": "file",
}

_ABS_MEDIA_RE = re.compile(
    r"""https?://[^\s"'<>()\\]+?\.(?:m3u8|mpd|mp4|m4v|webm|flv|mov|mkv|gif)(?:\?[^\s"'<>\\]*)?(?=["'\s<>\\)]|$)""",
    re.I,
)
_TAG_SRC_RE = re.compile(r"""<(?:video|audio|source)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']""", re.I)
_META_VIDEO_RE = re.compile(
    r"""<meta\b[^>]+(?:property|name)\s*=\s*["'](?:og:video(?::url|:secure_url)?|twitter:player:stream)["'][^>]+content\s*=\s*["']([^"']+)["']""",
    re.I,
)
_URL_TYPE_RE = re.compile(r'''"(?:url|src|file)"\s*:\s*"([^"]+)"\s*,\s*"type"\s*:\s*"([^"]+)"''', re.I)
_TYPE_URL_RE = re.compile(r'''"type"\s*:\s*"([^"]+)"\s*,\s*"(?:url|src|file)"\s*:\s*"([^"]+)"''', re.I)
_IFRAME_RE = re.compile(r"""<iframe\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']""", re.I)
_OG_TITLE_RE = re.compile(r"""<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)""", re.I)
_TITLE_RE = re.compile(r"<title[^>]*>([^<]+)</title>", re.I)
_AD_RE = re.compile(r"(?:^|[/._-])(?:ads?|advert|promo|preroll|pre-roll|trailer|pixel|tracker)(?:[/._-]|$)", re.I)
_DRM_RE = re.compile(r"widevine|playready|fairplay|com\.widevine|urn:uuid:edef8ba9|METHOD=SAMPLE-AES", re.I)


@dataclass
class SniffedMedia:
    url: str
    kind: str  # hls | dash | file | audio
    referer: str
    title: str = ""


def _ext_of(url: str) -> str:
    path = urlparse(url).path.lower()
    dot = path.rfind(".")
    return path[dot:] if dot > path.rfind("/") else ""


def _html_variants(text: str) -> list[str]:
    out = [text]
    unesc = html.unescape(text)
    if unesc != text:
        out.append(unesc)
    dejson = (
        unesc.replace("\\/", "/")
        .replace("\\u002F", "/")
        .replace("\\u002f", "/")
        .replace("\\u0026", "&")
        .replace("\\x2F", "/")
        .replace("\\x26", "&")
    )
    if dejson != unesc:
        out.append(dejson)
    return out


def extract_page_title(html_text: str) -> str:
    m = _OG_TITLE_RE.search(html_text) or _TITLE_RE.search(html_text)
    if not m:
        return ""
    return re.sub(r"\s+", " ", html.unescape(m.group(1))).strip()[:120]


def sniff_html_media(html_text: str, page_url: str) -> list[SniffedMedia]:
    """Pure static extractor: find candidate media URLs from HTML/JSON configs."""
    title = extract_page_title(html_text)
    found: list[SniffedMedia] = []
    seen: set[str] = set()

    def _add(raw_url: str, kind: str) -> None:
        u = (
            html.unescape(raw_url.strip())
            .replace("\\/", "/")
            .replace("\\u002F", "/")
            .replace("\\u0026", "&")
        )
        if not u or u.startswith(("data:", "blob:", "javascript:")) or "\\" in u:
            return
        full = urljoin(page_url, u)
        if not full.startswith(("http://", "https://")):
            return
        if _AD_RE.search(urlparse(full).path):
            return
        if full in seen:
            return
        seen.add(full)
        found.append(SniffedMedia(url=full, kind=kind, referer=page_url, title=title))

    for variant in _html_variants(html_text):
        for m in _META_VIDEO_RE.finditer(variant):
            kind = _MEDIA_EXT.get(_ext_of(m.group(1)), "file")
            _add(m.group(1), kind)
        for m in _URL_TYPE_RE.finditer(variant):
            kind = _TYPE_KIND.get(m.group(2).strip().lower())
            if kind:
                _add(m.group(1), kind)
        for m in _TYPE_URL_RE.finditer(variant):
            kind = _TYPE_KIND.get(m.group(1).strip().lower())
            if kind:
                _add(m.group(2), kind)
        for m in _TAG_SRC_RE.finditer(variant):
            ext_kind = _MEDIA_EXT.get(_ext_of(m.group(1)), "file")
            if m.group(0).lower().startswith("<audio"):
                ext_kind = "audio"
            _add(m.group(1), ext_kind)
        for m in _ABS_MEDIA_RE.finditer(variant):
            kind = _MEDIA_EXT.get(_ext_of(m.group(0)), "file")
            _add(m.group(0), kind)

    # Prefer streams (HLS/DASH) and full video files over audio-only
    order = {"hls": 0, "dash": 1, "file": 2, "audio": 3}
    found.sort(key=lambda item: order.get(item.kind, 9))
    return found


def _same_registrable_host(a: str, b: str) -> bool:
    ha = (urlparse(a).hostname or "").lower()
    hb = (urlparse(b).hostname or "").lower()
    if not ha or not hb:
        return False
    pa, pb = ha.split("."), hb.split(".")
    return pa[-2:] == pb[-2:]


def run(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    session = make_http_session(proxy=req.proxy)
    ua = req.user_agent or DESKTOP_UA
    headers = {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
    }
    if req.referer:
        headers["Referer"] = req.referer

    cookie_list = list(req.cookies)
    if not cookie_list and req.cookies_file:
        cookie_list = load_netscape_cookies(req.cookies_file)
    matched = cookies_for_url(cookie_list, req.url)
    if matched:
        headers["Cookie"] = build_cookie_header(matched)

    try:
        if on_progress:
            on_progress(10.0, "Sniffing webpage HTML for media...")
        resp = session.get(req.url, headers=headers, timeout=20, allow_redirects=True)
        if resp.status_code >= 400:
            return DownloadResult(ok=False, url=req.url, engine="sniff", error=f"Webpage returned HTTP {resp.status_code}")

        page_url = str(resp.url)
        ctype = (resp.headers.get("Content-Type") or "").lower()
        # If the server actually served direct media despite lacking an extension
        if ctype.startswith(("video/", "audio/", "image/")):
            sub_req = replace(req, url=page_url, engine="direct", user_agent=ua)
            res = direct_engine.run(sub_req, on_progress=on_progress, cancel=cancel)
            res.engine = "sniff->direct"
            return res

        text = resp.text[:6_000_000]
        candidates = sniff_html_media(text, page_url)

        # Follow up to 3 same-site iframes if main page had no video/stream
        if not any(c.kind in ("hls", "dash", "file") for c in candidates):
            iframes = [urljoin(page_url, html.unescape(u)) for u in _IFRAME_RE.findall(text)]
            same_site = [u for u in iframes if u.startswith("http") and _same_registrable_host(u, page_url)][:3]
            for frame_url in same_site:
                if cancel and cancel.is_set():
                    return DownloadResult(ok=False, url=req.url, engine="sniff", error="Download cancelled")
                try:
                    fr = session.get(frame_url, headers={**headers, "Referer": page_url}, timeout=15)
                    if fr.status_code < 400:
                        candidates.extend(sniff_html_media(fr.text[:3_000_000], str(fr.url)))
                except Exception:
                    continue

        if not candidates:
            if _DRM_RE.search(text):
                return DownloadResult(
                    ok=False,
                    url=req.url,
                    engine="sniff",
                    error="Page appears DRM-protected (Widevine/PlayReady/FairPlay) and cannot be downloaded",
                )
            return DownloadResult(ok=False, url=req.url, engine="sniff", error="No media URLs found in webpage HTML")

        # Try top candidates until one succeeds
        last_error = ""
        for cand in candidates[:5]:
            if cancel and cancel.is_set():
                return DownloadResult(ok=False, url=req.url, engine="sniff", error="Download cancelled")
            sub_req = replace(
                req,
                url=cand.url,
                referer=cand.referer,
                user_agent=ua,
                title_hint=req.title_hint or cand.title,
            )
            if cand.kind in ("hls", "dash"):
                res = ytdlp_engine.run(sub_req, on_progress=on_progress, cancel=cancel)
            else:
                res = direct_engine.run(sub_req, on_progress=on_progress, cancel=cancel)
            if res.ok:
                res.url = req.url
                res.engine = f"sniff->{res.engine}"
                return res
            last_error = res.error

        return DownloadResult(ok=False, url=req.url, engine="sniff", error=last_error or "Sniffed media failed to download")
    except Exception as exc:
        return DownloadResult(ok=False, url=req.url, engine="sniff", error=str(exc))
