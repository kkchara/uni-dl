"""Regression coverage for retries, history, output formats and offline release staging."""

import base64
import hashlib
import io
import json
import shutil
import ssl
import subprocess
import threading
import time
import urllib.error
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from test_server import _req
from uni_dl import library, releases, updater
from uni_dl.config import Config
from uni_dl.engines import base, ytdlp_engine
from uni_dl.filenames import prepare_template, render_stem
from uni_dl.queue_mgr import QueueManager
from uni_dl.server import create_server


@pytest.mark.parametrize("code,custom,retry", [(2, False, True), (20, False, True), (21, False, True),
                                            (10, False, False), (62, False, False), (2, True, False)])
def test_update_retries_only_missing_issuers_with_verified_trust(monkeypatch, code, custom, retry):
    calls = []
    error = ssl.SSLCertVerificationError("certificate verify failed")
    error.verify_code = code

    def fetch(request, *, timeout, context=None):
        calls.append((request, timeout, context))
        if context is None:
            raise urllib.error.URLError(error)
        return "response"

    monkeypatch.setattr(releases.sys, "platform", "win32")
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    monkeypatch.delenv("SSL_CERT_FILE", raising=False)
    if custom:
        monkeypatch.setenv("SSL_CERT_FILE", "custom.pem")
    monkeypatch.setattr(releases.urllib.request, "urlopen", fetch)
    if retry:
        assert releases.open_update(updater.GITHUB_RELEASE_API, timeout=4) == "response"
        assert len(calls) == 2 and calls[0][:2] == calls[1][:2]
        context = calls[-1][2]
        assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
        assert context.cert_store_stats()["x509_ca"] > 0
    else:
        with pytest.raises(urllib.error.URLError):
            releases.open_update(updater.GITHUB_RELEASE_API, timeout=4)
        assert len(calls) == 1


def test_accepted_post_replay_history_and_receipt_survive_restart(tmp_path, monkeypatch):
    seen = []
    path = tmp_path / "result.mp4"
    path.write_bytes(b"local")

    def execute(req, **kw):
        seen.append(req)
        return base.DownloadResult(ok=True, url=req.url, engine="direct", files=[str(path)])

    monkeypatch.setattr("uni_dl.router.execute", execute)
    config = Config(port=0, token="test", download_dir=str(tmp_path), cookies_file="private")
    history = tmp_path / "history.json"
    queue = QueueManager(history_path=history)
    server = create_server(config, queue, config_path=None)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/api/"
    auth = {"Authorization": "Bearer test"}

    def post(route, body):
        return _req(url + route, "POST", auth, body)[2]

    try:
        request = {"request_id": "test-id", "media_key": "key", "url": "https://cdn.test/a.mp4?sig=secret",
                   "allow_cookies": False, "cookies": [{"value": "secret"}],
                   "source_page": "https://www.youtube.com/watch?v=12345678901&token=secret"}
        with ThreadPoolExecutor(4) as pool:
            rows = list(pool.map(lambda _: post("download", request), range(4)))
        ids = {row["tasks"][0]["id"] for row in rows}
        assert len(ids) == 1
        assert post("receipt", {"request_id": "test-id"})["tasks"][0]["id"] in ids
        for _ in range(100):
            if queue.active_count() == 0:
                break
            time.sleep(0.01)
        assert len(seen) == 1
        assert not seen[0].cookies and not seen[0].cookies_file
        task = post("history", {"media_key": "key"})["tasks"][0]
        assert task["size"] == 5 and not task["missing"]
        assert task["source_page"] == "https://www.youtube.com/watch?v=12345678901"
        assert not post("history", {"media_key": "other"})["tasks"]
        assert "secret" not in history.read_text()
        assert post("parse", {"text": "分享 https://cdn.test/a.mp4 https://cdn.test/a.mp4"})["urls"] == [
            "https://cdn.test/a.mp4"]
        for route in ("history", "receipt", "formats", "preview", "parse"):
            assert _req(url + route, "POST", {}, {})[0] == 401
        path.unlink()
        assert post("history", {"task_id": task["id"]})["tasks"][0]["missing"]
        data = {"request_id": "canvas", "data_url": "data:image/png;base64," + base64.b64encode(b"png").decode()}
        first = post("save-data", data)["task"]
        assert post("save-data", data)["task"]["id"] == first["id"]
        assert len(list(tmp_path.glob("*.png"))) == 1
        assert post("history", {"remove": [first["id"]]})["removed"] == 1
        assert Path(first["files"][0]).exists()
    finally:
        server.shutdown()
        server.server_close()
        queue.shutdown(wait=True)
    restored = QueueManager(history_path=history)
    try:
        assert restored.receipt("test-id")[0]["id"] in ids
        assert len(restored.list_tasks()) == 1
    finally:
        restored.shutdown(wait=True)


def test_template_extra_metadata_cannot_insert_paths_or_placeholders():
    pattern = prepare_template("{author}_{author_id}_{post_id}_{upload_date}_{resolution}_{duration}", "")
    label = render_stem(pattern, "title", metadata={"author": "../CON/{title}", "post_id": "AB12", "duration": "27"})
    assert not set(r"{}\/") & set(label)
    assert "unknown_AB12_unknown_unknown_27" in label
    assert not label.startswith(".")
    with pytest.raises(ValueError):
        prepare_template("{author}/../{title}", "")


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="requires FFmpeg")
def test_real_output_formats_and_thumbnails(tmp_path):
    video = tmp_path / "test.mp4"
    image = tmp_path / "test.png"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=5", "-f", "lavfi",
                    "-i", "sine=frequency=300", "-t", "1", "-c:v", "mpeg4", "-c:a", "aac", str(video)], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(video), "-frames:v", "1", str(image)], check=True)
    for fmt, codec in (("copy", "aac"), ("m4a", "aac"), ("mp3-192", "mp3"), ("mp3-320", "mp3"), ("flac", "flac")):
        out = base.convert_output(video, fmt)
        streams = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-of", "json",
                                                      "-show_streams", str(out)]))["streams"]
        assert [s["codec_name"] for s in streams] == [codec]
        if fmt.startswith("mp3"):
            assert int(streams[0]["bit_rate"]) == int(fmt.split("-")[1]) * 1000
    for fmt in ("jpg", "webp"):
        assert base.sniff_magic_ext(base.convert_output(image, fmt).read_bytes()) == fmt
    with pytest.raises(ValueError):
        base.convert_output(video, "png")
    queue = QueueManager(history_path=None)
    try:
        for f in (image, video):
            record = queue.record_instant_file(title="sample", output_dir=str(tmp_path), file_path=str(f))
            assert library.preview(queue, record.id).startswith("data:image/jpeg;base64,")
        assert not library.preview(queue, str(video))
    finally:
        queue.shutdown(wait=True)


def test_quality_probe_and_format_filter_do_not_expose_stream_links(monkeypatch, tmp_path):
    def run(cmd, **kwargs):
        assert "--skip-download" in cmd and "--no-playlist" in cmd and kwargs["timeout"] < 20
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps([
            {"height": 720, "url": "https://private", "filesize_approx": 400},
            {"height": 1080, "filesize": 900}, {"height": 2160, "has_drm": True}, {"vcodec": "none"}]))
    monkeypatch.setattr(subprocess, "run", run)
    req = base.DownloadRequest("https://example.test/watch", str(tmp_path), quality="720")
    assert library.formats(req) == [{"height": 1080, "size": 900}, {"height": 720, "size": 400}]
    assert all("height<=720" in part for part in ytdlp_engine._format_selector(req).split("/"))
    req.audio_only, req.output_format = True, "copy"
    assert "--audio-format" not in ytdlp_engine.build_command(req, tmp_path)


def test_checked_wheel_rollback_and_rejection_of_corruption(monkeypatch, tmp_path):
    monkeypatch.setattr(releases, "app_dir", lambda: tmp_path)
    contents = {}
    monkeypatch.setattr(releases.urllib.request, "urlopen", lambda url, timeout: io.BytesIO(contents[url.split("/")[-1]]))
    for version in ("2.0.0", "2.1.0"):
        name = releases.wheel_name(version)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("uni_dl/_extension/manifest.json", json.dumps({"name": "uni-dl", "version": version}))
        contents[name] = buf.getvalue()
        contents["checksums.sha256"] = (hashlib.sha256(contents[name]).hexdigest() + "  " + name + "\n").encode()
        checked = releases.fetch_asset("v" + version, name)
        releases.record_install(checked, version)
        releases.record_install(checked, version)
        source = tmp_path / version
        source.mkdir()
        (source / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": version}))
        (source / "worker.js").write_text(version)
        updater.sync_extension_files(source, tmp_path / "extension")
    with zipfile.ZipFile(tmp_path / "backup/extension.zip") as z:
        assert z.read("worker.js") == b"2.0.0"
    assert releases.saved_wheel().name == releases.wheel_name("2.0.0")
    contents[name] = b"damaged"
    with pytest.raises(ValueError, match="校验失败"):
        releases.fetch_asset("v2.1.0", name)
    assert releases.saved_wheel("current").read_bytes() != b"damaged"
    releases.saved_wheel().write_bytes(b"tampered")
    with pytest.raises(ValueError):
        releases.saved_wheel()


def test_animation_after_large_profile_is_not_flattened(tmp_path):
    image = tmp_path / "animation.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + (5000).to_bytes(4, "big") + b"iCCP" + bytes(5004)
                      + b"\0\0\0\x08acTL")
    with pytest.raises(ValueError, match="动图"):
        base.convert_output(image, "jpg")
    assert not (tmp_path / "animation.jpg").exists()


def test_posix_manual_upgrade_uses_checked_wheel_and_preserves_rollback(tmp_path, monkeypatch):
    monkeypatch.setattr(updater.sys, "platform", "linux")
    calls = []
    python = str(tmp_path / "Scripts" / "python.exe")
    (tmp_path / "uv-receipt.toml").touch()
    monkeypatch.setattr(releases, "app_dir", lambda: tmp_path)
    monkeypatch.setattr(releases, "_checked", {})
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: None)
    monkeypatch.setattr(updater, "_find_uv", lambda: "uv")
    monkeypatch.setattr(updater, "_read_version_via_subprocess", lambda *args: "9.1.0")
    monkeypatch.setattr(updater, "_run_capture", lambda cmd, **kw: calls.append(cmd) or subprocess.CompletedProcess(cmd, 0))
    wheel = tmp_path / releases.wheel_name("9.1.0")
    wheel.write_bytes(b"test")
    releases.register("v9.1.0", [{"name": wheel.name}])
    monkeypatch.setattr(updater, "fetch_latest_github_release_info", lambda: {"tag": "v9.1.0", "version": "9.1.0"})
    monkeypatch.setattr(releases, "fetch_asset", lambda tag, name: tmp_path / name)
    result, _, _ = updater.upgrade_self(python_exe=python)
    assert result.ok
    assert calls == [["uv", "tool", "install", "--force", "--upgrade", str(wheel)]]
    assert releases.saved_wheel("current").name == wheel.name
