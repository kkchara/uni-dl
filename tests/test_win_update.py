"""Portable checks of admission, rollback and ownership. Real uv runs in the Windows workflow."""

import io
import json
import os
import threading
from contextlib import nullcontext

import pytest

from test_server import _req
from uni_dl import extension_files, updater, win_tool, win_update
from uni_dl.config import Config
from uni_dl.queue_mgr import QueueManager
from uni_dl.server import create_server


def test_setup_result_on_western_windows_code_page(tmp_path, monkeypatch):
    raw = io.BytesIO()
    output = io.TextIOWrapper(raw, encoding="cp1252")
    monkeypatch.setattr(win_update.sys, "stdout", output)
    monkeypatch.setattr(win_update, "_exclusive", nullcontext)
    monkeypatch.setattr(win_update, "status_file", lambda: tmp_path / "status.json")
    monkeypatch.setattr(win_update, "_execute", lambda *a: "已验证程序和扩展")
    assert win_update.worker(dict(before="1.0.0", version="1.0.1", source="setup")) == 0
    output.flush()
    assert raw.getvalue().decode("utf-8").strip() == "已验证程序和扩展"


def make_tool(tmp_path):
    tool = win_tool.Tool(tmp_path / "tools/uni-dl", tmp_path / "bin")
    (tool.root / "Scripts").mkdir(parents=True)
    tool.site.mkdir(parents=True)
    tool.bin.mkdir()
    tool.python.write_bytes(b"python")
    (tool.site / "original").write_bytes(b"saved")
    entries = []
    for name in ("udl.exe", "udl-daemon.exe"):
        (tool.bin / name).write_bytes(b"launcher")
        (tool.root / "Scripts" / name).write_bytes(b"launcher")
        entries.append('{ install-path = "' + (tool.bin / name).as_posix() + '" }')
    (tool.root / "uv-receipt.toml").write_text(
        '[tool]\nrequirements = [{ name = "uni-dl" }]\nentrypoints = [' + ", ".join(entries) + "]\n",
        encoding="utf-8")
    return tool


def test_refuse_in_process_windows_uv_reinstall(tmp_path, monkeypatch):
    tool = make_tool(tmp_path)
    monkeypatch.setattr(updater.sys, "platform", "win32")
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: None)
    monkeypatch.setattr(updater, "_run_capture", lambda *a, **kw: pytest.fail("attempted in-place replacement"))
    result, changed, _ = updater.upgrade_self(release_tag="v2.0.0", python_exe=str(tool.python))
    assert not changed and not result.ok and result.reason == "external_update_required"


def test_update_cannot_claim_another_tools_launchers(tmp_path):
    tool = make_tool(tmp_path)
    (tool.bin / "udl.exe").write_bytes(b"other tool")
    with pytest.raises(ValueError), win_tool.replacement(tool):
        pytest.fail("launcher ownership was not checked")
    assert (tool.bin / "udl.exe").read_bytes() == b"other tool"
    assert tool.python.exists()


def test_partial_install_restores_original_tree_and_launchers(tmp_path):
    tool = make_tool(tmp_path)
    with pytest.raises(RuntimeError, match="failed"):
        with win_tool.replacement(tool):
            assert not tool.root.exists() and not (tool.bin / "udl.exe").exists()
            tool.site.mkdir(parents=True)
            (tool.site / "partial").write_bytes(b"new")
            (tool.bin / "udl.exe").write_bytes(b"new")
            raise RuntimeError("install failed")
    assert tool.python.read_bytes() == b"python"
    assert (tool.site / "original").read_bytes() == b"saved" and not (tool.site / "partial").exists()
    for name in ("udl.exe", "udl-daemon.exe"):
        assert (tool.bin / name).read_bytes() == b"launcher"


def test_extension_verification_rolls_back_the_exact_file_set(tmp_path, monkeypatch):
    monkeypatch.setattr(win_update.releases, "app_dir", lambda: tmp_path)
    a, b, dest = (tmp_path / name for name in ("old", "new", "extension"))
    for folder, version in ((a, "1.0.0"), (b, "2.0.0")):
        folder.mkdir()
        (folder / "manifest.json").write_text(json.dumps({"version": version, "name": "uni-dl"}))
        (folder / "same.js").write_text(version)
        (folder / (version + ".js")).write_text(version)
    extension_files.sync_extension_files(a, dest)
    (dest / "private").write_bytes(b"original")
    before = {p.name: p.read_bytes() for p in dest.iterdir()}

    def reject():
        assert extension_files.read_extension_version(dest) == "2.0.0"
        raise RuntimeError("broken service")

    with pytest.raises(RuntimeError, match="broken service"):
        extension_files.sync_extension_files(b, dest, validate=reject)
    assert before == {p.name: p.read_bytes() for p in dest.iterdir()}


def test_stop_for_update_rechecks_pid_and_paused_tasks(tmp_path, monkeypatch):
    config = Config(host="127.0.0.1", port=0, download_dir=str(tmp_path), token="isolated")
    queue = QueueManager(history_path=None)
    server = create_server(config, queue, config_path=None)
    threading.Thread(target=server.serve_forever, args=(.03,), daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/api/shutdown"
    headers = {"Authorization": "Bearer isolated", "X-UniDL-Update-Pid": str(os.getpid() + 1)}
    try:
        guard = tmp_path / "validating"
        guard.touch()
        server.install_guard = str(guard)
        assert _req(url.replace("shutdown", "health"))[2]["updating"]
        assert _req(url.replace("shutdown", "download"), "POST", headers, {})[0] == 503
        guard.unlink()
        assert not _req(url.replace("shutdown", "health"))[2]["updating"]
        assert _req(url, "POST", headers)[0] == 409
        headers["X-UniDL-Update-Pid"] = str(os.getpid())
        monkeypatch.setattr(queue, "has_paused", lambda: True)
        assert _req(url, "POST", headers)[0] == 409 and not server.updating
        monkeypatch.setattr(queue, "has_paused", lambda: False)
        assert _req(url, "POST", headers)[0] == 200 and server.updating
    finally:
        server.shutdown()
        server.server_close()
        queue.shutdown(wait=True)
