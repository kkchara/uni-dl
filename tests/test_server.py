"""Tests for local HTTP server auth, CORS, and download queue submission."""

import json
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from uni_dl.config import Config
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
        assert all(item["status"] == "done" for item in tasks)
        assert all(item["title"] == "Demo Video" for item in tasks)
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
