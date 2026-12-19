"""Tests for cross-platform autostart descriptors and one-click installer scripts."""

from __future__ import annotations

import plistlib
from pathlib import Path

from uni_dl import autostart

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_macos_launch_agent_plist(tmp_path: Path):
    log_file = tmp_path / "serve.log"
    raw = autostart.build_macos_plist(["/usr/local/bin/udl-daemon"], log_file=log_file)
    parsed = plistlib.loads(raw)
    assert parsed["Label"] == autostart.MAC_LAUNCH_AGENT_LABEL
    assert parsed["ProgramArguments"] == ["/usr/local/bin/udl-daemon"]
    assert parsed["RunAtLoad"] is True
    assert parsed["StandardOutPath"] == str(log_file)


def test_linux_systemd_and_desktop_entries():
    unit = autostart.build_linux_systemd_unit(["/home/user/.local/bin/udl-daemon"])
    assert "[Unit]" in unit
    assert "[Service]" in unit
    assert "ExecStart=/home/user/.local/bin/udl-daemon" in unit
    assert "WantedBy=default.target" in unit

    desktop = autostart.build_linux_desktop_entry(["/home/user/my bin/udl-daemon"])
    assert "[Desktop Entry]" in desktop
    assert "Terminal=false" in desktop
    assert "X-GNOME-Autostart-enabled=true" in desktop
    assert 'Exec="/home/user/my bin/udl-daemon"' in desktop


def test_autostart_falls_back_when_user_service_manager_rejects_enable(monkeypatch, tmp_path):
    import subprocess
    import sys

    desktop = tmp_path / "autostart" / "uni-dl.desktop"
    unit = tmp_path / "systemd" / "uni-dl.service"
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(autostart, "resolve_daemon_command", lambda: ["/home/user/my bin/udl-daemon"])
    monkeypatch.setattr(autostart, "_linux_desktop_path", lambda: desktop)
    monkeypatch.setattr(autostart, "_linux_systemd_unit_path", lambda: unit)
    monkeypatch.setattr(autostart.shutil, "which", lambda _: "/usr/bin/systemctl")

    def systemctl(cmd, **kwargs):
        rc = int("enable" in cmd or "is-enabled" in cmd)
        if rc and kwargs.get("check"):
            raise subprocess.CalledProcessError(rc, cmd)
        return subprocess.CompletedProcess(cmd, rc)

    monkeypatch.setattr(autostart.subprocess, "run", systemctl)
    assert str(desktop) in autostart.enable_autostart()
    assert autostart.get_autostart_info() == (True, str(desktop))
    assert 'Exec="/home/user/my bin/udl-daemon"' in desktop.read_text()


def test_serve_background_forwards_overrides(monkeypatch, tmp_path):
    from uni_dl import cli, daemon
    from uni_dl.config import Config

    captured = []
    started = []
    out = str(tmp_path / "目录 with spaces")
    monkeypatch.setattr(cli, "load_config", Config)
    monkeypatch.setattr(autostart, "daemon_status", lambda cfg: {"running": bool(captured)})
    monkeypatch.setattr(autostart, "resolve_daemon_command", lambda: ["udl-daemon"])
    monkeypatch.setattr(autostart.subprocess, "Popen", lambda cmd, **kwargs: captured.extend(cmd))
    monkeypatch.setattr(cli, "_print_daemon_status", lambda st: None)
    assert cli.main(["serve", "--bg", "--host", "localhost", "--port", "21001", "-j", "5", "-o", out]) == 0
    assert captured[0] == "udl-daemon"
    monkeypatch.setattr(daemon, "load_config", Config)
    monkeypatch.setattr(daemon, "_already_running", lambda h, p: False)
    monkeypatch.setattr(daemon, "_log", lambda text: None)

    def capture_daemon(config, qm):
        started.append((config.host, config.port, config.jobs, config.download_dir))
        raise OSError("test stopped before binding")

    monkeypatch.setattr(daemon, "create_server", capture_daemon)
    assert daemon.main(captured[1:]) == 1
    assert started == [("localhost", 21001, 5, out)]


def test_install_scripts_present_and_clean():
    ps1 = (REPO_ROOT / "install.ps1").read_text(encoding="utf-8")
    sh = (REPO_ROOT / "install.sh").read_text(encoding="utf-8")
    assert "kkchara/uni-dl" in ps1
    assert "kkchara/uni-dl" in sh
    assert "udl autostart enable" in ps1
    assert "udl autostart enable" in sh
    assert "C:\\Users\\monik" not in ps1
    assert "D:\\Pros\\" not in ps1
    assert "C:\\Users\\monik" not in sh
