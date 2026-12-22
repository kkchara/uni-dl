"""Tests for local HTTP server auth, CORS, and download queue submission."""

import json
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from uni_dl.config import Config, load_config, save_config, set_config_value
from uni_dl.engines.base import DownloadResult
from uni_dl.queue_mgr import QueueManager
from uni_dl.server import create_server


def _req(url: str, method: str = "GET", headers: dict | None = None, body: dict | None = None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(request, timeout=5) as resp:
            return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), json.loads(err.read().decode("utf-8"))


def test_server_auth_cors_and_queue(tmp_path: Path, monkeypatch):
    def fake_execute(req, on_progress=None, cancel=None):
        if on_progress:
            on_progress(50.0, "working")
        return DownloadResult(
            ok=True,
            url=req.url,
            engine="ytdlp",
            files=[str(tmp_path / "demo.mp4")],
            title="Demo Video",
            message="Mocked OK",
        )

    monkeypatch.setattr("uni_dl.router.execute", fake_execute)

    cfg = Config(download_dir=str(tmp_path), host="127.0.0.1", port=0, token="secret-test-token", jobs=2)
    qm = QueueManager(max_workers=2, history_path=tmp_path / "history.json")
    srv = create_server(cfg, qm)
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        # Health works without token
        status, hdrs, data = _req(f"{base}/api/health", headers={"Origin": "chrome-extension://abcdef"})
        assert status == 200
        assert data["ok"] is True
        assert hdrs.get("Access-Control-Allow-Origin") == "chrome-extension://abcdef"

        # Untrusted web origin gets no CORS header
        status, hdrs, _ = _req(f"{base}/api/health", headers={"Origin": "https://evil.example"})
        assert status == 200
        assert "Access-Control-Allow-Origin" not in hdrs

        status, hdrs, _ = _req(f"{base}/api/health", headers={"Origin": "http://localhost.example"})
        assert status == 200 and "Access-Control-Allow-Origin" not in hdrs

        # Protected endpoint rejects missing token from plain/non-extension caller
        status, _, data = _req(f"{base}/api/tasks")
        assert status == 401
        assert data["ok"] is False

        # Untrusted web origin cannot bypass auth even with X-UniDL-Client header
        status, hdrs, data = _req(
            f"{base}/api/tasks",
            headers={"Origin": "https://evil.example", "X-UniDL-Client": "uni-dl-extension"},
        )
        assert status == 401
        assert data["ok"] is False
        assert "Access-Control-Allow-Origin" not in hdrs

        # Trusted browser extension origin + custom header auto-authenticates without manual token
        status, hdrs, data = _req(
            f"{base}/api/tasks",
            headers={"Origin": "chrome-extension://abcdef", "X-UniDL-Client": "uni-dl-extension"},
        )
        assert status == 200
        assert data["ok"] is True
        assert hdrs.get("Access-Control-Allow-Origin") == "chrome-extension://abcdef"

        auth = {"Authorization": "Bearer secret-test-token"}
        # Chrome sends the extension Origin for POST but may omit it for GET.
        client = {"X-UniDL-Client": "uni-dl-extension"}
        for origin, wanted in [("", 401), ("https://example.org", 401), ("chrome-extension://abcdef", 200)]:
            status, _, _ = _req(f"{base}/api/tasks", method="POST", headers={**client, "Origin": origin})
            assert status == wanted

        # Probe route via local API
        status, _, data = _req(
            f"{base}/api/probe",
            method="POST",
            headers=auth,
            body={"url": "https://v.douyin.com/abc123/", "audio_only": True},
        )
        assert status == 200
        assert data["engine_plan"] == ["cn", "ytdlp", "gallery"]

        # Submit batch download with valid token
        status, _, data = _req(
            f"{base}/api/download",
            method="POST",
            headers=auth,
            body={"text": "https://www.youtube.com/watch?v=abc12345678\nBV1xx411c7mD"},
        )
        assert status == 202
        assert data["count"] == 2

        # Wait briefly for mocked worker completion
        deadline = time.monotonic() + 3.0
        tasks = []
        while time.monotonic() < deadline:
            status, _, data = _req(f"{base}/api/tasks", headers=auth)
            assert status == 200
            tasks = data["tasks"]
            if len(tasks) == 2 and all(item["status"] == "done" for item in tasks):
                break
            time.sleep(0.05)

        assert len(tasks) == 2
        status, _, one = _req(
            f"{base}/api/tasks/{tasks[0]['id']}", method="POST",
            headers={**client, "Origin": "chrome-extension://abcdef"},
        )
        assert status == 200 and one["task"]["id"] == tasks[0]["id"]
        assert all(item["status"] == "done" for item in tasks)
        assert all(item["title"] == "Demo Video" for item in tasks)
    finally:
        srv.shutdown()
        srv.server_close()
        qm.shutdown(wait=False)


def test_folder_picker_never_blocks_downloads_or_leaves_an_orphan(tmp_path, monkeypatch):
    # Use real child processes without touching the user's desktop.
    children = []

    def spawn(initial, title):
        assert initial == str(tmp_path) and "图片" in title
        script = "import time; time.sleep(40)" if len(children) != 1 else "print('/photos')"
        proc = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        children.append(proc)
        return proc

    monkeypatch.setattr("uni_dl.desktop._open_picker", spawn)
    cfg = Config(download_dir=str(tmp_path), port=0, token="test")
    qm = QueueManager(history_path=tmp_path / "history.json")
    srv = create_server(cfg, qm)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}/api/"
    auth = {"Authorization": "Bearer test"}

    def action(name, key=""):
        return _req(base + "pick-dir", method="POST", headers=auth,
                    body={"action": name, "category": "image", "id": key})[2]

    try:
        assert _req(base + "health")[2]["directory_picker"]
        assert _req(base + "pick-dir", method="POST", body={"action": "start"})[0] == 401
        first = action("start")["id"]
        assert action("poll", first)["pending"]
        assert not action("cancel", "different")["ok"]
        assert not action("start")["ok"] and len(children) == 1
        assert _req(base + "tasks", headers=auth)[2]["tasks"] == []
        assert action("cancel", first)["canceled"]
        assert children[0].wait(timeout=3) != 0
        second = action("start")["id"]
        assert not action("cancel", first)["ok"]
        for _ in range(100):
            result = action("poll", second)
            if not result.get("pending"):
                break
            time.sleep(.02)
        assert result == {"ok": True, "path": "/photos", "canceled": False}
        assert not action("poll", second)["ok"]
        third = action("start")["id"]
        srv.picker._last_poll -= 30
        srv.service_actions()
        assert children[2].wait(timeout=3) != 0 and not action("poll", third)["ok"]
        assert _req(base + "tasks", headers=auth)[2]["tasks"] == []
    finally:
        srv.shutdown()
        srv.server_close()
        qm.shutdown(wait=False)


def test_server_strict_token_when_extension_auto_auth_disabled(tmp_path: Path):
    cfg = Config(
        download_dir=str(tmp_path),
        host="127.0.0.1",
        port=0,
        token="strict-token",
        allow_extension_origin=False,
        jobs=1,
    )
    qm = QueueManager(max_workers=1, history_path=tmp_path / "history.json")
    srv = create_server(cfg, qm)
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        status, _, health = _req(f"{base}/api/health")
        assert status == 200
        assert health["extension_auto_auth"] is False

        status, _, data = _req(
            f"{base}/api/tasks",
            headers={"Origin": "chrome-extension://abcdef", "X-UniDL-Client": "uni-dl-extension"},
        )
        assert status == 401
        assert data["ok"] is False

        status, _, data = _req(f"{base}/api/tasks", headers={"Authorization": "Bearer strict-token"})
        assert status == 200
        assert data["ok"] is True
    finally:
        srv.shutdown()
        srv.server_close()
        qm.shutdown(wait=False)


def test_media_naming_api(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from media_samples import GIF

    def get(url, **kw):
        return SimpleNamespace(status_code=200, headers={}, iter_content=lambda chunk_size: [GIF],
                               close=lambda: None)

    monkeypatch.setattr("uni_dl.engines.direct_engine.make_http_session", lambda **kw: SimpleNamespace(get=get))
    cfg = Config(download_dir=str(tmp_path), port=0)
    mgr = QueueManager(1, tmp_path / "history.json")
    srv = create_server(cfg, mgr, config_path=None)
    base = f"http://127.0.0.1:{srv.server_port}/api"
    auth = {"Authorization": "Bearer " + cfg.token}
    threading.Thread(target=srv.serve_forever, args=(0.02,), daemon=True).start()
    stamp = "20261220_081212_345"
    options = {"filename_template": "{site}_{title}_{timestamp}", "filename_timestamp": stamp}
    try:
        urls = ["https://one.test/a.jpg", "https://two.test/b.jpg"]
        for endpoint in ("download", "save-data"):
            assert _req(f"{base}/{endpoint}", "POST", auth, {
                "urls": urls, "svg_text": "<svg/>", "filename_template": "../{title}"})[0] == 400
        assert not mgr.list_tasks()

        def download(**payload):
            status, _, data = _req(base + "/download", "POST", auth, {**options, **payload})
            assert status == 202, data
            mgr._pool.submit(lambda: None).result(4)
            tasks = [mgr.get(t["id"]) for t in data["tasks"]]
            assert all(t.status == "done" for t in tasks), [t.error for t in tasks]
            return [Path(t.files[0]).name for t in tasks]

        page = "https://www.album.test/photos?sig=secret"
        assert download(urls=urls, referer=page, media_hint="image", as_gif=True) == [
            f"album.test_a_{stamp}_01.gif", f"album.test_b_{stamp}_02.gif"]
        assert download(text="\n".join(urls), filename_template="{site}_{index}") == [
            "one.test_01.gif", "two.test_02.gif"]
        assert download(url=urls[0]) == [f"one.test_a_{stamp}.gif"]
        assert download(url="https://cdn.test/pack.zip", media_hint="file") == ["pack.zip"]
        st, _, capture = _req(base + "/save-data", "POST", auth, {
            **options, "page_url": page, "title": "海岸 " + page, "svg_text": "<svg/>"})
        assert st == 200 and capture["filename"] == f"album.test_海岸_{stamp}.svg"
        st, _, frame = _req(base + "/save-data", "POST", auth, {
            **options, "filename_index": 1, "page_url": page, "title": "画面", "data_url": "data:image/png;base64,iVBORw0KGgo="})
        assert st == 200 and frame["filename"] == f"album.test_画面_{stamp}_01.png"
        assert download(url=urls[1], referer=page, filename_index=2) == [f"album.test_b_{stamp}_02 (2).gif"]
    finally:
        srv.shutdown()
        srv.server_close()
        mgr.shutdown(wait=True)


def test_download_controls_and_refresh_keep_original_file_task(tmp_path, monkeypatch):
    calls = []
    started = threading.Event()

    def execute(req, cancel, **kw):
        calls.append(req)
        started.set()
        if len(calls) == 1:
            cancel.wait(4)
        return DownloadResult(len(calls) == 4, req.url, "direct", error="HTTP 403")

    monkeypatch.setattr("uni_dl.router.execute", execute)
    cfg = Config(download_dir=str(tmp_path), video_dir=str(tmp_path / "video"), port=0)
    mgr = QueueManager(1, tmp_path / "history.json")
    srv = create_server(cfg, mgr, config_path=None)
    base = f"http://127.0.0.1:{srv.server_port}/api"
    auth = {"Authorization": "Bearer " + cfg.token}
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        assert _req(base + "/health")[2]["task_controls"]
        url = "https://example.test/installer.zip"
        payload = {"media_hint": "file", "url": url + "?sig=expired!",
                   "cookies": [{"value": "original-session"}], "referer": url, "user_agent": "old"}
        for invalid in ("https://invalid.test/article", "https://x:y@example.test/a.zip"):
            assert _req(base + "/download", "POST", auth, {**payload, "url": invalid})[0] == 400
        st, _, data = _req(base + "/download", "POST", auth, payload)
        assert st == 202 and started.wait(2)
        task = data["tasks"][0]
        assert task["media_hint"] == "file" and task["can_pause"] and task["engine_plan"] == ["direct"]
        tid = task["id"]
        endpoint = f"{base}/tasks/{tid}"
        queued = _req(base + "/download", "POST", auth, {"url": "https://example.test/queued.mp4"})[2]
        waiting = f"{base}/tasks/{queued['tasks'][0]['id']}"
        assert _req(waiting + "/promote", "POST", auth)[0] == 200
        assert _req(waiting + "/cancel", "POST", auth)[0] == 200
        assert _req(endpoint + "/pause", "POST")[0] == 401
        assert _req(endpoint + "/pause", "POST", auth)[0] == 200
        mgr._pool.submit(lambda: None).result(3)
        assert _req(endpoint, headers=auth)[2]["task"]["can_resume"]
        srv.updating = True
        assert _req(endpoint + "/resume", "POST", auth)[0] == 503
        srv.updating = False
        assert _req(endpoint + "/resume", "POST", auth)[0] == 200
        mgr._pool.submit(lambda: None).result(3)
        assert _req(endpoint, headers=auth)[2]["task"]["can_retry"]
        assert _req(endpoint + "/retry", "POST", auth)[0] == 200
        mgr._pool.submit(lambda: None).result(3)
        for invalid in ("", "file:///tmp/a", url + ".exe", "https://other.test/installer.zip"):
            assert _req(endpoint + "/refresh", "POST", auth, {"url": invalid})[0] == 400
        st, _, data = _req(endpoint + "/refresh", "POST", auth, {"url": url + "?sig=new", "output_dir": "ignored"})
        assert st == 200 and data["task"]["id"] == tid and "active_count" in data
        mgr._pool.submit(lambda: None).result(3)
        assert mgr.get(tid).status == "done" and _req(endpoint + "/retry", "POST", auth)[0] == 409
        assert len(calls) == 4 and all(r.transfer_id == tid and r.output_dir == str(tmp_path) for r in calls)
        assert calls[0].url == payload["url"] and calls[-1].url == url + "?sig=new"
        assert not (calls[-1].cookies or calls[-1].user_agent or calls[-1].referer)
    finally:
        srv.shutdown()
        srv.server_close()
        mgr.shutdown(wait=True)


def test_health_and_admission_during_silent_update(tmp_path, monkeypatch):
    cfg = Config(download_dir=str(tmp_path), port=0, token="local")
    qm = QueueManager(max_workers=1, history_path=None)
    srv = create_server(cfg, qm, config_path=tmp_path / "config.json")
    srv.update_status = {"latest_version": "0.5.4", "checked_at": 1234, "restart_pending": True}
    base = f"http://127.0.0.1:{srv.server_port}/api"
    headers = {"Authorization": "Bearer local"}
    threading.Thread(target=srv.serve_forever, args=(0.02,), daemon=True).start()
    try:
        srv.updating = True
        status, _, info = _req(f"{base}/health")
        assert status == 200 and info["updating"] is True
        assert info["update_status"] == srv.update_status
        for endpoint, body in [
            ("download", {"url": "https://example.test/post.jpg"}),
            ("save-data", {"title": "image", "svg_text": "<svg/>"}),
        ]:
            status, _, result = _req(f"{base}/{endpoint}", "POST", headers, body)
            assert status == 503 and not result["ok"]
        assert not (tmp_path / "image.svg").exists() and not qm.list_tasks()
        srv.updating = False
        status, _, result = _req(f"{base}/save-data", "POST", headers, {"title": "image", "svg_text": "<svg/>"})
        assert status == 200 and result["ok"]
    finally:
        srv.shutdown()
        srv.server_close()
        qm.shutdown(wait=True)


def test_server_category_dirs_config_and_save_data(tmp_path: Path, monkeypatch):
    seen_dirs: list[tuple[str, str]] = []

    def fake_execute(req, on_progress=None, cancel=None):
        seen_dirs.append((req.url, req.output_dir))
        return DownloadResult(ok=True, url=req.url, engine="direct", files=[str(Path(req.output_dir) / "ok.bin")])

    monkeypatch.setattr("uni_dl.router.execute", fake_execute)

    vdir = tmp_path / "videos"
    adir = tmp_path / "audios"
    idir = tmp_path / "images"
    cfg_file = tmp_path / "config.json"

    cfg = Config(download_dir=str(tmp_path / "default"), host="127.0.0.1", port=0, token="tok", jobs=2)
    save_config(cfg, cfg_file)
    qm = QueueManager(max_workers=2, history_path=tmp_path / "history.json")
    srv = create_server(cfg, qm, config_path=cfg_file)
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        hdrs = {"Origin": "chrome-extension://testext", "X-UniDL-Client": "uni-dl-extension"}
        set_config_value("auto_update_on_start", "false", cfg_file)
        # Save custom per-category directories
        st, _, data = _req(
            f"{base}/api/config",
            method="POST",
            headers=hdrs,
            body={"video_dir": str(vdir), "audio_dir": str(adir), "image_dir": str(idir)},
        )
        assert st == 200
        assert data["video_dir"] == str(vdir)
        assert data["audio_dir"] == str(adir)
        assert data["image_dir"] == str(idir)
        assert cfg_file.is_file()
        assert not load_config(cfg_file).auto_update_on_start
        assert not srv.config.auto_update_on_start

        invalid = tmp_path / "file"
        invalid.touch()
        st, _, _ = _req(f"{base}/api/config", method="POST", headers=hdrs, body={"video_dir": str(invalid)})
        assert st == 400
        assert srv.config.video_dir == load_config(cfg_file).video_dir == str(vdir)

        # Verify GET /api/config reflects persisted values
        st, _, got = _req(f"{base}/api/config", headers=hdrs)
        assert st == 200
        assert got["image_dir"] == str(idir)

        opened = []
        monkeypatch.setattr("uni_dl.desktop.open_directory", opened.append)
        monkeypatch.setattr("uni_dl.desktop.pick_directory", lambda initial, title: initial)
        st, _, picked = _req(f"{base}/api/pick-dir", method="POST", headers=hdrs, body={"category": "audio"})
        assert st == 200 and picked == {"ok": True, "path": str(adir), "canceled": False}
        st, _, _ = _req(f"{base}/api/open-dir", method="POST", headers=hdrs, body={"category": "image"})
        assert st == 200 and opened == [str(idir)]

        # Submit one download per category and confirm each routes to its custom folder
        _req(f"{base}/api/download", method="POST", headers=hdrs, body={"url": "https://ex.test/v.mp4", "category": "video"})
        _req(f"{base}/api/download", method="POST", headers=hdrs, body={"url": "https://ex.test/a.mp3", "category": "audio", "audio_only": True})
        _req(f"{base}/api/download", method="POST", headers=hdrs, body={"url": "https://ex.test/i.jpg", "category": "image", "as_gif": True})

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and len(seen_dirs) < 3:
            time.sleep(0.05)
        mapping = dict(seen_dirs)
        assert mapping["https://ex.test/v.mp4"] == str(vdir)
        assert mapping["https://ex.test/a.mp3"] == str(adir)
        assert mapping["https://ex.test/i.jpg"] == str(idir)

        st, _, batch = _req(
            f"{base}/api/download", method="POST", headers=hdrs,
            body={"urls": ["https://ex.test/a?format=jpg", "https://ex.test/b?format=png"],
                  "category": "image", "media_hint": "image", "as_gif": True},
        )
        assert st == 202
        assert [t["engine_plan"] for t in batch["tasks"]] == [["direct"], ["direct"]]

        # Verify /api/save-data writes SVG straight into custom image_dir
        st, _, saved = _req(
            f"{base}/api/save-data",
            method="POST",
            headers=hdrs,
            body={"category": "image", "title": "logo", "svg_text": "<svg xmlns='http://www.w3.org/2000/svg'/>"},
        )
        assert st == 200
        saved_path = Path(saved["path"])
        assert saved_path.parent == idir
        assert saved_path.suffix == ".svg"
        assert saved_path.is_file()
        assert saved["task"]["status"] == "done"
        assert saved["task"]["files"] == [str(saved_path)]

        # Verify /api/reveal-file accepts file inside allowed dir (by path and by recorded task_id) and rejects outside path
        revealed: list[tuple[str, str]] = []
        monkeypatch.setattr(
            "uni_dl.desktop.reveal_in_file_manager",
            lambda path, fb="": revealed.append((path, fb)) or path,
        )
        st, _, rev = _req(f"{base}/api/reveal-file", method="POST", headers=hdrs, body={"path": str(saved_path)})
        assert st == 200
        assert rev["ok"] is True
        assert revealed[-1][0] == str(saved_path)

        st, _, rev_by_id = _req(
            f"{base}/api/reveal-file", method="POST", headers=hdrs, body={"task_id": saved["task"]["id"]}
        )
        assert st == 200
        assert rev_by_id["ok"] is True
        assert revealed[-1][0] == str(saved_path)

        st, _, rev_err = _req(
            f"{base}/api/reveal-file",
            method="POST",
            headers=hdrs,
            body={"path": str(tmp_path.parent / "outside.txt")},
        )
        assert st == 403
        assert rev_err["ok"] is False
    finally:
        srv.shutdown()
        srv.server_close()
        qm.shutdown(wait=False)


def test_reveal_in_file_manager_quotes_windows_select_path(tmp_path: Path, monkeypatch):
    import sys
    from uni_dl.desktop import reveal_in_file_manager

    target_dir = tmp_path / "测试 文件夹"
    target_dir.mkdir(parents=True)
    target_file = target_dir / "demo video.mp4"
    target_file.write_bytes(b"mp4")

    calls = []
    monkeypatch.setattr("uni_dl.desktop.subprocess.Popen", lambda cmd, **kw: calls.append(cmd))
    monkeypatch.setattr(sys, "platform", "win32")

    out = reveal_in_file_manager(str(target_file))
    resolved = target_file.resolve()
    assert out == str(resolved)
    assert calls == [f'explorer.exe /select,"{resolved}"']


def test_gallery_watches_older_result_beyond_task_window(tmp_path: Path, monkeypatch):
    def execute(req, **_):
        return DownloadResult(ok=not req.url.endswith("/0.jpg"), url=req.url, engine="direct")

    monkeypatch.setattr("uni_dl.router.execute", execute)
    qm = QueueManager(max_workers=2, history_path=tmp_path / "history.json")
    cfg = Config(download_dir=str(tmp_path), host="127.0.0.1", port=0, token="test-gallery")
    server = create_server(cfg, qm, config_path=tmp_path / "config.json")
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}/api"
    auth = {"Authorization": "Bearer test-gallery"}
    try:
        status, _, batch = _req(
            base + "/download", method="POST", headers=auth,
            body={"urls": [f"https://cdn.test/{i}.jpg" for i in range(52)], "media_hint": "image"},
        )
        assert status == 202
        first = batch["tasks"][0]["id"]
        deadline = time.monotonic() + 3
        while qm.active_count() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert all(t["id"] != first for t in qm.list_tasks())
        status, _, response = _req(base + "/tasks", method="POST", headers=auth, body={"watch": [first, first]})
        assert status == 200 and len(response["tasks"]) == 51
        assert response["tasks"][-1]["id"] == first and response["tasks"][-1]["status"] == "failed"
        assert _req(base + "/tasks", method="POST", body={"watch": [first]})[0] == 401
        assert _req(base + "/tasks", method="POST", headers=auth, body={"watch": [{}]})[0] == 400
    finally:
        server.shutdown()
        server.server_close()
        qm.shutdown(wait=False)
