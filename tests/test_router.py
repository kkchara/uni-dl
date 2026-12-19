"""Tests for multi-layer domain routing and fallback plans."""

from uni_dl.engines.base import DownloadRequest
from uni_dl.router import plan_route


def _req(url: str, **kwargs) -> DownloadRequest:
    return DownloadRequest(url=url, output_dir=".", **kwargs)


def test_direct_media_routing():
    assert plan_route(_req("https://cdn.example.com/clip.mp4?token=abc")) == ["direct"]
    assert plan_route(_req("https://cdn.example.com/anim.gif")) == ["direct"]
    assert plan_route(_req("https://cdn.example.com/photo.webp")) == ["direct"]
    assert plan_route(_req("https://cdn.example.com/blob-no-ext", media_hint="image")) == ["direct"]
    assert plan_route(_req("https://cdn.example.com/file.zip", media_hint="file")) == ["direct"]
    assert plan_route(_req("https://cdn.example.com/image.ISO?token=test")) == ["direct"]
    assert plan_route(_req("https://example.org/watch?name=demo.zip")) != ["direct"]


def test_stream_manifests_route_to_ytdlp():
    assert plan_route(_req("https://cdn.example.com/live/master.m3u8")) == ["ytdlp"]
    assert plan_route(_req("https://cdn.example.com/vod/stream.mpd")) == ["ytdlp"]


def test_cn_social_routing():
    assert plan_route(_req("https://v.douyin.com/abc123/")) == ["cn", "ytdlp", "gallery"]
    assert plan_route(_req("https://www.douyin.com/video/7400000000000000001")) == ["cn", "ytdlp", "gallery"]
    assert plan_route(_req("https://www.xiaohongshu.com/explore/66aabbccddeeff0011223344")) == [
        "cn",
        "gallery",
        "ytdlp",
    ]
    assert plan_route(_req("https://xhslink.cn/a/abc123")) == ["cn", "gallery", "ytdlp"]
    assert plan_route(_req("https://v.kuaishou.com/xyz123")) == ["cn", "ytdlp", "gallery"]


def test_gallery_and_mixed_social_routing():
    assert plan_route(_req("https://x.com/alice/status/123456")) == ["gallery", "ytdlp"]
    assert plan_route(_req("https://www.pixiv.net/artworks/12345678")) == ["gallery", "ytdlp"]
    assert plan_route(_req("https://www.pixiv.net/artworks/12345678", media_hint="ugoira", as_gif=True)) == ["gallery"]
    assert plan_route(_req("https://weibo.com/12345/AbCdEf")) == ["gallery", "ytdlp"]
    assert plan_route(_req("https://www.instagram.com/p/C123456/")) == ["gallery", "ytdlp"]
    assert plan_route(_req("https://www.tiktok.com/@alice/photo/73000000000")) == ["gallery", "ytdlp"]


def test_audio_or_quality_prefers_ytdlp_on_social_video():
    assert plan_route(_req("https://x.com/alice/status/123456", audio_only=True)) == ["ytdlp", "gallery"]
    assert plan_route(_req("https://www.instagram.com/reel/C123456/", quality="720")) == ["ytdlp", "gallery"]


def test_video_first_and_unknown_cascade():
    assert plan_route(_req("https://www.youtube.com/watch?v=dQw4w9WgXcQ")) == ["ytdlp"]
    assert plan_route(_req("https://www.bilibili.com/video/BV1xx411c7mD")) == ["ytdlp"]
    assert plan_route(_req("https://obscure-indie-blog.example.org/post/42")) == ["ytdlp", "gallery", "sniff"]


def test_forced_engine_override():
    assert plan_route(_req("https://www.youtube.com/watch?v=abc", engine="sniff")) == ["sniff"]
