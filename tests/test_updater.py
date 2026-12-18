"""Tests for uni-dl one-click updater logic."""

from __future__ import annotations

from uni_dl import updater


def test_is_newer_version_numeric_and_date_style():
    assert updater.is_newer_version("0.4.1", "0.4.2") is True
    assert updater.is_newer_version("0.4.1", "0.4.1") is False
    assert updater.is_newer_version("0.4.2", "0.4.1") is False
    assert updater.is_newer_version("2026.01.01", "2026.12.19") is True
    assert updater.is_newer_version("2026.12.19", "2026.12.19") is False
    assert updater.is_newer_version("", "1.0.0") is True
    assert updater.is_newer_version("1.0.0", "") is False


def test_build_python_deps_upgrade_cmd_contains_core_engines():
    cmd = updater.build_python_deps_upgrade_cmd("python")
    joined = " ".join(cmd)
    assert "upgrade" in joined
    assert "yt-dlp[default,curl-cffi]" in joined
    assert "gallery-dl" in joined
    assert "curl-cffi" in joined
    assert "rich" in joined


def test_check_updates_formats_rows(monkeypatch):
    monkeypatch.setattr(updater, "fetch_latest_github_release", lambda: ("9.9.9", "https://example.test/r"))
    monkeypatch.setattr(updater, "fetch_latest_pypi_version", lambda name: "9999.01.01" if name == "yt-dlp" else "0.0.1")
    monkeypatch.setattr(updater, "get_installed_version", lambda name: "1.0.0")

    rows = updater.check_updates()
    by_name = {r["name"]: r for r in rows}
    assert by_name["uni-dl"]["outdated"] is True
    assert by_name["yt-dlp"]["outdated"] is True
    assert by_name["gallery-dl"]["outdated"] is False
