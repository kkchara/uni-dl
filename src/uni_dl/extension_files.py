"""Validate and install bundled or downloaded browser extension files."""

from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path

from . import __version__, releases
from .versions import is_newer_version

_FILE_INDEX = ".uni-dl-files.json"


def _manifest(path: Path) -> dict:
    manifest = path / "manifest.json"
    if not manifest.is_file():
        return {}
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def is_firefox_extension_dir(path: Path) -> bool:
    settings = _manifest(path).get("browser_specific_settings")
    return isinstance(settings, dict) and isinstance(settings.get("gecko"), dict)


def read_extension_version(ext_dir: Path | str | None) -> str:
    if not ext_dir:
        return ""
    return str(_manifest(Path(ext_dir)).get("version") or "").strip()


def is_unidl_extension_dir(path: Path) -> bool:
    return "uni-dl" in str(_manifest(path).get("name") or "").lower()


def _is_dir_effectively_empty(path: Path) -> bool:
    return not path.exists() or not any(path.iterdir())


def _should_skip_ext_rel(rel: Path) -> bool:
    skip_parts = {".git", "__pycache__"}
    if any(p in skip_parts for p in rel.parts):
        return True
    name = rel.name
    return name in {".DS_Store", "Thumbs.db", _FILE_INDEX} or name.endswith(".tmp")


def _file_digest(path: Path) -> str:
    with path.open("rb") as fp:
        return hashlib.file_digest(fp, "sha256").hexdigest()


def _managed_files(dest: Path) -> dict[Path, str]:
    """Only a prior successful sync can establish ownership. Legacy files are left alone."""
    try:
        index = json.loads((dest / _FILE_INDEX).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(index, dict):
        return {}
    files = {}
    for key, digest in index.items():
        rel = Path(key)
        if rel.anchor or not rel.parts or ".." in rel.parts or _should_skip_ext_rel(rel):
            continue
        if isinstance(digest, str) and len(digest) == 64:
            files[rel] = digest
    return files


def sync_extension_files(
    src_dir: Path, dest_dir: Path, *, rollback: bool = False, validate: Callable[[], None] | None = None,
) -> int:
    """Safely mirror validated uni-dl extension files from src_dir to dest_dir."""
    src = src_dir.expanduser().resolve()
    dest = dest_dir.expanduser().resolve()
    if not is_unidl_extension_dir(src):
        raise ValueError(f"源目录不是有效的 uni-dl 扩展目录：{src}")
    if src == dest:
        if validate:
            validate()
        return 0
    if dest.exists() and not _is_dir_effectively_empty(dest) and not is_unidl_extension_dir(dest):
        raise ValueError(f"目标目录已存在且不是 uni-dl 扩展目录，为避免误覆盖已中止：{dest}")

    if src in dest.parents or dest in src.parents:
        raise ValueError("扩展源目录和目标目录不能相互包含")
    incoming, installed = read_extension_version(src), read_extension_version(dest)
    if not incoming or (not rollback and is_newer_version(incoming, installed)):
        raise ValueError(f"拒绝将扩展从 {installed} 降级至 {incoming or '未知版本'}")

    dest.mkdir(parents=True, exist_ok=True)
    previous = _managed_files(dest)
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".uni-dl-sync-") as temp:
        staged, backup = Path(temp) / "new", Path(temp) / "previous"
        files = {}
        for item in sorted(src.rglob("*")):
            rel = item.relative_to(src)
            if _should_skip_ext_rel(rel) or not item.is_file():
                continue
            if item.resolve() != item:
                raise ValueError(f"扩展源文件不能是链接：{rel}")
            target = staged / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, target)
            files[rel] = _file_digest(target)
        (staged / _FILE_INDEX).write_text(
            json.dumps({p.as_posix(): h for p, h in files.items()}, indent=2), encoding="utf-8"
        )

        # Keep unknown files and user-modified obsolete files, even on first upgrade.
        stale = []
        for rel in previous.keys() - files.keys():
            target = dest / rel
            if target.resolve() == target and target.is_file() and _file_digest(target) == previous[rel]:
                stale.append(rel)
        # Prepare every backup before publishing anything. Switch manifest last.
        manifest = Path("manifest.json")
        changes = [rel for rel in files if rel != manifest] + stale + [Path(_FILE_INDEX), manifest]
        for rel in changes:
            target = dest / rel
            if target.resolve() != target or (target.exists() and not target.is_file()):
                raise ValueError(f"扩展目标路径无效：{rel}")
            if target.is_file():
                (backup / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(target, backup / rel)
        if installed and installed != incoming and not rollback:
            if dest == (releases.app_dir() / "extension").resolve():
                # Back up managed files only. User files and unpacked development
                # directories never enter the backup.
                archive = releases.app_dir() / "backup" / "extension.zip"
                archive.parent.mkdir(parents=True, exist_ok=True)
                snapshot = Path(temp) / "previous.zip"
                with zipfile.ZipFile(snapshot, "w", zipfile.ZIP_DEFLATED) as out:
                    for rel in set(previous) | {manifest, Path(_FILE_INDEX)}:
                        source = dest / rel
                        if source.resolve() == source and source.is_file():
                            out.write(source, rel.as_posix())
                snapshot.replace(archive)
        applied = []
        try:
            for rel in changes:
                target = dest / rel
                if rel in stale:
                    target.unlink()
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    (staged / rel).replace(target)
                applied.append(rel)
            # The service must accept the new extension before discarding the
            # original files. A failed health check rolls back the same set.
            if validate:
                validate()
        except BaseException:
            for rel in reversed(applied):
                if (backup / rel).exists():
                    (backup / rel).replace(dest / rel)
                else:
                    (dest / rel).unlink(missing_ok=True)
            raise
        return len(files)


def extract_extension_zip_safely(zip_path: Path, dest_dir: Path) -> tuple[str, int]:
    """Extract a uni-dl extension zip safely (blocking Zip Slip) and sync into dest_dir."""
    with tempfile.TemporaryDirectory(prefix="unidl-ext-") as tmp:
        stage = Path(tmp).resolve()
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member in zf.infolist():
                if member.is_dir():
                    continue
                rel = Path(member.filename.replace("\\", "/"))
                if rel.is_absolute() or ".." in rel.parts:
                    raise ValueError(f"压缩包包含不安全路径，已中止解压：{member.filename}")
                out_path = (stage / rel).resolve()
                try:
                    out_path.relative_to(stage)
                except ValueError as exc:
                    raise ValueError(f"压缩包路径越界，已中止解压：{member.filename}") from exc
                out_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(member, "r") as src_fp, open(out_path, "wb") as dst_fp:
                    shutil.copyfileobj(src_fp, dst_fp)

        ext_root: Path | None = stage if is_unidl_extension_dir(stage) else None
        if ext_root is None:
            for child in sorted(stage.iterdir()):
                if child.is_dir() and is_unidl_extension_dir(child):
                    ext_root = child
                    break
        if ext_root is None:
            raise ValueError("压缩包内未找到有效的 uni-dl 扩展 manifest.json")
        copied = sync_extension_files(ext_root, dest_dir)
        return read_extension_version(dest_dir), copied


def download_extension_zip_to_dir(zip_url: str, dest_dir: Path, timeout: float = 30.0) -> tuple[str, int]:
    """Download the latest release extension zip and safely sync into dest_dir."""
    with tempfile.TemporaryDirectory(prefix="unidl-extdl-") as tmp:
        zip_path = Path(tmp) / "uni-dl-extension.zip"
        req = urllib.request.Request(zip_url, headers={"User-Agent": f"uni-dl/{__version__}"})
        with releases.open_update(req, timeout=timeout) as resp, open(zip_path, "wb") as fp:
            shutil.copyfileobj(resp, fp)
        return extract_extension_zip_safely(zip_path, dest_dir)
