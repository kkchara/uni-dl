"""Offline Pixiv web API and Ugoira conversion using a tiny, generated frame archive."""

import io
import json
import shutil
import struct
import subprocess
import threading
import zipfile
import zlib
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from media_samples import GIF
from uni_dl import router
from uni_dl.engines import direct_engine, gallery_engine
from uni_dl.engines.base import DownloadRequest, NO_WINDOW_FLAGS


def _png(rgb):
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress((b"\0" + rgb * 8) * 8))
        + chunk(b"IEND", b"")
    )


@pytest.fixture
def pixiv(tmp_path, monkeypatch):
    req = DownloadRequest(
        "https://www.pixiv.net/en/artworks/12345?lang=en", str(tmp_path), as_gif=True, media_hint="ugoira",
        cookies=[{"name": "demo", "value": "1", "domain": ".pixiv.net", "secure": True}],
    )
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("0.png", _png(b"\xff\0\0"))
        z.writestr("1.png", _png(b"\0\xff\0"), compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("2.png", _png(b"\0\0\xff"))
    body = {
        "originalSrc": "https://i.pximg.net/img-zip-ugoira/img/12345_ugoira1920x1080.zip",
        "src": "https://i.pximg.net/img-zip-ugoira/img/12345_ugoira600x600.zip",
        "frames": [{"file": f"{i}.png", "delay": d} for i, d in [(1, 75), (2, 45), (0, 120)]],
    }
    mock = SimpleNamespace(req=req, archive=archive.getvalue(), body=body, calls=[])

    def get(url, headers, **kwargs):
        mock.calls.append((url, headers["Referer"], headers.get("Cookie")))
        return SimpleNamespace(
            status_code=200, headers={}, close=lambda: None, raise_for_status=lambda: None,
            json=lambda: {"body": mock.body}, iter_content=lambda chunk_size: [mock.archive],
        )

    for engine in (gallery_engine, direct_engine):
        monkeypatch.setattr(engine, "make_http_session", lambda **kw: SimpleNamespace(get=get, close=lambda: None))
    monkeypatch.setattr(gallery_engine, "_download", lambda *args: pytest.fail("fell back to preview"))
    return mock


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg required")
def test_pixiv_animation_uses_frame_order_timing_and_only_publishes_gif(pixiv, tmp_path, monkeypatch):
    previous = tmp_path / "12345_ugoira.gif"
    previous.write_bytes(b"keep")
    monkeypatch.setattr(router, "write_netscape_cookies", lambda _: pytest.fail("unexpected cookie file"))
    result = router.execute(pixiv.req)
    assert result.ok, result.error
    assert result.attempted == ["gallery"]
    target = tmp_path / "12345_ugoira (2).gif"
    assert result.files == [str(target)]
    assert set(tmp_path.iterdir()) == {previous, target} and previous.read_bytes() == b"keep"
    referer = "https://www.pixiv.net/artworks/12345"
    assert pixiv.calls == [
        ("https://www.pixiv.net/ajax/illust/12345/ugoira_meta", referer, "demo=1"),
        (pixiv.body["originalSrc"], referer, None),
    ]
    probe = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "frame=pts_time:stream=duration",
        "-of", "json", str(target),
    ], creationflags=NO_WINDOW_FLAGS))
    assert [float(f["pts_time"]) for f in probe["frames"]] == [0.0, 0.08, 0.12]
    assert float(probe["streams"][0]["duration"]) == 0.24
    rgb = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", str(target), "-vf", "scale=1:1", "-pix_fmt", "rgb24",
        "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1",
    ], creationflags=NO_WINDOW_FLAGS)
    assert rgb == b"\0\xff\0\0\0\xff\xff\0\0"


@pytest.mark.parametrize("fault", ["login", "foreign", "single", "preview", "missing", "duplicate", "traversal", "delay"])
def test_pixiv_no_preview_or_intermediates_after_error(pixiv, monkeypatch, tmp_path, fault):
    monkeypatch.setattr(gallery_engine, "find_ffmpeg", lambda: "unused")
    monkeypatch.setattr(gallery_engine, "media_process", lambda *a, **kw: pytest.fail("unexpected FFmpeg"))
    if fault == "login":
        pixiv.body = None
    elif fault == "foreign":
        pixiv.body.update(originalSrc="https://i.pximg.net.example.org/preview.zip", src=None)
    elif fault == "single":
        pixiv.body["frames"] = pixiv.body["frames"][:1]
    elif fault == "preview":
        pixiv.archive = _png(b"\xff\0\0")
    elif fault == "missing":
        pixiv.body["frames"][0]["file"] = "missing.png"
    elif fault == "duplicate":
        pixiv.body["frames"][1]["file"] = "1.png"
    elif fault == "traversal":
        pixiv.body["frames"][0]["file"] = "../outside.png"
    else:
        pixiv.body["frames"][0]["delay"] = 0
    result = gallery_engine.run(pixiv.req)
    assert not result.ok and result.error and not result.files
    assert not list(tmp_path.iterdir())
    if fault in ("login", "foreign", "single"):
        assert len(pixiv.calls) == 1


@pytest.mark.parametrize(("count", "data"), [(1, b"GIF89a"), (3, b"\x89PNG\r\n\x1a\n"), (3, GIF)])
def test_pixiv_rejects_incomplete_or_mislabeled_conversion(pixiv, monkeypatch, tmp_path, count, data):
    @contextmanager
    def fake_ffmpeg(cmd, *args, **kwargs):
        Path(cmd[-1]).write_bytes(data)
        yield SimpleNamespace(returncode=0, communicate=lambda: (f"frame={count}\nprogress=end\n", ""))

    monkeypatch.setattr(gallery_engine, "find_ffmpeg", lambda: "ffmpeg")
    monkeypatch.setattr(gallery_engine, "media_process", fake_ffmpeg)
    result = gallery_engine.run(pixiv.req)
    assert not result.ok and "GIF" in result.error
    assert not list(tmp_path.iterdir())


def test_pixiv_missing_ffmpeg_or_cancel_never_downloads_preview(pixiv, tmp_path, monkeypatch):
    monkeypatch.setattr(gallery_engine, "find_ffmpeg", lambda: None)
    result = gallery_engine.run(pixiv.req)
    assert not result.ok and "FFmpeg" in result.error
    cancel = threading.Event()
    cancel.set()
    result = gallery_engine.run(pixiv.req, cancel=cancel)
    assert not result.ok and "cancel" in result.error
    assert not list(tmp_path.iterdir()) and not pixiv.calls


def test_gallery_ugoira_gif_config_preserves_non_gif_mode(tmp_path, monkeypatch):
    monkeypatch.setattr(gallery_engine, "find_ffmpeg", lambda: "ffmpeg")
    for gif in (True, False):
        req = DownloadRequest("https://www.pixiv.net/artworks/12345", str(tmp_path), as_gif=gif)
        path = gallery_engine._write_temp_config(req, tmp_path)
        try:
            pixiv = json.loads(path.read_text("utf-8"))["extractor"]["pixiv"]
        finally:
            path.unlink()
        assert pixiv["ugoira"] is True
        processor, = pixiv["postprocessors"]
        assert processor["name"] == "ugoira" and not processor["keep-files"]
        if gif:
            assert processor["extension"] == "gif" and not processor["repeat-last-frame"]
            assert "paletteuse" in " ".join(processor["ffmpeg-args"])
        else:
            assert processor["extension"] == "mp4" and "ffmpeg-args" not in processor
