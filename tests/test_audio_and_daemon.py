"""Tests for guaranteed audio-only extraction across engines and process memory diagnostics."""

import os
import subprocess
import sys
from pathlib import Path

from uni_dl.autostart import query_process_memory_mb
from uni_dl.engines.base import (
    NO_WINDOW_FLAGS,
    DownloadRequest,
    console_python_executable,
    find_ffmpeg,
    maybe_convert_videos_to_gif,
    maybe_extract_audio,
)
from uni_dl.router import plan_route


def test_audio_only_routing_prefers_audio_capable_engines():
    assert plan_route(DownloadRequest(url="https://x.com/u/status/1", output_dir=".", audio_only=True)) == [
        "ytdlp",
        "gallery",
    ]
    assert plan_route(DownloadRequest(url="https://www.pixiv.net/artworks/1", output_dir=".", audio_only=True)) == [
        "ytdlp",
        "gallery",
    ]
    assert plan_route(
        DownloadRequest(url="https://www.xiaohongshu.com/explore/66aabbccddeeff0011223344", output_dir=".", audio_only=True)
    ) == ["cn", "ytdlp", "gallery"]
    assert plan_route(DownloadRequest(url="https://v.douyin.com/abc123/", output_dir=".", audio_only=True)) == [
        "cn",
        "ytdlp",
        "gallery",
    ]


def test_maybe_extract_audio_converts_mp4_to_mp3_and_cleans_temp_video_and_images(tmp_path: Path):
    ffmpeg = find_ffmpeg()
    assert ffmpeg, "FFmpeg is expected to be installed"

    sample_mp4 = tmp_path / "douyin_sample.mp4"
    stray_jpg = tmp_path / "cover.jpg"
    stray_jpg.write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 32)

    # Synthesize a real 1-second video + sine-wave audio MP4 via FFmpeg
    proc = subprocess.run(
        [
            ffmpeg, "-y", "-v", "error",
            "-f", "lavfi", "-i", "color=c=black:s=160x90:d=1",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
            "-c:v", "libx264", "-c:a", "aac", "-shortest",
            str(sample_mp4),
        ],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0 and sample_mp4.is_file()

    req = DownloadRequest(url="https://v.douyin.com/test/", output_dir=str(tmp_path), audio_only=True)
    result_files = maybe_extract_audio([str(sample_mp4), str(stray_jpg)], req)

    assert len(result_files) == 1
    out_mp3 = Path(result_files[0])
    assert out_mp3.suffix == ".mp3"
    assert out_mp3.is_file() and out_mp3.stat().st_size > 1000
    assert not sample_mp4.exists(), "Temporary video file must be deleted after MP3 extraction"
    assert not stray_jpg.exists(), "Stray image must be deleted in audio_only mode"


def test_maybe_convert_videos_to_gif_removes_source_mp4(tmp_path: Path):
    ffmpeg = find_ffmpeg()
    assert ffmpeg, "FFmpeg is expected to be installed"

    sample_mp4 = tmp_path / "tweet_gif.mp4"
    proc = subprocess.run(
        [
            ffmpeg, "-y", "-v", "error",
            "-f", "lavfi", "-i", "color=c=blue:s=120x90:d=0.5",
            "-c:v", "libx264",
            str(sample_mp4),
        ],
        capture_output=True,
        text=True,
        creationflags=NO_WINDOW_FLAGS,
    )
    assert proc.returncode == 0 and sample_mp4.is_file()

    req = DownloadRequest(url="https://x.com/u/status/1", output_dir=str(tmp_path), as_gif=True)
    result_files = maybe_convert_videos_to_gif([str(sample_mp4)], req)

    assert len(result_files) == 1
    out_gif = Path(result_files[0])
    assert out_gif.suffix == ".gif"
    assert out_gif.is_file() and out_gif.stat().st_size > 100
    assert not sample_mp4.exists(), "Intermediate MP4 must be deleted after GIF conversion"


def test_windows_no_window_flags_and_console_python():
    if sys.platform == "win32":
        assert NO_WINDOW_FLAGS == 0x08000000
        assert console_python_executable().lower().endswith("python.exe")
    else:
        assert NO_WINDOW_FLAGS == 0
        assert console_python_executable() == sys.executable


def test_query_process_memory_mb_current_process():
    mem = query_process_memory_mb(os.getpid())
    if sys.platform == "win32":
        assert mem is not None
        assert mem["working_set_mb"] > 1.0
        assert mem["private_mb"] > 1.0
    else:
        if mem is not None:
            assert mem["working_set_mb"] > 0
            assert mem["private_mb"] >= 0
            assert mem["peak_ws_mb"] >= mem["working_set_mb"]


def test_posix_memory_unavailable(monkeypatch):
    import uni_dl.autostart as autostart

    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(Path, "is_file", lambda _: False)
    monkeypatch.setattr(autostart.shutil, "which", lambda _: None)
    assert query_process_memory_mb(1234) is None
