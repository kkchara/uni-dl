"""Multi-layer download router with domain specialization and automatic fallback chain."""

from __future__ import annotations

import re
import threading
from dataclasses import replace
from urllib.parse import urlparse

from .cookies import remove_temp_cookie_file, write_netscape_cookies
from .engines.base import DownloadRequest, DownloadResult, ProgressCallback

VALID_ENGINES = ("auto", "ytdlp", "gallery", "cn", "direct", "sniff")

_DIRECT_EXTS = {
    ".mp4", ".m4v", ".webm", ".mkv", ".mov", ".flv", ".avi",
    ".gif", ".jpg", ".jpeg", ".png", ".webp", ".avif", ".heic", ".bmp",
    ".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac",
}
_CN_DOUYIN_RE = re.compile(r"(?:^|\.)(?:ies)?douyin\.com$", re.I)
_CN_XHS_RE = re.compile(r"(?:^|\.)(?:xiaohongshu\.com|rednote\.com|xhslink\.(?:com|cn))$", re.I)
_CN_KUAISHOU_RE = re.compile(r"(?:^|\.)(?:kuaishou\.com|kuaishouapp\.com|gifshow\.com|chenzhongtech\.com)$", re.I)

# Platforms where gallery-dl (+ embedded ytdl) is the superior primary engine
GALLERY_FIRST_DOMAINS = (
    "x.com",
    "twitter.com",
    "fxtwitter.com",
    "vxtwitter.com",
    "pixiv.net",
    "weibo.com",
    "weibo.cn",
    "instagram.com",
    "reddit.com",
    "redd.it",
    "imgur.com",
    "danbooru.donmai.us",
    "gelbooru.com",
    "yande.re",
    "konachan.com",
    "konachan.net",
    "zerochan.net",
    "deviantart.com",
    "artstation.com",
    "tumblr.com",
    "pinterest.com",
    "pin.it",
    "flickr.com",
    "lofter.com",
    "huaban.com",
    "bsky.app",
    "threads.net",
    "threads.com",
    "giphy.com",
    "tenor.com",
    "unsplash.com",
    "500px.com",
    "kemono.su",
    "kemono.party",
    "coomer.su",
    "rule34.xxx",
    "e-hentai.org",
    "exhentai.org",
    "nhentai.net",
    "sankakucomplex.com",
)

# Video-heavy social sites that should use yt-dlp first when audio-only or explicit resolution cap is requested
VIDEO_OPTION_SENSITIVE_DOMAINS = (
    "x.com",
    "twitter.com",
    "instagram.com",
    "reddit.com",
    "redd.it",
    "weibo.com",
    "weibo.cn",
)

# Video/audio/live platforms where yt-dlp is the clear primary engine
VIDEO_FIRST_DOMAINS = (
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "bilibili.com",
    "b23.tv",
    "bili2233.cn",
    "tiktok.com",
    "vm.tiktok.com",
    "vt.tiktok.com",
    "twitch.tv",
    "vimeo.com",
    "dailymotion.com",
    "nicovideo.jp",
    "soundcloud.com",
    "facebook.com",
    "fb.watch",
    "huya.com",
    "douyu.com",
    "acfun.cn",
    "ixigua.com",
    "ted.com",
    "kick.com",
    "rumble.com",
    "odysee.com",
    "bandcamp.com",
)

_STREAM_EXTS = (".m3u8", ".mpd")


def _host_matches(host: str, domains: tuple[str, ...]) -> bool:
    host = host.lower().strip(".")
    return any(host == d or host.endswith("." + d) for d in domains)


def _is_direct_url(path_low: str) -> bool:
    dot = path_low.rfind(".")
    return dot > path_low.rfind("/") and path_low[dot:] in _DIRECT_EXTS


def plan_route(req: DownloadRequest) -> list[str]:
    """Decide ordered engine chain for a request (primary engine + automatic fallbacks)."""
    forced = (req.engine or "auto").strip().lower()
    if forced != "auto":
        if forced not in VALID_ENGINES:
            raise ValueError(f"Unknown engine '{forced}'. Choose from: {', '.join(VALID_ENGINES)}")
        return [forced]

    url = req.url.strip()
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    path_low = parsed.path.lower()

    # A Ugoira must be reconstructed from the animation archive. A generic
    # fallback may otherwise report a successful download of the poster.
    if req.media_hint == "ugoira":
        return ["gallery"]

    # 1. Explicit stream manifests -> yt-dlp
    if any(path_low.endswith(ext) for ext in _STREAM_EXTS):
        return ["ytdlp"]

    # 2. Direct media file or browser right-click on direct image/audio
    if req.media_hint in ("image", "audio") or _is_direct_url(path_low):
        return ["direct"]

    # 3. Chinese social platforms (Douyin, Xiaohongshu, Kuaishou)
    if _CN_XHS_RE.search(host):
        return ["cn", "ytdlp", "gallery"] if req.audio_only else ["cn", "gallery", "ytdlp"]
    if _CN_DOUYIN_RE.search(host) or _CN_KUAISHOU_RE.search(host):
        return ["cn", "ytdlp", "gallery"]

    # 4. TikTok photo mode -> gallery-dl + yt-dlp fallback
    if _host_matches(host, ("tiktok.com",)) and "/photo/" in path_low:
        return ["ytdlp", "gallery"] if req.audio_only else ["gallery", "ytdlp"]

    # 5. Gallery / mixed social platforms
    if _host_matches(host, GALLERY_FIRST_DOMAINS):
        if req.audio_only or (
            req.quality and req.quality.lower() != "best" and _host_matches(host, VIDEO_OPTION_SENSITIVE_DOMAINS)
        ):
            return ["ytdlp", "gallery"]
        return ["gallery", "ytdlp"]

    # 6. Dedicated video / audio / livestream platforms
    if _host_matches(host, VIDEO_FIRST_DOMAINS):
        if _host_matches(host, ("facebook.com",)) and not req.audio_only:
            return ["ytdlp", "gallery"]
        return ["ytdlp"]

    # 7. Unknown / generic website: full universal cascade
    return ["ytdlp", "gallery", "sniff"]


def _dispatch_engine(
    engine_name: str,
    req: DownloadRequest,
    on_progress: ProgressCallback | None,
    cancel: threading.Event | None,
) -> DownloadResult:
    if engine_name == "ytdlp":
        from .engines import ytdlp_engine

        return ytdlp_engine.run(req, on_progress=on_progress, cancel=cancel)
    if engine_name == "gallery":
        from .engines import gallery_engine

        return gallery_engine.run(req, on_progress=on_progress, cancel=cancel)
    if engine_name == "cn":
        from .engines import cn_social

        return cn_social.run(req, on_progress=on_progress, cancel=cancel)
    if engine_name == "direct":
        from .engines import direct_engine

        return direct_engine.run(req, on_progress=on_progress, cancel=cancel)
    if engine_name == "sniff":
        from .engines import sniff_engine

        return sniff_engine.run(req, on_progress=on_progress, cancel=cancel)
    return DownloadResult(ok=False, url=req.url, engine=engine_name, error=f"Unsupported engine: {engine_name}")


def execute(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    """Run the planned routing chain, automatically materializing browser cookies and falling back on failure."""
    chain = plan_route(req)
    temp_cookie_path = None
    effective_req = req

    attempted: list[str] = []
    errors: list[str] = []
    try:
        for idx, eng in enumerate(chain):
            if cancel and cancel.is_set():
                return DownloadResult(
                    ok=False,
                    url=req.url,
                    engine=eng,
                    error="Download cancelled",
                    attempted=attempted,
                )
            attempted.append(eng)
            if on_progress:
                step_note = f"Routing -> {eng}" if idx == 0 else f"Fallback -> {eng}"
                on_progress(0.0, step_note)
            # Direct and CN downloads can keep browser cookies in memory. Sniff may
            # dispatch yt-dlp for a manifest and therefore also needs a cookie jar.
            needs_jar = eng in ("ytdlp", "sniff") or (eng == "gallery" and req.media_hint != "ugoira")
            if needs_jar and req.cookies and not effective_req.cookies_file:
                temp_cookie_path = write_netscape_cookies(req.cookies)
                if temp_cookie_path is not None:
                    effective_req = replace(req, cookies_file=str(temp_cookie_path))
            res = _dispatch_engine(eng, effective_req, on_progress=on_progress, cancel=cancel)
            res.attempted = list(attempted)
            if res.ok:
                return res
            errors.append(f"[{eng}] {res.error}")
            if cancel and cancel.is_set():
                break

        return DownloadResult(
            ok=False,
            url=req.url,
            engine=chain[-1],
            error=" | ".join(errors) if errors else "All engines failed",
            attempted=attempted,
        )
    finally:
        remove_temp_cookie_file(temp_cookie_path)
