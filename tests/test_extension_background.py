"""Exercise the extension's public message protocol against offline browser doubles."""

import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(not shutil.which("node"), reason="Node.js required")
def test_extension_background():
    suite = Path(__file__).with_name("extension_background.mjs")
    subprocess.run(["node", str(suite)], check=True, timeout=25)
