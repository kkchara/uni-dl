"""Assemble Pages without shipping any extension background services."""
import argparse
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / "extension"


def build(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        raise ValueError("Choose an empty output directory")
    shutil.copytree(ROOT / "site", out, dirs_exist_ok=True)
    shared = ROOT / "src/uni_dl/setup"
    shutil.copyfile(shared / "install.js", out / "install.js")
    shutil.copyfile(shared / "mark.webp", out / "assets/mark.webp")
    # Scope the shim to the demo. Do not install it on the window or change the
    # extension's real Shadow DOM. Only the sample page can style this open copy.
    manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf8"))
    scripts = next(entry["js"] for entry in manifest["content_scripts"] if "dock.js" in entry.get("js", []))
    dock = "\n".join((EXT / path).read_text(encoding="utf8") for path in scripts)
    marker = 'newHost.attachShadow({ mode: "closed" })'
    if dock.count(marker) != 1:
        raise ValueError("Check the demo's dock mount point")
    dock = dock.replace(marker, 'newHost.attachShadow({ mode: "open" })')
    (out / "dock.js").write_text("export function installDock(chrome) {\n" + dock + "\n}\n", encoding="utf8")
    shutil.copyfile(EXT / "mp4_audio.js", out / "mp4_audio.js")
    version = manifest["version"]
    page = out / "index.html"
    page.write_text(page.read_text(encoding="utf8").replace("{{version}}", version), encoding="utf8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    build(parser.parse_args().out)
