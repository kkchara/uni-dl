"""Tests for URL extraction, legacy link unwrapping, and BV expansion."""

from uni_dl.urls import extract_urls, unwrap_legacy_links


def test_extract_from_messy_share_text():
    text = (
        "4.89 复制打开抖音，看看【测试作品】 https://v.douyin.com/iR12abCD/ 复制此链接！\n"
        "还有 B 站视频 BV1xx411c7mD 和一个括号里的链接 (https://x.com/alice/status/1234567890)。\n"
        "以及带括号路径的维基 https://example.com/movie_(cut).mp4\n"
    )
    urls = extract_urls(text)
    assert urls == [
        "https://v.douyin.com/iR12abCD/",
        "https://x.com/alice/status/1234567890",
        "https://example.com/movie_(cut).mp4",
        "https://www.bilibili.com/video/BV1xx411c7mD",
    ]


def test_bv_not_duplicated_when_full_url_present():
    text = "https://www.bilibili.com/video/BV1xx411c7mD/?p=1 顺便提一下 BV1xx411c7mD"
    urls = extract_urls(text)
    assert urls == ["https://www.bilibili.com/video/BV1xx411c7mD/?p=1"]


def test_unwrap_thunder_link():
    # base64("AAhttps://cdn.example.com/demo.mp4ZZ")
    import base64

    encoded = base64.b64encode(b"AAhttps://cdn.example.com/demo.mp4ZZ").decode()
    raw = f"下载链接: thunder://{encoded}"
    unwrapped = unwrap_legacy_links(raw)
    assert "https://cdn.example.com/demo.mp4" in unwrapped
    assert extract_urls(raw) == ["https://cdn.example.com/demo.mp4"]


def test_bare_domain_extraction():
    urls = extract_urls("看看这个 x.com/user/status/99887766 和 youtu.be/dQw4w9WgXcQ")
    assert urls == [
        "https://x.com/user/status/99887766",
        "https://youtu.be/dQw4w9WgXcQ",
    ]
