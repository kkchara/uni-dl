#!/usr/bin/env python3
"""Build Chrome/Edge and Firefox MV3 extension packages from the single `extension/` source."""

from __future__ import annotations

import argparse
import copy
import json
import zipfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
EXT_SRC = REPO_ROOT / "extension"

CHROME_EXCLUDE = {"background_firefox.html"}
FIREFOX_EXCLUDE = {"offscreen.html", "offscreen.js"}

FIREFOX_GECKO_ID = "uni-dl@kkchara.github.io"
FIREFOX_MIN_VERSION = "140.0"


def build_firefox_manifest(chrome_manifest: dict[str, Any]) -> dict[str, Any]:
    """Transform Chrome MV3 manifest into a Firefox 128+ MV3 manifest."""
    ff = copy.deepcopy(chrome_manifest)
    ff["permissions"] = [p for p in ff.get("permissions", []) if p not in {"offscreen", "downloads.ui"}]
    ff["background"] = {"page": "background_firefox.html"}
    ff["browser_specific_settings"] = {
        "gecko": {
            "id": FIREFOX_GECKO_ID,
            "strict_min_version": FIREFOX_MIN_VERSION,
            "data_collection_permissions": {
                "required": ["none"],
            },
        }
    }
    return ff


def _iter_source_files(src_dir: Path, exclude_names: set[str]) -> list[tuple[Path, str]]:
    files: list[tuple[Path, str]] = []
    for path in sorted(src_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(src_dir)
        if any(part in {".git", "__pycache__"} for part in rel.parts):
            continue
        if rel.name in {".DS_Store", "Thumbs.db", ".uni-dl-files.json"} or rel.name.endswith(".tmp"):
            continue
        rel_posix = rel.as_posix()
        if rel_posix in exclude_names or rel.name in exclude_names:
            continue
        files.append((path, rel_posix))
    return files


def _write_zip(
    zip_path: Path,
    src_dir: Path,
    manifest_override: dict[str, Any] | None,
    exclude_names: set[str],
) -> int:
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path, arcname in _iter_source_files(src_dir, exclude_names):
            if arcname == "manifest.json" and manifest_override is not None:
                zf.writestr(arcname, json.dumps(manifest_override, ensure_ascii=False, indent=2) + "\n")
            else:
                zf.write(file_path, arcname)
            count += 1
    return count


def build_packages(out_dir: Path, src_dir: Path = EXT_SRC) -> dict[str, Path]:
    chrome_manifest = json.loads((src_dir / "manifest.json").read_text(encoding="utf-8"))
    version = str(chrome_manifest["version"])
    firefox_manifest = build_firefox_manifest(chrome_manifest)

    chrome_zip = out_dir / f"uni-dl-extension-v{version}.zip"
    firefox_zip = out_dir / f"uni-dl-extension-firefox-v{version}.zip"

    _write_zip(chrome_zip, src_dir, None, CHROME_EXCLUDE)
    _write_zip(firefox_zip, src_dir, firefox_manifest, FIREFOX_EXCLUDE)

    return {"chrome": chrome_zip, "firefox": firefox_zip}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Package uni-dl Chrome/Edge and Firefox MV3 extensions.")
    p.add_argument("--out", default=str(REPO_ROOT / "dist"), help="Output directory for generated zip archives")
    args = p.parse_args(argv)

    built = build_packages(Path(args.out))
    for target, path in built.items():
        print(f"{target}: {path} ({path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
