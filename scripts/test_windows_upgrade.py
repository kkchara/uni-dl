"""Exercise actual Windows uv launchers in disposable homes, without touching the user's tool."""

import argparse
import base64
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

# Only the release feed and its bytes are local fixtures. The CLI, daemon,
# uv, process handoff, lock handling and rollback paths are the shipping code.
_FEED = r'''
import io, json, sys, urllib.request
from pathlib import Path
_feed = Path(sys.prefix).parent.parent / "feed"
_open = urllib.request.urlopen
def _local(request, *args, **kwargs):
    url = getattr(request, "full_url", request)
    if url.startswith("https://api.github.com/repos/kkchara/uni-dl/releases/latest"):
        return io.BytesIO((_feed / "latest.json").read_bytes())
    if url.startswith("https://github.com/kkchara/uni-dl/releases/download/"):
        return io.BytesIO((_feed / url.split("/")[-1]).read_bytes())
    if url.startswith("https://pypi.org/"):
        return io.BytesIO(b'{"info":{"version":"0.0.0"}}')
    return _open(request, *args, **kwargs)
urllib.request.urlopen = _local
'''


def fixture(wheel, folder, source, version, broken=False):
    """Create a private lower version of the same code or an unhealthy test service."""
    dest = folder / f"uni_dl-{version}-py3-none-any.whl"
    records = []
    with zipfile.ZipFile(wheel) as old, zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as new:
        for name in old.namelist():
            if name.endswith("/RECORD"):
                continue
            data = old.read(name)
            name = name.replace("uni_dl-" + source + ".dist-info/", "uni_dl-" + version + ".dist-info/")
            if name.endswith(("/METADATA", "uni_dl/__init__.py", "_extension/manifest.json")):
                data = data.replace(source.encode(), version.encode())
            if broken and name == "uni_dl/daemon.py":
                data = data.replace(b'if __name__ == "__main__":', b'if __name__ == "__main__":\n    raise SystemExit(17)')
                assert b"SystemExit(17)" in data
            new.writestr(name, data)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
            records.append(f"{name},sha256={digest},{len(data)}\n")
        record = f"uni_dl-{version}.dist-info/RECORD"
        new.writestr(record, "".join(records) + record + ",,\n")
    return dest


def exercise(home, wheel, mode, offline, previous=None):
    feed = home / "feed"
    home.mkdir()
    feed.mkdir()
    version = wheel.name.split("-")[1]
    parts = version.split(".")
    before = ".".join(parts[:-1] + [str(int(parts[-1]) - 1), "99"])
    if mode == "setup" and previous:
        old = previous.resolve()
        before = old.name.split("-")[1]
    else:
        old = fixture(wheel, home, version, before)
    automatic = mode.startswith("automatic")
    if mode.endswith("rollback"):
        candidate = fixture(wheel, feed, version, version, broken=True)
    else:
        candidate = Path(shutil.copyfile(wheel, feed / wheel.name))
    digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
    (feed / "checksums.sha256").write_text(digest + "  " + candidate.name + "\n", encoding="ascii")
    (feed / "latest.json").write_text(json.dumps({
        "tag_name": "v" + version, "assets": [{"name": candidate.name}]}), encoding="utf8")
    tools, bin_dir = home / "tools", home / "bin"
    app = home / "Local/uni-dl"
    uv = str(Path(shutil.which("uv")).resolve())
    host_python = Path(sys._base_executable).resolve()
    env = {k: v for k, v in os.environ.items() if k.upper() != "PSMODULEPATH"
           and not k.startswith(("UNIDL_", "PYTEST_", "PYTHON", "VIRTUAL_ENV", "UV_TOOL_"))}
    cache = subprocess.check_output([uv, "cache", "dir"], text=True).strip()
    env.update(USERPROFILE=str(home), HOME=str(home), LOCALAPPDATA=str(home / "Local"),
               APPDATA=str(home / "Roaming"), UV_TOOL_DIR=str(tools), UV_TOOL_BIN_DIR=str(bin_dir),
               UV_CACHE_DIR=cache, UV_PYTHON_DOWNLOADS="never", UV_NO_PROGRESS="1",
               PYTHONUTF8="1", NO_PROXY="127.0.0.1,localhost", TEMP=str(home / "tmp"), TMP=str(home / "tmp"))
    env["PATH"] = str(bin_dir) + os.pathsep + os.environ["PATH"]
    if offline:
        env["UV_OFFLINE"] = "1"
    for directory in [home / ".uni-dl", home / "tmp", home / "Local", home / "Roaming", bin_dir]:
        directory.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    assert port != 17890
    config = home / ".uni-dl/config.json"
    config.write_text(json.dumps(dict(host="127.0.0.1", port=port, download_dir=str(home / "files"),
                                      token="fixture-only", auto_update_on_start=automatic)), encoding="utf8")

    def run(*args, check=True):
        proc = subprocess.run(args, cwd=home, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                              encoding="utf8", errors="replace", timeout=360)
        if check and proc.returncode:
            raise RuntimeError(f"{args[0]} failed: {proc.stdout[-1200:]} {proc.stderr[-1200:]}")
        return proc.stdout.strip()

    def api(path, post=False):
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/" + path, method="POST" if post else "GET",
                                     headers={"Authorization": "Bearer fixture-only"})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=2) as response:
            return json.load(response)

    if Path(run(uv, "tool", "dir")) != tools or Path(run(uv, "tool", "dir", "--bin")) != bin_dir:
        raise RuntimeError("uv isolation failed")
    run(uv, "tool", "install", "--python", host_python, old)
    cli = bin_dir / "udl.exe"
    root = tools / "uni-dl"
    python = root / "Scripts/python.exe"
    if Path(run(python, "-c", "from uni_dl.config import CONFIG_FILE; print(CONFIG_FILE)")) != config:
        raise RuntimeError("profile isolation failed")
    assert run(cli, "--version") == "uni-dl " + before
    bound = Path(run(cli, "ext", "--sync", "--wheel", old, "--path"))
    assert bound == app / "extension", (bound, app)
    if mode != "setup":
        (root / "Lib/site-packages/sitecustomize.py").write_text(_FEED, encoding="utf-8")
    (root / "original.txt").write_text("keep", encoding="utf8")
    (app / "extension/private.txt").write_text("keep", encoding="utf8")
    if automatic:
        # Launch the actual daemon, independent of login registration.
        initial = subprocess.Popen([bin_dir / "udl-daemon.exe"], env=env, cwd=home,
                                   creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        run(cli, "serve", "--bg")
    blocker = None
    result = app / "updates/last-update.json"
    try:
        for _ in range(80):
            try:
                first = api("health")
                break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError("isolated service did not start")
        assert first["version"] == before
        if mode == "manual":
            latest = feed / "latest.json"
            response = latest.read_bytes()
            latest.write_text(json.dumps({"tag_name": "v" + before}), encoding="utf-8")
            run(cli, "update", "--self")
            assert api("health")["pid"] == first["pid"] and (root / "original.txt").exists()
            latest.write_bytes(response)
        if mode == "locked":
            blocker = subprocess.Popen([python, "-c", "import sys;print('ready',flush=True);sys.stdin.readline()"],
                                       env=env, cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            assert blocker.stdout.readline().strip() == "ready"
        if mode == "setup":
            script = feed / "install.ps1"
            script.write_text((Path(__file__).resolve().parents[1] / "install.ps1").read_text(encoding="utf-8-sig"),
                              encoding="utf-8-sig")
            run("powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-File", script, "-Setup",
                "-SkipNode", "-NoAutostart")
        elif not automatic:
            print(mode, run(cli, "update", *([] if mode == "manual" else ["--self"])), flush=True)
        deadline = time.monotonic() + 150
        while time.monotonic() < deadline:
            if result.is_file():
                final = json.loads(result.read_bytes())
                if final["state"] in ("failed", "success"):
                    break
            time.sleep(.2)
        else:
            raise TimeoutError("no terminal update result")
        print(mode, final, flush=True)
        success = mode in ("manual", "automatic", "setup")
        assert final["state"] == ("success" if success else "failed"), final
        if mode == "locked":
            assert "python.exe" in final["detail"]
        if mode.endswith("rollback"):
            assert "服务启动" in final["detail"]
        expected = version if success else before
        assert run(cli, "--version") == f"uni-dl {expected}"
        assert root.joinpath("Lib/site-packages/uni_dl/__init__.py").is_file()
        assert root.joinpath("original.txt").exists() == (not success)
        assert json.loads((app / "extension/manifest.json").read_bytes())["version"] == expected
        assert (app / "extension/private.txt").read_text() == "keep"
        assert (app / "updates/installed.json").is_file()
        assert Path(run(cli, "ext", "--saved-wheel", "current")).name == f"uni_dl-{expected}-py3-none-any.whl"
        health = api("health")
        assert health["version"] == expected and health["pid"] != first["pid"]
        assert not health["updating"] and api("tasks")["active_count"] == 0
        print(f"PASS {mode}: CLI, daemon, extension and cache {expected}", flush=True)
    finally:
        if blocker:
            blocker.communicate("\n", timeout=5)
        try:
            api("shutdown", True)
        except OSError:
            pass
        if automatic:
            initial.wait(timeout=10)
        time.sleep(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--previous", type=Path, help="Prior release wheel for Setup migration only")
    parser.add_argument("--case", choices=["manual", "automatic", "locked", "rollback", "automatic-rollback",
                                           "setup"], action="append")
    args = parser.parse_args()
    if os.name != "nt":
        raise SystemExit("This integration test requires Windows.")
    with tempfile.TemporaryDirectory(prefix="uni-dl-real-uv-") as tmp:
        for case in args.case or ["manual", "automatic", "locked", "rollback", "automatic-rollback", "setup"]:
            exercise(Path(tmp).resolve(strict=True) / case, args.wheel.resolve(), case, args.offline, args.previous)
