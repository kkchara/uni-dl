"""Tests for uni-dl one-click updater logic."""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

import pytest

from uni_dl import extension_files, updater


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


def test_check_updates_formats_rows(monkeypatch, tmp_path: Path):
    ext_dir = tmp_path / "ext"
    ext_dir.mkdir()
    (ext_dir / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": "1.0.0"}), encoding="utf-8")

    monkeypatch.setattr(updater, "fetch_latest_github_release", lambda: ("9.9.9", "https://example.test/r"))
    monkeypatch.setattr(updater, "fetch_latest_pypi_version", lambda name: "9999.01.01" if name == "yt-dlp" else "0.0.1")
    monkeypatch.setattr(updater, "get_installed_version", lambda name: "1.0.0")

    rows = updater.check_updates(extension_dir=str(ext_dir))
    by_name = {r["name"]: r for r in rows}
    assert by_name["uni-dl"]["outdated"] is True
    assert by_name["浏览器插件"]["current"] == "1.0.0"
    assert by_name["浏览器插件"]["outdated"] is True
    assert by_name["yt-dlp"]["outdated"] is True
    assert by_name["gallery-dl"]["outdated"] is False


def test_sync_extension_files_cleans_stale_and_protects_unrelated_dir(tmp_path: Path):
    src = tmp_path / "src"
    (src / "icons").mkdir(parents=True)
    (src / "manifest.json").write_text(json.dumps({"name": "uni-dl 拖放下载器", "version": "0.5.0"}), encoding="utf-8")
    (src / "dock.js").write_text("console.log('new');", encoding="utf-8")
    (src / "icons" / "icon16.png").write_bytes(b"png")

    dest = tmp_path / "dest"
    previous = tmp_path / "old"
    previous.mkdir()
    (previous / "manifest.json").write_text(json.dumps({"name": "uni-dl 拖放下载器", "version": "0.4.0"}), encoding="utf-8")
    (previous / "old_obsolete.js").write_text("stale", encoding="utf-8")
    (previous / "modified.js").write_text("old", encoding="utf-8")
    updater.sync_extension_files(previous, dest)
    (dest / "modified.js").write_text("edited", encoding="utf-8")
    (dest / "user.js").write_text("mine", encoding="utf-8")

    copied = updater.sync_extension_files(src, dest)
    assert copied == 3
    assert updater.read_extension_version(dest) == "0.5.0"
    assert not (dest / "old_obsolete.js").exists()
    assert (dest / "user.js").read_text(encoding="utf-8") == "mine"
    assert (dest / "modified.js").read_text(encoding="utf-8") == "edited"
    assert (dest / "icons" / "icon16.png").is_file()

    # Refuse to overwrite an unrelated non-empty directory
    other = tmp_path / "unrelated"
    other.mkdir()
    (other / "notes.txt").write_text("important", encoding="utf-8")
    with pytest.raises(ValueError, match="不是 uni-dl 扩展目录"):
        updater.sync_extension_files(src, other)
    assert (other / "notes.txt").is_file()


def test_extension_manifest_with_invalid_browser_settings(tmp_path):
    (tmp_path / "manifest.json").write_text('{"browser_specific_settings":"invalid"}', encoding="utf8")
    assert not updater.is_firefox_extension_dir(tmp_path)
    assert not updater.is_unidl_extension_dir(tmp_path)
    assert updater.read_extension_version(tmp_path) == ""


def test_extract_extension_zip_blocks_zip_slip_and_syncs_valid_zip(tmp_path: Path):
    bad_zip = tmp_path / "bad.zip"
    with zipfile.ZipFile(bad_zip, "w") as zf:
        zf.writestr("../evil.txt", "boom")
    with pytest.raises(ValueError, match="不安全路径"):
        updater.extract_extension_zip_safely(bad_zip, tmp_path / "out_bad")

    good_zip = tmp_path / "good.zip"
    with zipfile.ZipFile(good_zip, "w") as zf:
        zf.writestr("uni-dl-ext/manifest.json", json.dumps({"name": "uni-dl 拖放下载器", "version": "0.6.0"}))
        zf.writestr("uni-dl-ext/dock.js", "console.log('ok');")
        zf.writestr("uni-dl-ext/dock/cards.js", "// card rules")
        zf.writestr("uni-dl-ext/sites/generic.js", "// generic parser")
    dest = tmp_path / "out_good"
    ver, count = updater.extract_extension_zip_safely(good_zip, dest)
    assert ver == "0.6.0"
    assert count == 4
    assert (dest / "dock.js").is_file()
    assert (dest / "dock/cards.js").read_bytes() == b"// card rules"
    assert (dest / "sites/generic.js").read_bytes() == b"// generic parser"


def test_upgrade_extension_syncs_custom_dir_from_bundled(tmp_path: Path, monkeypatch):
    bundled = tmp_path / "bundled"
    bundled.mkdir()
    (bundled / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": "0.4.9"}), encoding="utf-8")
    (bundled / "background.js").write_text("// v0.4.9", encoding="utf-8")

    custom = tmp_path / "custom_ext"
    custom.mkdir()
    (custom / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": "0.4.4"}), encoding="utf-8")

    monkeypatch.setattr(updater, "find_bundled_extension_dir", lambda: bundled)
    monkeypatch.setattr(updater, "find_editable_repo_root", lambda: None)

    res, changed, out_dir = updater.upgrade_extension(target_dir=str(custom), force_remote=False)
    assert res.ok is True
    assert changed is True
    assert res.before == "0.4.4"
    assert res.after == "0.4.9"
    assert Path(out_dir) == custom.resolve()
    assert updater.read_extension_version(custom) == "0.4.9"

    # A bundled version that lags behind the separately installed extension must not replace it.
    (bundled / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": "0.4.8"}))
    res, changed, _ = updater.upgrade_extension(target_dir=str(custom))
    assert res.ok and not changed
    assert updater.read_extension_version(custom) == "0.4.9"


def test_sync_preserves_legacy_user_files_and_rolls_back_failed_install(tmp_path, monkeypatch):
    src, dest = tmp_path / "src", tmp_path / "dest"
    for folder, ver in ((src, "2.0"), (dest, "1.0")):
        folder.mkdir()
        (folder / "manifest.json").write_text(json.dumps({"name": "uni-dl", "version": ver}))
        (folder / "dock.js").write_text(ver)
    (dest / "notes.txt").write_text("personal")
    replace = Path.replace

    def fail_manifest(self, target):
        if target == dest / "manifest.json":
            raise PermissionError("busy")
        return replace(self, target)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "replace", fail_manifest)
        with pytest.raises(PermissionError):
            updater.sync_extension_files(src, dest)
    assert (dest / "dock.js").read_text() == "1.0"
    assert updater.read_extension_version(dest) == "1.0"
    assert not (dest / extension_files._FILE_INDEX).exists()
    updater.sync_extension_files(src, dest)
    assert (dest / "notes.txt").read_text() == "personal"
    assert (dest / "dock.js").read_text() == "2.0"


def test_is_firefox_extension_dir_and_startup_auto_update(tmp_path: Path, monkeypatch):
    ff_dir = tmp_path / "ff_ext"
    ff_dir.mkdir()
    (ff_dir / "manifest.json").write_text(
        json.dumps(
            {
                "name": "uni-dl",
                "version": "0.5.0",
                "browser_specific_settings": {"gecko": {"id": "uni-dl@kkchara.github.io"}},
            }
        ),
        encoding="utf-8",
    )
    assert updater.is_firefox_extension_dir(ff_dir) is True

    # Up-to-date startup check does nothing and requests no restart
    monkeypatch.setattr(updater, "fetch_latest_github_release", lambda timeout=4.0: ("0.0.1", "https://example.test"))
    monkeypatch.setattr(updater, "fetch_latest_pypi_version", lambda name, timeout=4.0: "0.0.1")
    monkeypatch.setattr(updater, "get_installed_version", lambda name: "9.9.9")
    res_noop = updater.perform_startup_update()
    assert res_noop["updated"] is False
    assert res_noop["restart_needed"] is False

    # Outdated self with defer_self_upgrade=True schedules deferred upgrade & restart
    monkeypatch.setattr(updater, "fetch_latest_github_release", lambda timeout=4.0: ("9.9.9", "https://example.test"))
    res_defer = updater.perform_startup_update(defer_self_upgrade=True)
    assert res_defer["deferred_self_upgrade"] is True
    assert res_defer["restart_needed"] is True
