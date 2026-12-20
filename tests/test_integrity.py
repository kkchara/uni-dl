"""Check finished files before publishing them or cleaning up a conversion."""

import shutil
import subprocess
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from media_samples import ANIMATED, GIF, JPEG, MP4
from uni_dl.engines import base, direct_engine, gallery_engine, ytdlp_engine
from uni_dl.engines.base import DownloadRequest


def _respond(monkeypatch, *bodies, mime="video/mp4"):
    responses = iter(bodies)

    def get(*args, **kwargs):
        body = next(responses)
        return SimpleNamespace(
            status_code=200, headers={"Content-Type": mime},
            iter_content=lambda chunk_size: [body], close=lambda: None,
        )

    monkeypatch.setattr(direct_engine, "make_http_session", lambda **kw: SimpleNamespace(get=get))


@pytest.mark.parametrize("body", [
    b'\xef\xbb\xbf  {"message":"please sign in"}', b'[{"error":401}]',
    b"<!-- " + b"-" * 300 + b" -->\n<HTML>Login", b"<?xml version='1.0'?><Error>Denied</Error>",
    GIF[:6], GIF[:-1], JPEG[:-2], b"\x89PNG\r\n\x1a\n", b"RIFF\xff\x00\x00\x00WEBPbad",
    b"\0" * 128, MP4[:16], MP4[:-1], MP4[:16] + b"\0\0\0\x01mdat" + b"\xff" * 8,
])
def test_false_http_success_is_not_published(tmp_path, monkeypatch, body):
    _respond(monkeypatch, body)
    result = direct_engine.run(DownloadRequest("https://site.test/clip.mp4", str(tmp_path)))
    assert not result.ok and result.error and not result.files
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("body", [b"Access denied", "请登录后再试，链接已失效".encode()])
def test_image_without_suffix_rejects_plain_text(tmp_path, monkeypatch, body):
    _respond(monkeypatch, body, mime="text/plain")
    result = direct_engine.run(DownloadRequest("https://site.test/download?id=1", str(tmp_path), media_hint="image"))
    assert not result.ok and not list(tmp_path.iterdir())


def test_svg_is_a_valid_textual_image(tmp_path, monkeypatch):
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>'
    _respond(monkeypatch, svg, mime="image/svg+xml")
    result = direct_engine.run(DownloadRequest("https://site.test/image", str(tmp_path), media_hint="image"))
    assert result.ok and Path(result.files[0]).suffix == ".svg"


def test_bad_primary_falls_back_to_mirror_and_preserves_static_gif(tmp_path, monkeypatch):
    _respond(monkeypatch, MP4[:-1], GIF)
    path = direct_engine.download_file_url(
        "https://site.test/clip.mp4", tmp_path, alt_urls=["https://cdn.test/clip.jpg"],
    )
    assert path.name == "clip.gif" and path.read_bytes() == GIF
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize(("ext", "data", "expected"), [
    ("m4a", MP4, "m4a"), ("mkv", b"\x1aE\xdf\xa3" + bytes(64), "mkv"),
    ("mp4", (b"\x47" + bytes(187)) * 4, "ts"), ("zip", b"PK\x03\x04" + bytes(50), "zip"),
])
def test_container_aliases_and_nonmedia_files(tmp_path, monkeypatch, ext, data, expected):
    _respond(monkeypatch, data)
    path = direct_engine.download_file_url("https://site.test/item." + ext, tmp_path)
    assert path.suffix == "." + expected and path.read_bytes() == data


def test_workspace_corrects_extension_and_preserves_subtitles_and_existing_files(tmp_path, monkeypatch):
    existing = tmp_path / "album.gif"
    existing.write_bytes(b"untouched")

    def download(req, work, *args):
        (work / "album.jpg").write_bytes(GIF)
        (work / "notes.srt").write_bytes(b"1\n00:00:00,000 --> 00:00:01,000\nHi")
        (work / "album.info.json").write_bytes(b'{"title":"album"}')
        return [str(work / "album.jpg")]

    monkeypatch.setattr(gallery_engine, "_download", download)
    result = gallery_engine.run(DownloadRequest("https://site.test/album", str(tmp_path), as_gif=True))
    assert result.ok, result.error
    assert {Path(f).name for f in result.files} == {"album (2).gif", "notes.srt", "album.info.json"}
    assert existing.read_bytes() == b"untouched" and (tmp_path / "album (2).gif").read_bytes() == GIF


@pytest.mark.parametrize("body", [b"", b'{"error":403}', MP4[:-1]])
def test_invalid_workspace_media_does_not_publish_partial_album(tmp_path, monkeypatch, body):
    def download(req, work, *args):
        (work / "a.jpg").write_bytes(JPEG)
        (work / "b.mp4").write_bytes(body)
        return [str(work / "a.jpg")]

    monkeypatch.setattr(gallery_engine, "_download", download)
    result = gallery_engine.run(DownloadRequest("https://site.test/album", str(tmp_path), filename_template="{title}"))
    assert not result.ok and result.error and not list(tmp_path.iterdir())


@pytest.mark.parametrize("body", [GIF, ANIMATED[:-1], JPEG])
def test_failed_animation_keeps_source_and_removes_reserved_output(tmp_path, monkeypatch, body):
    source = tmp_path / "clip.mp4"
    source.write_bytes(MP4)
    previous = tmp_path / "clip.gif"
    previous.write_bytes(b"untouched")

    @contextmanager
    def ffmpeg(cmd, *args, **kw):
        Path(cmd[-1]).write_bytes(body)
        yield SimpleNamespace(returncode=0, communicate=lambda: ("", ""))

    monkeypatch.setattr(base, "find_ffmpeg", lambda: "ffmpeg")
    monkeypatch.setattr(base, "media_process", ffmpeg)
    req = DownloadRequest("https://site.test/clip", str(tmp_path), as_gif=True)
    with pytest.raises(ValueError, match="GIF"):
        base.maybe_convert_videos_to_gif([str(source)], req)
    assert set(tmp_path.iterdir()) == {source, previous}
    assert previous.read_bytes() == b"untouched" and source.read_bytes() == MP4


def test_optional_probe_only_checks_planned_audio_merges(tmp_path, monkeypatch):
    streams = "[]"

    @contextmanager
    def ytdlp(cmd, *args):
        path = Path(cmd[cmd.index("-P") + 1]) / "clip.mp4"
        path.write_bytes(MP4)
        yield SimpleNamespace(returncode=0, stdout=[f"UNIDL_FILE:{streams}\t{path}\n"])

    monkeypatch.setattr(ytdlp_engine, "media_process", ytdlp)
    monkeypatch.setattr(shutil, "which", lambda cmd: cmd)
    monkeypatch.setattr(subprocess, "run", lambda *a, **kw: SimpleNamespace(returncode=0, stdout=b"video\n"))
    req = DownloadRequest("https://site.test/clip", str(tmp_path), filename_template="{title}")
    assert ytdlp_engine.run(req).ok
    streams = '["none", "aac"]'
    result = ytdlp_engine.run(req)
    assert not result.ok and "音轨" in result.error
    assert [p.name for p in tmp_path.iterdir()] == ["clip.mp4"]
    monkeypatch.setattr(shutil, "which", lambda cmd: None)
    assert ytdlp_engine.run(req).ok


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg required")
def test_real_video_and_audio_streams_and_animation(tmp_path):
    for audio in (False, True):
        path = tmp_path / ("both.mp4" if audio else "silent.mp4")
        cmd = ["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=10:d=1"]
        if audio:
            cmd += ["-f", "lavfi", "-i", "sine=d=1", "-c:a", "aac"]
        subprocess.run([*cmd, "-c:v", "mpeg4", str(path)], check=True, creationflags=base.NO_WINDOW_FLAGS)
        assert base.verify_media(path, "mp4") == "mp4"
        if audio:
            ytdlp_engine._verify_merge(str(path))
        else:
            with pytest.raises(RuntimeError, match="音轨"):
                ytdlp_engine._verify_merge(str(path))
            req = DownloadRequest("https://site.test/clip", str(tmp_path), as_gif=True)
            (gif,) = base.maybe_convert_videos_to_gif([str(path)], req)
            assert Path(gif).is_file() and not path.exists()
