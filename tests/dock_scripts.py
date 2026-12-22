"""Run the same ordered, isolated scripts as the extension on offline test pages."""

import json
from pathlib import Path

EXT = Path(__file__).resolve().parents[1] / "extension"
MANIFEST = json.loads((EXT / "manifest.json").read_bytes())
DOCK_FILES = next(entry["js"] for entry in MANIFEST["content_scripts"] if "dock.js" in entry.get("js", []))
DOCK_TAGS = "\n".join(f'<script src="{name}"></script>' for name in DOCK_FILES)


def dock_source():
    return "\n".join((EXT / name).read_text(encoding="utf8") for name in DOCK_FILES)
