"""Offline daemon update tests. Never contact release hosts, modify this checkout or launch installers."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
from types import SimpleNamespace

import pytest

from uni_dl import daemon, updater
from uni_dl.config import Config


@pytest.fixture
def service(tmp_path, monkeypatch):
    cfg = Config(download_dir=str(tmp_path / "out"))
    srv = SimpleNamespace(
        config=cfg, queue_mgr=SimpleNamespace(active_count=lambda: 0, has_paused=lambda: False),
        update_lock=threading.Lock(), updating=False, update_status={},
        shutdown=lambda: pytest.fail("unexpected shutdown"),
    )
    fail = lambda *a, **k: pytest.fail("unexpected subprocess or network call")
    monkeypatch.setattr(daemon, "_log", lambda msg: None)
    monkeypatch.setattr(daemon, "_spawn_detached", fail)
    monkeypatch.setattr(daemon, "load_config", lambda: cfg)
    monkeypatch.setattr(updater, "__version__", "1.0.0")
    monkeypatch.setattr(updater, "_run_capture", fail)
    monkeypatch.setattr(updater.urllib.request, "urlopen", fail)
    monkeypatch.setattr(updater, "find_bundled_extension_dir", lambda: None)
    monkeypatch.setattr(updater, "fetch_latest_github_release", lambda timeout: ("1.1.0", "https://example.test/tag/v1.1.0"))
    monkeypatch.setattr(updater, "fetch_latest_pypi_version", fail)
    return srv


def test_periodic_retry_skips_only_initial_check_after_restart(service, monkeypatch):
    waits = []
    checks = []

    def probe(extension_dir, *, include_deps):
        checks.append(include_deps)
        if len(checks) == 1:
            raise OSError("offline")
        return dict(latest_self="1.0.0", error="", self_outdated=False, deps_outdated=[], ext_outdated=False)

    def wait(delay):
        waits.append(delay)
        return len(waits) > 2

    monkeypatch.setattr(updater, "check_startup_updates", probe)
    monkeypatch.setattr(daemon.time, "monotonic", lambda: 5)
    stop = SimpleNamespace(wait=wait)
    daemon._update_loop(service, stop, {}, skip_startup=False)
    assert waits == [1, 1800, 1800]
    assert checks == [True, False]
    assert service.update_status["latest_version"] == "1.0.0"
    assert not service.update_status["error"]

    waits.clear()
    checks.clear()
    daemon._update_loop(service, stop, {}, skip_startup=True)
    assert waits == [1800, 1800, 1800]
    assert checks == [False, False]


def test_disabled_and_foreground_never_install(service, monkeypatch):
    stop = threading.Event()
    service.config.auto_update_on_start = False
    assert not daemon._check_and_apply(service, stop, {}, startup=True, deadline=0)
    assert "checked_at" not in service.update_status
    service.config.auto_update_on_start = True
    assert not daemon._check_and_apply(service, stop, None, startup=True, deadline=0)
    assert service.update_status["latest_version"] == "1.1.0"
    assert not service.update_status["restart_pending"]


def test_paused_downloads_defer_silent_restart(service):
    service.queue_mgr.has_paused = lambda: True
    assert not daemon._check_and_apply(service, threading.Event(), {}, startup=False, deadline=0)
    assert service.update_status["restart_pending"] and not service.updating


def test_waits_for_idle_and_keeps_gate_until_restart(service, monkeypatch):
    seen = []
    busy = iter([1, 0])
    service.queue_mgr.active_count = lambda: next(busy)
    service.shutdown = lambda: seen.append("shutdown")
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: True)

    def apply(*, release_tag, python_exe):
        assert service.updating
        seen.append(release_tag)
        return updater.UpdateStepResult("uni-dl", True, "1.0.0", "1.1.0"), False, ""

    def wait(delay):
        assert not service.updating and service.update_status["restart_pending"]
        seen.append("idle wait")

    monkeypatch.setattr(updater, "upgrade_self", apply)
    stop = SimpleNamespace(wait=wait, is_set=lambda: False)
    restart = {"args": ["--port=12345"]}
    assert daemon._check_and_apply(service, stop, restart, startup=False, deadline=float("inf"))
    assert seen == ["idle wait", "v1.1.0", "shutdown"]
    assert restart["action"] == "relaunch" and service.updating


def test_dirty_checkout_is_left_alone_and_service_stays_up(service, monkeypatch, tmp_path):
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: tmp_path)
    monkeypatch.setattr(updater.shutil, "which", lambda name: name)
    commands = []

    def capture(cmd, **kw):
        commands.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=" M src/uni_dl/daemon.py\n")

    monkeypatch.setattr(updater, "_run_capture", capture)
    assert not daemon._check_and_apply(service, threading.Event(), {}, startup=False, deadline=0)
    assert commands == [["git", "status", "--porcelain"]]
    assert service.update_status["error"] == "dirty_checkout"
    assert service.update_status["latest_version"] == "1.1.0"
    assert not service.updating and not service.update_status["restart_pending"]


def test_only_stable_new_releases_trigger_install(service, monkeypatch):
    for tag in ("1.0.0", "0.1.0", "1.1.0-rc1", "latest"):
        monkeypatch.setattr(updater, "fetch_latest_github_release", lambda timeout: (tag, ""))
        assert not daemon._check_and_apply(service, threading.Event(), {}, startup=False, deadline=0)
        assert not service.updating


@pytest.mark.parametrize("git", [True, False])
def test_posix_uv_upgrade_takes_the_checked_release_and_uses_the_target_environment(service, monkeypatch, tmp_path, git):
    monkeypatch.setattr(sys, "platform", "linux")
    python = str(tmp_path / "Scripts" / "python.exe")
    (tmp_path / "uv-receipt.toml").touch()
    commands = []

    def run(cmd, **kwargs):
        commands.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="")

    monkeypatch.setattr(updater, "_run_capture", run)
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: None)
    monkeypatch.setattr(updater, "_find_uv", lambda: "uv")
    monkeypatch.setattr(updater.shutil, "which", lambda tool: "git" if git and tool == "git" else None)
    monkeypatch.setattr(updater, "_read_version_via_subprocess", lambda exe, name: "1.1.0" if exe == python else "")
    plan = updater.check_startup_updates(include_deps=False)
    result = updater.apply_checked_update(plan, "", python_exe=python)
    assert result["restart_needed"]
    source = updater.REPO_GIT_URL + "@v1.1.0" if git else "https://github.com/kkchara/uni-dl/archive/refs/tags/v1.1.0.zip"
    assert commands == [["uv", "tool", "install", "--force", "--upgrade", source]]


def test_disable_while_waiting_cancels_install(service, monkeypatch):
    busy = iter([1, 0])
    service.queue_mgr.active_count = lambda: next(busy)

    def wait(delay):
        service.config.auto_update_on_start = False

    stop = SimpleNamespace(wait=wait, is_set=lambda: False)
    assert not daemon._check_and_apply(service, stop, {}, startup=False, deadline=float("inf"))
    assert not service.updating and not service.update_status["restart_pending"]


def test_extension_only_sync_signals_reload_without_restart(service, monkeypatch, tmp_path):
    ext = tmp_path / "custom"
    ext.mkdir()
    manifest = ext / "manifest.json"
    manifest.write_text(json.dumps({"name": "uni-dl", "version": "1.0.0"}))
    service.config.extension_dir = str(ext)
    monkeypatch.setattr(updater, "__version__", "1.1.0")

    def sync(*, target_dir, force_remote):
        assert target_dir == str(ext) and force_remote
        manifest.write_text(json.dumps({"name": "uni-dl", "version": "1.1.0"}))
        return updater.UpdateStepResult("插件", True, "1.0.0", "1.1.0"), True, target_dir

    monkeypatch.setattr(updater, "upgrade_extension", sync)
    assert not daemon._check_and_apply(service, threading.Event(), {}, startup=False, deadline=0)
    assert service.update_status["extension_bound"]
    assert service.update_status["extension_updated"]
    assert service.update_status["extension_version"] == "1.1.0"
    assert not service.updating and not service.update_status["restart_pending"]


def test_windows_deferred_failure_relaunches_and_does_not_loop(service, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: None)
    monkeypatch.setattr(daemon, "_wait_pid_exit", lambda pid: None)
    launches = []
    monkeypatch.setattr(daemon, "_spawn_detached", lambda argv, env: launches.append((argv, env)))
    service.shutdown = lambda: None
    restart = {"args": ["--port=12555", "--out=a b"]}
    assert daemon._check_and_apply(service, threading.Event(), restart, startup=False, deadline=0)
    assert restart["action"] == "helper"
    cmd, env = launches[0]
    assert "--upgrade-and-relaunch" in cmd and "v1.1.0" in cmd
    assert cmd[-2:] == restart["args"]
    monkeypatch.setenv(daemon._STATUS_ENV, env[daemon._STATUS_ENV])
    def offline(**kwargs):
        raise OSError("private/path")

    monkeypatch.setattr(updater, "upgrade_self", offline)
    daemon.main(cmd[cmd.index("--upgrade-and-relaunch"):])
    launch, flags = launches[-1]
    assert launch[-2:] == restart["args"] and "--upgrade-and-relaunch" not in launch
    assert flags[daemon._SKIP_UPDATE_ENV] == "1"
    assert json.loads(flags[daemon._STATUS_ENV])["error"] == "upgrade_failed"
    assert "private/path" not in flags[daemon._STATUS_ENV]


def test_posix_relaunch_keeps_service_identity_and_overrides(service, monkeypatch):
    calls = []
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(daemon.os, "execvpe", lambda *args: calls.append(args))
    daemon._relaunch("python", ["--port=1234"], {"restart_pending": True})
    exe, cmd, env = calls[0]
    assert exe == "python" and cmd == ["python", "-m", "uni_dl.daemon", "--port=1234"]
    assert env[daemon._SKIP_UPDATE_ENV] == "1"
    assert not json.loads(env[daemon._STATUS_ENV])["restart_pending"]


def test_restart_detects_new_extension_files_before_first_poll(service, monkeypatch, tmp_path):
    (tmp_path / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": "1.1.0"}))
    service.config.extension_dir = str(tmp_path)
    before = {"extension_version": "1.0.0", "latest_version": "1.1.0", "restart_pending": True}
    flags = daemon._restart_env(before)
    monkeypatch.setenv(daemon._STATUS_ENV, flags[daemon._STATUS_ENV])
    daemon.start_update_monitor(service, threading.Event())
    assert service.update_status["extension_updated"]
    assert service.update_status["extension_version"] == "1.1.0"
    assert service.update_status["latest_version"] == "1.1.0"
    assert not service.update_status["restart_pending"]
