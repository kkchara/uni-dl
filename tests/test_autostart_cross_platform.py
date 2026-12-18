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
    assert "Exec='/home/user/my bin/udl-daemon'" in desktop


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
