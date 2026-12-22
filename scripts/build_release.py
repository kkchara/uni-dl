"""Build a matched, checksummed release set without uploading anything."""

import argparse
import hashlib
import json
import subprocess
import tempfile
import tomllib
import zipfile
from pathlib import Path

from build_extensions import FIREFOX_EXCLUDE, build_packages
from build_windows import build

ROOT = Path(__file__).resolve().parents[1]


def build_release(out: Path, tag: str) -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))["project"]["version"]
    if tag != f"v{version}" or json.loads((ROOT / "extension/manifest.json").read_bytes())["version"] != version:
        raise ValueError("Tag, Python project and extension versions must agree")
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as temp:
        stage = Path(temp)
        subprocess.run(["uv", "build", "--wheel", "--out-dir", str(stage)], check=True, cwd=ROOT)
        wheel = next(stage.glob("*.whl"))
        packages = build_packages(stage)
        with zipfile.ZipFile(wheel) as archive:
            if f'__version__ = "{version}"' not in archive.read("uni_dl/__init__.py").decode():
                raise ValueError("CLI version mismatch")
            for platform, path in packages.items():
                with zipfile.ZipFile(path) as extension:
                    if extension.testzip() or json.loads(extension.read("manifest.json"))["version"] != version:
                        raise ValueError("Extension version mismatch")
                    for script in (ROOT / "extension").rglob("*.js"):
                        rel = script.relative_to(ROOT / "extension").as_posix()
                        if platform == "firefox" and rel in FIREFOX_EXCLUDE:
                            continue
                        if archive.read("uni_dl/_extension/" + rel) != extension.read(rel):
                            raise ValueError(f"Bundled script mismatch: {rel}")
        exe = build(wheel, stage)
        files = [wheel, *packages.values(), exe]
        sums = stage / "checksums.sha256"
        sums.write_text("".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in files),
                        encoding="ascii", newline="\n")
        for path in [*files, sums]:
            path.replace(out / path.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--out", type=Path, default=ROOT / "dist/release")
    args = parser.parse_args()
    build_release(args.out.resolve(), args.tag)
