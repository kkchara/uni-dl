"""Unit tests for CN social HTML/JSON state parsers and binary media helpers."""

import struct

from uni_dl.engines.base import probe_mp4_header, sanitize_filename, sniff_magic_ext
from uni_dl.engines.cn_social import (
    parse_douyin_router_data,
    parse_kuaishou_apollo_state,
    parse_kuaishou_mobile_state,
    parse_xhs_initial_state,
)


def test_parse_douyin_router_data():
    html = (
        '<script>window._ROUTER_DATA = {"loaderData": {"video_(id)/page": '
        '{"videoInfoRes": {"item_list": [{"aweme_id": "74123456", "desc": "测试抖音标题", '
        '"video": {"play_addr": {"uri": "v0200fg1"}}}]}}}};</script>'
    )
    item = parse_douyin_router_data(html, "74123456")
    assert item is not None
    assert item["desc"] == "测试抖音标题"
    assert item["video"]["play_addr"]["uri"] == "v0200fg1"


def test_parse_xhs_initial_state_handles_undefined():
    html = (
        '<script>window.__INITIAL_STATE__={"note":{"noteDetailMap":{"66aabbccddeeff0011223344":'
        '{"note":{"type":"normal","title":"小红书图集","extra":undefined,'
        '"imageList":[{"urlDefault":"https://sns-webpic-qc.xhscdn.com/a/b/c/token123!nd_dft"}]}}}}}</script>'
    )
    note = parse_xhs_initial_state(html, "66aabbccddeeff0011223344")
    assert note is not None
    assert note["title"] == "小红书图集"
    assert note["extra"] is None
    assert len(note["imageList"]) == 1


def test_parse_kuaishou_states():
    desktop_html = (
        '<script>window.__APOLLO_STATE__={"defaultClient":{"VisionVideoDetailPhoto:abc123":'
        '{"caption":"快手视频","photoUrl":"https://cdn.ks.com/v.mp4"}}};</script>'
    )
    photo, caption = parse_kuaishou_apollo_state(desktop_html, "abc123")
    assert photo is not None
    assert caption == "快手视频"

    mobile_html = (
        '<script>window.INIT_STATE={"page1":{"photo":{"photoId":"abc123","caption":"手机版快手"}}};</script>'
    )
    mphoto = parse_kuaishou_mobile_state(mobile_html)
    assert mphoto is not None
    assert mphoto["caption"] == "手机版快手"


def test_sniff_magic_ext_and_sanitize():
    assert sniff_magic_ext(b"\xff\xd8\xff\xe0" + b"\x00" * 12) == "jpg"
    assert sniff_magic_ext(b"\x89PNG\r\n\x1a\n" + b"\x00" * 8) == "png"
    assert sniff_magic_ext(b"GIF89a" + b"\x00" * 10) == "gif"
    assert sniff_magic_ext(b"RIFF\x10\x00\x00\x00WEBP" + b"\x00" * 4) == "webp"
    assert sniff_magic_ext(b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00") == "mp4"
    assert sniff_magic_ext(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00") == "heic"
    assert sanitize_filename('CON') == "_CON"
    assert sanitize_filename('a<b>c:d/e?f') == "a_b_c_d_e_f"


def test_probe_mp4_header():
    # ISO 14496-12 tkhd v0 (92 bytes total = 8 box header + 84 body):
    # body[0..3]=ver+flags, [4..23]=times/id/dur, [24..39]=reserved/layer/vol, [40..75]=matrix, [76..83]=w,h
    tkhd_body = bytearray(84)
    struct.pack_into(">ii", tkhd_body, 40, 0x00010000, 0)
    struct.pack_into(">II", tkhd_body, 76, 1920 << 16, 1080 << 16)
    tkhd_box = struct.pack(">I4s", 8 + len(tkhd_body), b"tkhd") + bytes(tkhd_body)
    stsd_box = struct.pack(">I4s", 24, b"stsd") + b"\x00" * 12 + b"avc1"
    w, h, codec = probe_mp4_header(tkhd_box + stsd_box)
    assert (w, h, codec) == (1920, 1080, "h264")
