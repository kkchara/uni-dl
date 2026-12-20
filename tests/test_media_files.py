"""Task-owned intermediates, explicit output formats and collision-safe downloads."""

import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from media_samples import ANIMATED, GIF, JPEG, MP4
from uni_dl.engines import base, direct_engine, gallery_engine, ytdlp_engine
from uni_dl.engines.base import DownloadRequest


def test_adts_and_mp3_frame_headers():
    assert base.sniff_magic_ext(bytes.fromhex("fff1504019bffc")) == "aac"
    assert base.sniff_magic_ext(bytes.fromhex("fff9504019bffc")) == "aac"
    assert base.sniff_magic_ext(bytes.fromhex("fffb9040")) == "mp3"
    assert base.sniff_magic_ext(bytes.fromhex("fff31040")) == "mp3"


def test_parallel_downloads_with_same_corrected_name(tmp_path, monkeypatch):
    # Both writers are open before either one can finish, including for the first chunk.
    ready = threading.Barrier(2)
    old = tmp_path / "avatar.gif"
    old.write_bytes(b"previous")

    def avatar(url):
        return GIF[:-1] + b"!\xfe" + bytes([len(url)]) + url.encode() + b"\0;"

    def get(url, **kwargs):
        def chunks(chunk_size):
            yield b"GI"
            ready.wait(timeout=5)
            yield avatar(url)[2:]

        return SimpleNamespace(status_code=200, headers={}, iter_content=chunks, close=lambda: None)

    monkeypatch.setattr(direct_engine, "make_http_session", lambda **kw: SimpleNamespace(get=get))
    urls = ["https://example.test/a/avatar.jpg", "https://example.test/b/avatar.jpg"]
    with ThreadPoolExecutor(2) as pool:
        paths = list(pool.map(lambda url: direct_engine.download_file_url(url, tmp_path), urls))
    assert {path.name for path in paths} == {"avatar (2).gif", "avatar (3).gif"}
    assert [path.read_bytes() for path in paths] == [avatar(url) for url in urls]
    assert old.read_bytes() == b"previous"
    assert not list(tmp_path.glob("*.part"))


def test_cookie_scope_rechecked_for_media_mirrors(tmp_path, monkeypatch):
    first = "https://one.test/media.gif"
    second = "https://two.test/media.gif"
    seen = []

    def get(url, headers, **kwargs):
        seen.append((url, headers.get("Cookie")))
        return SimpleNamespace(status_code=403 if url == first else 200, headers={},
                               iter_content=lambda chunk_size: [GIF], close=lambda: None)

    monkeypatch.setattr(direct_engine, "make_http_session", lambda **kw: SimpleNamespace(get=get))
    direct_engine.download_file_url(
        first, tmp_path, alt_urls=[second], headers={"Cookie": "stale=test"},
        cookies=[{"name": "demo", "value": "1", "domain": "one.test", "hostOnly": True}],
    )
    assert seen == [(first, "demo=1"), (second, None)]


@pytest.mark.parametrize("engine", [gallery_engine, ytdlp_engine])
def test_convert_only_task_files_including_unreported_clips(engine, tmp_path, monkeypatch):
    req = DownloadRequest("https://example.test/post", str(tmp_path), as_gif=True)
    album = tmp_path / "album"
    album.mkdir()
    existing = album / "clip.mp4"
    existing.write_bytes(b"existing")
    other = tmp_path / "unrelated.mp4"

    def download(req, work, progress, cancel):
        other.write_bytes(b"concurrent")
        group = work / "album"
        group.mkdir()
        (group / "clip.mp4").write_bytes(MP4)
        (group / "photo.jpg").write_bytes(JPEG)
        (group / "scratch.part").write_bytes(b"pending")
        return [str(existing), str(group / "photo.jpg")]

    def convert(source, **kwargs):
        assert source.read_bytes() == MP4
        target = source.with_suffix(".gif")
        target.write_bytes(ANIMATED)
        return target

    monkeypatch.setattr(engine, "_download", download)
    monkeypatch.setattr(base, "convert_to_gif", convert)
    result = engine.run(req)
    assert result.ok, result.error
    assert list(map(Path, result.files)) == [album / "photo.jpg", album / "clip.gif"]
    assert existing.read_bytes() == b"existing"
    assert other.read_bytes() == b"concurrent"
    assert set(tmp_path.rglob("*.mp4")) == {existing, other}
    assert not list(tmp_path.glob(".udl-*"))


@pytest.mark.parametrize("engine", [gallery_engine, ytdlp_engine])
def test_normal_download_keeps_native_skip_without_scanning(engine, tmp_path, monkeypatch):
    req = DownloadRequest("https://example.test/post", str(tmp_path))
    existing = tmp_path / "clip.mp4"
    existing.write_bytes(MP4)

    def download(req, work, progress, cancel):
        assert work == tmp_path
        (tmp_path / "unrelated.mp4").write_bytes(b"other")
        return [str(existing)]

    monkeypatch.setattr(engine, "_download", download)
    monkeypatch.setattr(Path, "rglob", lambda *args: pytest.fail("scanned shared output directory"))
    result = engine.run(req)
    assert result.ok and result.files == [str(existing)]
    assert existing.read_bytes() == MP4


@pytest.mark.parametrize("audio_only", [True, False])
def test_failed_conversion_does_not_publish_mp4_or_remove_existing_files(tmp_path, monkeypatch, audio_only):
    req = DownloadRequest("https://example.test/post", str(tmp_path), audio_only=audio_only, as_gif=not audio_only)
    previous = tmp_path / "previous.gif"
    previous.write_bytes(b"GIF89a")

    def download(req, work, progress, cancel):
        (work / "clip.mp4").write_bytes(MP4)
        (work / "cover.jpg").write_bytes(JPEG)
        return [str(previous)]

    monkeypatch.setattr(gallery_engine, "_download", download)
    monkeypatch.setattr(base, "find_ffmpeg", lambda: None)
    result = gallery_engine.run(req)
    assert not result.ok and "FFmpeg" in result.error
    assert list(tmp_path.iterdir()) == [previous]
    assert previous.read_bytes() == b"GIF89a"


def test_cancel_during_conversion_prevents_publication(tmp_path, monkeypatch):
    req = DownloadRequest("https://example.test/post", str(tmp_path), as_gif=True)
    cancel = threading.Event()

    def convert(source, **kwargs):
        cancel.set()
        target = source.with_suffix(".gif")
        target.write_bytes(b"GIF89a")
        return target

    monkeypatch.setattr(base, "convert_to_gif", convert)
    with base.download_workspace(req) as work:
        (work / "clip.mp4").write_bytes(MP4)
        with pytest.raises(InterruptedError):
            base.finish_download([], req, work, cancel)
    assert not list(tmp_path.iterdir())


def test_cli_interrupt_stops_tool_before_cleaning_workspace(tmp_path, monkeypatch):
    from uni_dl import cli

    req = DownloadRequest("https://example.test/post", str(tmp_path), as_gif=True)
    children = []

    def download(req, work, progress, cancel):
        cmd = [sys.executable, "-c", "import time; time.sleep(5)"]
        with base.media_process(cmd, cancel) as proc:
            children.append(proc)
            raise KeyboardInterrupt

    monkeypatch.setattr(ytdlp_engine, "_download", download)
    assert cli._run_downloads([req], jobs=1) == 130
    (child,) = children
    assert child.poll() not in (None, 0)
    assert not list(tmp_path.iterdir())
