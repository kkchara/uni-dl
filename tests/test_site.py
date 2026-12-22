"""Check the Pages build, its extension boundary and downloadable sample ZIP."""

import json
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def test_playground_build(tmp_path):
    subprocess.run(
        [sys.executable, ROOT / "scripts/build_site.py", "--out", tmp_path],
        cwd=ROOT, check=True,
    )
    ext = ROOT / "extension"
    version = json.loads((ext / "manifest.json").read_bytes())["version"]
    assert f'data-version="{version}"' in (tmp_path / "index.html").read_text(encoding="utf8")
    for page in ("index.html", "try.html"):
        html = (tmp_path / page).read_text(encoding="utf8")
        for ref in re.findall(r'(?:src|href)="([^"]+)"', html):
            if not ref.startswith(("https://", "#", "./")):
                assert (tmp_path / ref).is_file(), ref
    assert not (tmp_path / "background.js").exists()
    demo = (tmp_path / "dock.js").read_text(encoding="utf8")
    assert "UniDLDock.createTargets = " in demo and "UniDLDock.styles = " in demo
    assert "UNIDL_FILE_CLICK" not in demo
    assert (tmp_path / "mp4_audio.js").read_bytes() == (ext / "mp4_audio.js").read_bytes()
    assert 'mode: "closed"' in (ext / "dock.js").read_text(encoding="utf8")
    assert 'newHost.attachShadow({ mode: "open" })' in (tmp_path / "dock.js").read_text(encoding="utf8")
    if shutil.which("node"):
        for script in tmp_path.glob("*.js"):
            subprocess.run(["node", "--input-type=module", "--check"], input=script.read_bytes(), check=True)


@pytest.mark.skipif(not shutil.which("node"), reason="requires Node")
def test_playground_zip(tmp_path):
    shutil.copyfile(ROOT / "site/zip.js", tmp_path / "zip.mjs")
    subprocess.run(["node", "--input-type=module", "-e", """
        import { bundle } from './zip.mjs';
        import { writeFileSync } from 'node:fs';
        const zip = await bundle([
          {name:'wave.jpg', blob:new Blob([Uint8Array.of(0,1,254,255)])},
          {name:'orbit-frame.png', blob:new Blob(['frame'])}
        ]);
        writeFileSync('selection.zip', new Uint8Array(await zip.arrayBuffer()));
    """], cwd=tmp_path, check=True)
    with zipfile.ZipFile(tmp_path / "selection.zip") as z:
        assert z.testzip() is None
        assert z.read("wave.jpg") == bytes([0, 1, 254, 255])
        assert z.read("orbit-frame.png") == b"frame"
