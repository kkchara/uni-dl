"""Custom zero-watermark extractors for Douyin, Xiaohongshu (RedNote), and Kuaishou."""

from __future__ import annotations

import json
import re
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from ..cookies import cookies_for_url, load_netscape_cookies
from .base import (
    ANDROID_UA,
    DESKTOP_UA,
    MOBILE_UA,
    DownloadRequest,
    DownloadResult,
    ProgressCallback,
    build_cookie_header,
    ensure_output_dir,
    make_http_session,
    maybe_convert_videos_to_gif,
    maybe_extract_audio,
    probe_mp4_header,
    sanitize_filename,
)
from .direct_engine import download_file_url

_DOUYIN_RE = re.compile(
    r"https?://(?:"
    r"v\.douyin\.com/[\w-]+|"
    r"(?:www\.|m\.)?(?:ies)?douyin\.com/(?:share/)?(?:video|note|slides)/(?P<path_id>\d+)(?=[/?#]|$)|"
    r"(?:www\.)?douyin\.com/[^?#]*\?(?:[^#]*&)?modal_id=(?P<modal>\d+)(?=[&#]|$)|"
    r"(?:www\.|m\.)?(?:ies)?douyin\.com/(?:share/)?user/[^/?#]+/?\?(?:[^#]*&)?(?:aweme|modal)_id=(?P<work>\d+)(?=[&#]|$)"
    r")",
    re.I,
)
_XHS_RE = re.compile(
    r"https?://(?:"
    r"(?:www\.)?xhslink\.(?:com|cn)/(?:[a-z]/)?[\w-]+|"
    r"(?:www\.)?(?:xiaohongshu|rednote)\.com/(?:explore|discovery/item|user/profile/[\da-f]+)/(?P<id>[\da-f]{24})"
    r")",
    re.I,
)
_KUAISHOU_RE = re.compile(
    r"https?://(?:"
    r"(?:v\.kuaishou\.com|v\.kuaishouapp\.com)/[\w-]+|"
    r"(?:www\.)?kuaishou\.com/(?:f/[\w-]+|short-video/\w+)|"
    r"(?:v\.m\.chenzhongtech\.com|m\.gifshow\.com|c\.kuaishou\.com|v\.m\.kuaishou\.com)/fw/photo/\w+"
    r")",
    re.I,
)


@dataclass
class MediaItem:
    url: str
    ext: str = ""
    alt_urls: list[str] = field(default_factory=list)
    headers: dict[str, str] = field(default_factory=dict)
    kind: str = "video"  # video | image | live | audio


@dataclass
class ExtractedPost:
    platform: str
    post_id: str
    title: str
    items: list[MediaItem] = field(default_factory=list)


def detect_cn_platform(url: str) -> str | None:
    if _DOUYIN_RE.match(url):
        return "douyin"
    if _XHS_RE.match(url):
        return "xiaohongshu"
    if _KUAISHOU_RE.match(url):
        return "kuaishou"
    return None


def _extract_json_assignment(html_text: str, marker_pattern: str, fix_undefined: bool = False) -> dict[str, Any]:
    """Decode a JSON object assigned to a JS global like `window._ROUTER_DATA = {...}`."""
    m = re.search(marker_pattern, html_text)
    if not m:
        return {}
    start = m.end()
    while start < len(html_text) and html_text[start] in " \t\r\n":
        start += 1
    if start >= len(html_text) or html_text[start] != "{":
        return {}
    raw = html_text[start:]
    if fix_undefined:
        # Xiaohongshu's __INITIAL_STATE__ contains bare `undefined` values
        raw = re.sub(r":\s*undefined\b", ":null", raw)
        raw = re.sub(r"\[\s*undefined\b", "[null", raw)
        raw = re.sub(r",\s*undefined\b", ",null", raw)
    dec = json.JSONDecoder()
    try:
        obj, _ = dec.raw_decode(raw)
        return obj if isinstance(obj, dict) else {}
    except ValueError:
        return {}


def _guess_img_ext(url: str, default: str = "jpg") -> str:
    m = re.search(r"\.(jpe?g|png|webp|gif|heic|avif)(?:[?#~]|$)", url or "", re.I)
    if m:
        ext = m.group(1).lower()
        return "jpg" if ext == "jpeg" else ext
    return default


def _request_cookies(req: DownloadRequest, url: str) -> dict[str, str]:
    cookie_list = list(req.cookies)
    if not cookie_list and req.cookies_file:
        cookie_list = load_netscape_cookies(req.cookies_file)
    return cookies_for_url(cookie_list, url)


# ---------------------------------------------------------------------------
# Douyin
# ---------------------------------------------------------------------------

def _douyin_work_id(url: str) -> str | None:
    m = _DOUYIN_RE.match(url)
    if not m:
        return None
    return m.group("path_id") or m.group("modal") or m.group("work")


def parse_douyin_router_data(html_text: str, aweme_id: str) -> dict[str, Any] | None:
    """Pure parser for Douyin mobile share page `window._ROUTER_DATA`."""
    data = _extract_json_assignment(html_text, r"window\._ROUTER_DATA\s*=")
    loader = data.get("loaderData")
    if not isinstance(loader, dict):
        return None
    video_res = None
    for val in loader.values():
        if isinstance(val, dict) and isinstance(val.get("videoInfoRes"), dict):
            video_res = val["videoInfoRes"]
            break
    if not video_res:
        return None
    items = video_res.get("item_list") or []
    for item in items:
        if isinstance(item, dict) and str(item.get("aweme_id")) == str(aweme_id):
            return item
    if items and isinstance(items[0], dict):
        return items[0]
    return None


def _extract_douyin(req: DownloadRequest) -> ExtractedPost:
    headers = {"User-Agent": MOBILE_UA, "Referer": "https://www.douyin.com/"}
    session = make_http_session(proxy=req.proxy)
    session.cookies.set("gfkadpd", "1243,16720", domain=".iesdouyin.com")
    for k, v in _request_cookies(req, req.url).items():
        session.cookies.set(k, v)

    aweme_id = _douyin_work_id(req.url)
    page_html = ""
    if not aweme_id:
        resp = session.get(req.url, headers=headers, timeout=20, allow_redirects=True)
        final_url = str(resp.url)
        page_html = resp.text
        aweme_id = _douyin_work_id(final_url)
        if not aweme_id:
            m = re.search(r"/(?:video|note|slides)/(\d+)", final_url)
            aweme_id = m.group(1) if m else None
        if not aweme_id:
            raise RuntimeError("Could not extract Douyin aweme_id from link")

    item: dict[str, Any] | None = None
    for attempt in range(5):
        if page_html:
            if "验证码中间页" in page_html[:3000]:
                raise RuntimeError("Douyin requested captcha verification; try again later or pass browser cookies")
            item = parse_douyin_router_data(page_html, aweme_id)
            page_html = ""
            if item:
                break
        if attempt > 0:
            time.sleep(0.5)
        share_url = f"https://www.iesdouyin.com/share/video/{aweme_id}/"
        resp = session.get(share_url, headers=headers, timeout=20, allow_redirects=True)
        page_html = resp.text

    if not item:
        raise RuntimeError("Douyin share page returned no video/note payload (deleted, private, or rate-limited)")

    title = " ".join((item.get("desc") or "").split()) or f"douyin_{aweme_id}"
    post = ExtractedPost(platform="douyin", post_id=aweme_id, title=title)

    # Gallery / note post
    images = item.get("images") or []
    if images:
        if req.audio_only:
            music_urls = [
                u for u in (((item.get("music") or {}).get("play_url") or {}).get("url_list") or [])
                if isinstance(u, str) and u.startswith("http")
            ]
            if music_urls:
                murl = music_urls[0]
                post.items.append(
                    MediaItem(
                        url=murl,
                        ext="mp3" if ".mp3" in murl else "m4a",
                        alt_urls=music_urls[1:],
                        headers=headers,
                        kind="audio",
                    )
                )
                return post
            for img in images:
                if not isinstance(img, dict):
                    continue
                live_urls = ((img.get("video") or {}).get("play_addr") or {}).get("url_list") or []
                if live_urls and isinstance(live_urls[0], str):
                    post.items.append(
                        MediaItem(url=live_urls[0].replace("/playwm/", "/play/"), ext="mp4", headers=headers, kind="live")
                    )
            if not post.items:
                raise RuntimeError("该抖音图文作品没有背景音乐或可提取的音频")
            return post

        for img in images:
            if not isinstance(img, dict):
                continue
            urls = [u for u in (img.get("url_list") or []) if isinstance(u, str) and u.startswith("http")]
            if not urls:
                continue
            jpegs = [u for u in urls if _guess_img_ext(u) == "jpg"]
            primary = (jpegs or urls)[-1]
            post.items.append(
                MediaItem(
                    url=primary,
                    ext=_guess_img_ext(primary),
                    alt_urls=[u for u in urls if u != primary],
                    headers=headers,
                    kind="image",
                )
            )
            live_urls = ((img.get("video") or {}).get("play_addr") or {}).get("url_list") or []
            if live_urls and isinstance(live_urls[0], str):
                post.items.append(
                    MediaItem(
                        url=live_urls[0].replace("/playwm/", "/play/"),
                        ext="mp4",
                        headers=headers,
                        kind="live",
                    )
                )
        return post

    # Video post: build watermark-free play endpoint & pick best resolution
    # When audio_only=True, prefer a fast smaller ratio (540p/720p) and let FFmpeg extract the full soundtrack (voice + BGM),
    # because Douyin's item.music.play_url often omits creator voiceover or is empty.
    video = item.get("video") or {}
    play_addr = video.get("play_addr") or {}
    uri = play_addr.get("uri")
    if uri:
        if req.audio_only:
            cands = [
                f"https://aweme.snssdk.com/aweme/v1/play/?video_id={uri}&ratio={r}&line=0"
                for r in ("540p", "720p", "default")
            ]
            post.items.append(MediaItem(url=cands[0], ext="mp4", alt_urls=cands[1:], headers=headers, kind="video"))
            return post
        ratios = ("default", "1080p", "720p")
        best_url = f"https://aweme.snssdk.com/aweme/v1/play/?video_id={uri}&ratio=default&line=0"
        best_score = (-1, -1)
        alt_urls: list[str] = []
        for ratio in ratios:
            cand = f"https://aweme.snssdk.com/aweme/v1/play/?video_id={uri}&ratio={ratio}&line=0"
            alt_urls.append(cand)
            try:
                probe = session.get(cand, headers={**headers, "Range": "bytes=0-65535"}, timeout=8, allow_redirects=True)
                if probe.status_code in (200, 206) and probe.content:
                    w, h, _ = probe_mp4_header(probe.content)
                    short_side = min(w, h) if (w and h) else 0
                    cr = probe.headers.get("Content-Range", "")
                    m_sz = re.search(r"/(\d+)$", cr)
                    sz = int(m_sz.group(1)) if m_sz else len(probe.content)
                    score = (short_side, sz)
                    if score > best_score:
                        best_score = score
                        best_url = cand
            except Exception:
                continue
        post.items.append(
            MediaItem(
                url=best_url,
                ext="mp4",
                alt_urls=[u for u in alt_urls if u != best_url],
                headers=headers,
                kind="video",
            )
        )
    else:
        urls = [u for u in (play_addr.get("url_list") or []) if isinstance(u, str) and u.startswith("http")]
        if not urls:
            if req.audio_only:
                music_urls = [
                    u for u in (((item.get("music") or {}).get("play_url") or {}).get("url_list") or [])
                    if isinstance(u, str) and u.startswith("http")
                ]
                if music_urls:
                    murl = music_urls[0]
                    post.items.append(
                        MediaItem(url=murl, ext="mp3" if ".mp3" in murl else "m4a", alt_urls=music_urls[1:], headers=headers, kind="audio")
                    )
                    return post
            raise RuntimeError("No video stream URL found in Douyin item")
        clean_urls = [u.replace("/playwm/", "/play/") for u in urls]
        post.items.append(MediaItem(url=clean_urls[0], ext="mp4", alt_urls=clean_urls[1:], headers=headers, kind="video"))
    return post


# ---------------------------------------------------------------------------
# Xiaohongshu (RedNote)
# ---------------------------------------------------------------------------

def parse_xhs_initial_state(html_text: str, note_id: str) -> dict[str, Any] | None:
    """Pure parser for Xiaohongshu `window.__INITIAL_STATE__`."""
    state = _extract_json_assignment(html_text, r"window\.__INITIAL_STATE__\s*=", fix_undefined=True)
    detail_map = (state.get("note") or {}).get("noteDetailMap") or {}
    if not isinstance(detail_map, dict):
        return None
    entry = detail_map.get(note_id)
    if isinstance(entry, dict) and isinstance(entry.get("note"), dict):
        return entry["note"]
    for val in detail_map.values():
        if isinstance(val, dict) and isinstance(val.get("note"), dict) and val["note"]:
            return val["note"]
    return None


def _extract_xiaohongshu(req: DownloadRequest) -> ExtractedPost:
    headers = {"User-Agent": req.user_agent or DESKTOP_UA, "Referer": "https://www.xiaohongshu.com/"}
    session = make_http_session(proxy=req.proxy)
    url = req.url
    matched_cookies = _request_cookies(req, url)
    if matched_cookies:
        headers["Cookie"] = build_cookie_header(matched_cookies)

    m = _XHS_RE.match(url)
    note_id = m.group("id") if m else None
    if not note_id:
        resp = session.get(url, headers=headers, timeout=20, allow_redirects=True)
        url = str(resp.url)
        m2 = re.search(r"/(?:explore|discovery/item|user/profile/[\da-f]+)/([\da-f]{24})", url, re.I)
        if not m2:
            raise RuntimeError("Could not resolve Xiaohongshu note ID from shortlink")
        note_id = m2.group(1)
        html_text = resp.text
    else:
        resp = session.get(url, headers=headers, timeout=20, allow_redirects=True)
        html_text = resp.text

    note = parse_xhs_initial_state(html_text, note_id)
    if not note:
        raise RuntimeError(
            "Xiaohongshu returned no note data (ensure share link includes xsec_token or pass browser cookies)"
        )

    title = " ".join((note.get("title") or note.get("desc") or "").split())[:100] or f"xhs_{note_id}"
    post = ExtractedPost(platform="xiaohongshu", post_id=note_id, title=title)

    if note.get("type") == "video":
        streams_dict = ((note.get("video") or {}).get("media") or {}).get("stream") or {}
        best_stream: dict[str, Any] | None = None
        best_score = (-1, -1)
        for codec in ("h264", "h265", "av1"):
            for st in streams_dict.get(codec) or []:
                if not isinstance(st, dict):
                    continue
                master = st.get("masterUrl")
                if not master:
                    continue
                w = int(st.get("width") or 0)
                h = int(st.get("height") or 0)
                br = int(st.get("avgBitrate") or 0)
                score = (min(w, h) if (w and h) else 0, br)
                if score > best_score:
                    best_score = score
                    best_stream = st
        if best_stream:
            backups = [u for u in (best_stream.get("backupUrls") or []) if isinstance(u, str) and u.startswith("http")]
            post.items.append(
                MediaItem(
                    url=best_stream["masterUrl"],
                    ext="mp4",
                    alt_urls=backups,
                    headers=headers,
                    kind="video",
                )
            )
            return post

    # Image / LivePhoto gallery
    for img in note.get("imageList") or []:
        if not isinstance(img, dict):
            continue
        if not req.audio_only:
            shown = img.get("urlDefault") or img.get("url")
            if not shown:
                info_list = img.get("infoList") or []
                shown = next((x.get("url") for x in info_list if isinstance(x, dict) and x.get("url")), None)
            if shown:
                # Derive original watermark-free CDN key from path segments
                parts = shown.split("?")[0].split("/")
                token = "/".join(parts[5:]).split("!")[0] if len(parts) > 5 else ""
                if token:
                    cand_urls = [
                        f"https://sns-img-bd.xhscdn.com/{token}?imageView2/format/jpg",
                        f"https://ci.xiaohongshu.com/{token}?imageView2/format/jpg",
                        f"https://sns-img-bd.xhscdn.com/{token}",
                        shown,
                    ]
                else:
                    cand_urls = [shown]
                post.items.append(
                    MediaItem(
                        url=cand_urls[0],
                        ext="jpg" if token else _guess_img_ext(shown, "webp"),
                        alt_urls=cand_urls[1:],
                        headers=headers,
                        kind="image",
                    )
                )
        if img.get("livePhoto"):
            stream = img.get("stream") or {}
            live_url = None
            for codec in ("h264", "h265"):
                for st in stream.get(codec) or []:
                    if isinstance(st, dict) and st.get("masterUrl"):
                        live_url = st["masterUrl"]
                        break
                if live_url:
                    break
            if live_url:
                post.items.append(MediaItem(url=live_url, ext="mp4", headers=headers, kind="live"))

    if not post.items:
        if req.audio_only:
            raise RuntimeError("该小红书图文笔记没有音频轨道")
        raise RuntimeError("No downloadable images or videos found in Xiaohongshu note")
    return post


# ---------------------------------------------------------------------------
# Kuaishou
# ---------------------------------------------------------------------------

def parse_kuaishou_apollo_state(html_text: str, photo_id: str) -> tuple[dict[str, Any] | None, str]:
    """Pure parser for Kuaishou desktop `window.__APOLLO_STATE__`."""
    state = _extract_json_assignment(html_text, r"window\.__APOLLO_STATE__\s*=")
    client = state.get("defaultClient")
    if not isinstance(client, dict):
        return None, ""
    photo = client.get(f"VisionVideoDetailPhoto:{photo_id}") or next(
        (v for k, v in client.items() if k.startswith("VisionVideoDetailPhoto:") and isinstance(v, dict)),
        None,
    )
    if not photo:
        return None, ""
    caption = " ".join((photo.get("caption") or "").split())
    return photo, caption


def parse_kuaishou_mobile_state(html_text: str) -> dict[str, Any] | None:
    """Pure parser for Kuaishou mobile share `window.INIT_STATE`."""
    state = _extract_json_assignment(html_text, r"window\.INIT_STATE\s*=")
    for val in state.values():
        if isinstance(val, dict) and isinstance(val.get("photo"), dict) and val["photo"].get("photoId"):
            return val["photo"]
    return None


def _extract_kuaishou(req: DownloadRequest) -> ExtractedPost:
    desktop_headers = {"User-Agent": DESKTOP_UA, "Referer": "https://www.kuaishou.com/"}
    mobile_headers = {"User-Agent": ANDROID_UA, "Referer": "https://m.gifshow.com/"}
    session = make_http_session(proxy=req.proxy)

    page_url = req.url
    if "/short-video/" not in page_url:
        resp = session.get(page_url, headers=desktop_headers, timeout=20, allow_redirects=True)
        page_url = str(resp.url)
    m = re.search(r"/(?:short-video|photo)/(\w+)|[?&]photoId=(\w+)", page_url)
    photo_id = (m.group(1) or m.group(2)) if m else None
    if not photo_id:
        raise RuntimeError("Could not extract Kuaishou photo ID")

    # Try desktop page first
    desktop_url = f"https://www.kuaishou.com/short-video/{photo_id}"
    try:
        resp = session.get(desktop_url, headers=desktop_headers, timeout=20)
        photo, caption = parse_kuaishou_apollo_state(resp.text, photo_id)
    except Exception:
        photo, caption = None, ""

    if photo:
        best_url = ""
        best_score = (-1, -1)
        resources = ((photo.get("videoResource") or {}).get("json")) or {}
        for codec in ("h264", "hevc"):
            for adapt in (resources.get(codec) or {}).get("adaptationSet") or []:
                for rep in adapt.get("representation") or []:
                    u = rep.get("url")
                    if not u:
                        continue
                    score = (min(int(rep.get("width") or 0), int(rep.get("height") or 0)), int(rep.get("avgBitrate") or 0))
                    if score > best_score:
                        best_score = score
                        best_url = u
        if not best_url:
            best_url = photo.get("photoUrl") or photo.get("photoH265Url") or ""
        if best_url:
            return ExtractedPost(
                platform="kuaishou",
                post_id=photo_id,
                title=caption or f"kuaishou_{photo_id}",
                items=[MediaItem(url=best_url, ext="mp4", headers=desktop_headers, kind="video")],
            )

    # Fallback to mobile share page (handles videos + atlas photo galleries)
    mob_resp = session.get(f"https://m.gifshow.com/fw/photo/{photo_id}", headers=mobile_headers, timeout=20)
    mphoto = parse_kuaishou_mobile_state(mob_resp.text)
    if not mphoto:
        raise RuntimeError("Kuaishou mobile page returned no media data")

    title = " ".join((mphoto.get("caption") or "").split()) or f"kuaishou_{photo_id}"
    post = ExtractedPost(platform="kuaishou", post_id=photo_id, title=title)

    # Check atlas (image gallery)
    atlas = (
        (mphoto.get("ext_params") or {}).get("atlas")
        or (mphoto.get("extParams") or {}).get("atlas")
        or mphoto.get("atlas")
        or {}
    )
    if isinstance(atlas, dict) and atlas.get("list"):
        cdns = []
        if isinstance(atlas.get("cdn"), str) and atlas["cdn"]:
            cdns.append(atlas["cdn"].strip("/"))
        for entry in atlas.get("cdnList") or []:
            if isinstance(entry, dict) and isinstance(entry.get("cdn"), str):
                cdns.append(entry["cdn"].strip("/"))
        cdns = list(dict.fromkeys(cdns)) or ["p2.a.yximgs.com"]
        if req.audio_only:
            music = atlas.get("music")
            if isinstance(music, str) and music:
                murl = music if music.startswith("http") else f"https://{cdns[0]}/{music.lstrip('/')}"
                post.items.append(MediaItem(url=murl, ext="mp3" if ".mp3" in murl else "m4a", headers=mobile_headers, kind="audio"))
                return post
            raise RuntimeError("该快手图集没有背景音乐")
        for path in atlas.get("list") or []:
            if not isinstance(path, str) or not path:
                continue
            urls = [path] if path.startswith("http") else [f"https://{c}/{path.lstrip('/')}" for c in cdns]
            post.items.append(
                MediaItem(
                    url=urls[0],
                    ext=_guess_img_ext(urls[0]),
                    alt_urls=urls[1:],
                    headers=mobile_headers,
                    kind="image",
                )
            )
        if post.items:
            return post

    # Mobile video manifest
    best_url = ""
    best_score = (-1, -1)
    for adapt in (mphoto.get("manifest") or {}).get("adaptationSet") or []:
        for rep in adapt.get("representation") or []:
            u = rep.get("url")
            if not u:
                continue
            score = (min(int(rep.get("width") or 0), int(rep.get("height") or 0)), int(rep.get("avgBitrate") or 0))
            if score > best_score:
                best_score = score
                best_url = u
    if not best_url:
        main_urls = mphoto.get("mainMvUrls") or []
        if main_urls and isinstance(main_urls[0], dict):
            best_url = main_urls[0].get("url") or ""
    if not best_url:
        raise RuntimeError("No video or atlas image stream found for Kuaishou link")

    post.items.append(MediaItem(url=best_url, ext="mp4", headers=mobile_headers, kind="video"))
    return post


# ---------------------------------------------------------------------------
# Engine entry point
# ---------------------------------------------------------------------------

def run(
    req: DownloadRequest,
    on_progress: ProgressCallback | None = None,
    cancel: threading.Event | None = None,
) -> DownloadResult:
    platform = detect_cn_platform(req.url)
    if not platform:
        return DownloadResult(ok=False, url=req.url, engine="cn", error="URL is not a supported CN social platform")

    try:
        if on_progress:
            on_progress(5.0, f"Parsing {platform} link...")
        if platform == "douyin":
            post = _extract_douyin(req)
        elif platform == "xiaohongshu":
            post = _extract_xiaohongshu(req)
        else:
            post = _extract_kuaishou(req)

        out_root = ensure_output_dir(req.output_dir)
        safe_title = sanitize_filename(post.title, max_len=80, fallback=f"{platform}_{post.post_id}")
        multi = len(post.items) > 1
        dest_dir = (out_root / f"{safe_title} [{post.post_id}]") if multi else out_root

        saved: list[str] = []
        total = len(post.items)
        width = max(2, len(str(total)))

        for idx, item in enumerate(post.items, 1):
            if cancel and cancel.is_set():
                raise InterruptedError("Download cancelled")
            if multi:
                tag = "_live" if item.kind == "live" else ""
                fname = f"{safe_title[:40]}_{idx:0{width}d}{tag}.{item.ext or 'bin'}"
            else:
                fname = f"{safe_title} [{post.post_id}].{item.ext or 'mp4'}"

            def _item_progress(pct: float | None, msg: str, i: int = idx) -> None:
                if on_progress:
                    overall = ((i - 1) + (pct / 100.0 if pct is not None else 0.5)) / total * 100.0
                    on_progress(overall, f"[{i}/{total}] {msg}")

            path = download_file_url(
                item.url,
                dest_dir,
                filename=fname,
                headers=item.headers,
                proxy=req.proxy,
                on_progress=_item_progress,
                cancel=cancel,
                alt_urls=item.alt_urls,
            )
            saved.append(str(path))

        if req.audio_only and on_progress:
            on_progress(95.0, "Extracting MP3 audio via FFmpeg...")
        saved = maybe_extract_audio(saved, req)
        saved = maybe_convert_videos_to_gif(saved, req)
        return DownloadResult(
            ok=True,
            url=req.url,
            engine="cn",
            files=saved,
            title=post.title,
            message=f"Downloaded {len(saved)} file(s) from {platform}",
        )
    except Exception as exc:
        return DownloadResult(ok=False, url=req.url, engine="cn", error=str(exc))
