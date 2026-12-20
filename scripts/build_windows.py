"""Build the Windows bootstrapper with Windows' .NET Framework and one local wheel."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import tomllib
import zipfile

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / "scripts/windows"


def build(wheel: Path, out: Path) -> Path:
    version = json.loads((ROOT / "extension/manifest.json").read_bytes())["version"]
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))["project"]
    package_name = project["name"].replace("-", "_")
    if wheel.name != f"{package_name}-{version}-py3-none-any.whl" or version != project["version"]:
        raise ValueError("Build a wheel matching the extension version first")
    with zipfile.ZipFile(wheel) as package:
        if package.testzip() or json.loads(package.read("uni_dl/_extension/manifest.json"))["version"] != version:
            raise ValueError("Invalid bundled extension")
        for path in (ROOT / "src/uni_dl/setup").iterdir():
            if path.is_file() and package.read("uni_dl/setup/" + path.name) != path.read_bytes():
                raise ValueError("Stale guide asset")
    framework = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319"
    out.mkdir(parents=True, exist_ok=True)
    exe = out / "uni-dl-Setup.exe"
    logo = ROOT / "extension/icons/icon128.png"
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        # Win32 ICO directory with one PNG entry, no icon conversion dependency.
        png = logo.read_bytes()
        icon = work / "logo.ico"
        icon.write_bytes(struct.pack("<HHHBBBBHHII", 0, 1, 1, 128, 128, 0, 0, 1, 32, len(png), 22) + png)
        script = work / "install.ps1"
        # Windows PowerShell 5.1 needs a BOM for Chinese strings.
        script.write_text((ROOT / "install.ps1").read_text(encoding="utf-8-sig"), encoding="utf-8-sig")
        meta = work / "App.cs"
        meta.write_text('using System.Reflection;\n[assembly: AssemblyTitle("uni-dl Setup")]\n'
                        f'[assembly: AssemblyVersion("{version}")]\n', encoding="utf-8")
        subprocess.run([
            framework / "csc.exe", "/nologo", "/target:winexe", "/optimize+", "/codepage:65001",
            f"/out:{exe}", f"/win32icon:{icon}", f"/reference:{framework / 'System.Xaml.dll'}",
            *(f"/reference:{framework / 'WPF' / (lib + '.dll')}"
              for lib in ("WindowsBase", "PresentationCore", "PresentationFramework")),
            f"/resource:{UI / 'Setup.xaml'},ui", f"/resource:{script},install.ps1",
            f"/resource:{logo},icon", f"/resource:{wheel},{wheel.name}", UI / "Setup.cs", meta,
        ], check=True)
    return exe


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheel", required=True, type=Path)
    parser.add_argument("--out", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    result = build(args.wheel, args.out)
    print(f"{result} ({result.stat().st_size:,} bytes)")
