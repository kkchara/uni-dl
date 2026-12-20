"""Offline checks for the loopback guide, its CLI entry and browser handshake."""
import json
import subprocess
import threading
import urllib.error
import urllib.request

import pytest

from test_drop_targets import _chromium
from uni_dl import cli
from uni_dl.config import Config
from uni_dl.queue_mgr import QueueManager
from uni_dl.server import create_server


@pytest.fixture
def local_setup(tmp_path):
    ext = tmp_path / "扩展 & folder"
    ext.mkdir()
    (ext / "manifest.json").write_text('{"version":"0.1.0"}')
    cfg = Config(port=0, token="local-secret-not-for-display", extension_dir=str(ext),
                 download_dir=str(tmp_path / "downloads"))
    queue = QueueManager(max_workers=1, history_path=tmp_path / "history.json")
    server = create_server(cfg, queue)
    cfg.port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield cfg, f"http://127.0.0.1:{cfg.port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


def test_loopback_guide_and_auth(local_setup):
    cfg, base = local_setup
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def fetch(path, headers=None, body=None):
        req = urllib.request.Request(base + path, headers=headers or {}, data=body)
        return client.open(req, timeout=4)

    with fetch("/setup/") as res:
        page = res.read().decode()
        assert "扩展 &amp; folder" in page and cfg.token not in page
        assert "{{version}}" not in page and "{{directory}}" not in page
        assert "frame-ancestors 'none'" in res.headers["Content-Security-Policy"]
        assert res.headers["Cache-Control"] == "no-store"
        assert "Access-Control-Allow-Origin" not in res.headers
    for path, headers, status in [
        ("/setup/", {"Host": "wrong.test"}, 403),
        ("/setup/", {"Origin": "http://localhost:9000"}, 403),
        ("/setup/../config.json", {}, 404),
        ("/setup/index.html", {}, 404),
    ]:
        with pytest.raises(urllib.error.HTTPError) as error:
            fetch(path, headers)
        assert error.value.code == status

    headers = {"Origin": base, "X-UniDL-Client": "uni-dl-extension"}
    with pytest.raises(urllib.error.HTTPError) as error:
        fetch("/api/setup-check", headers, b"")
    assert error.value.code == 401
    headers["Origin"] = "chrome-extension://unidl"
    with fetch("/api/setup-check", headers, b"") as res:
        assert json.load(res) == {"app": "uni-dl", "ok": True}


def test_guide_command_uses_configured_port(local_setup, monkeypatch, capsys):
    cfg, base = local_setup
    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    monkeypatch.setattr(cli.autostart, "daemon_status", lambda cfg: {"running": True})
    opened = []
    monkeypatch.setattr("webbrowser.open", opened.append)
    assert cli._cmd_ext(["--guide-url"]) == 0
    assert capsys.readouterr().out.strip() == base + "/setup/" and not opened
    assert cli._cmd_ext(["--guide"]) == 0 and opened == [base + "/setup/"]
    cfg.host = "0.0.0.0"
    assert cli._cmd_ext(["--guide"]) == 1 and len(opened) == 1


def test_guide_in_chromium_waits_for_real_extension(local_setup, tmp_path):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    _, base = local_setup
    result = subprocess.run([
        chrome, "--headless", "--disable-extensions", "--no-first-run", "--disable-background-networking",
        "--no-proxy-server", "--dump-dom", "--virtual-time-budget=2000",
        f"--user-data-dir={tmp_path / 'guide-profile'}", base + "/setup/",
    ], capture_output=True, text=True, encoding="utf8", errors="replace", check=True, timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    assert "本机服务已启动" in result.stdout and "等待浏览器扩展" in result.stdout
    assert "chrome://extensions" in result.stdout and "加载已解压的扩展程序" in result.stdout
    assert 'id="success" hidden' in result.stdout
