"""Windows uv environment replacement. Only the external coordinator may enter a swap."""

from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from .extension_files import read_extension_version

_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_LAUNCHERS = ("udl.exe", "udl-daemon.exe")


def run(cmd, *, env=None, timeout=30) -> str:
    result = subprocess.run(cmd, env=env, capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout,
                            creationflags=_NO_WINDOW, encoding="utf-8", errors="replace")
    if result.returncode:
        detail = (result.stderr or result.stdout).strip().splitlines()
        raise RuntimeError(detail[-1][:400] if detail else f"{Path(cmd[0]).name} exit {result.returncode}")
    return result.stdout.strip()


def _plain(path: Path) -> Path:
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError(f"工具路径含重定向，已中止更新：{path}")
    return path


@dataclass(frozen=True)
class Tool:
    root: Path
    bin: Path

    @property
    def site(self) -> Path:
        return self.root / "Lib/site-packages"

    @property
    def python(self) -> Path:
        return self.root / "Scripts/python.exe"

    @property
    def extension(self) -> Path:
        return self.site / "uni_dl/_extension"

    @classmethod
    def locate(cls, uv: str, target: Path) -> Tool:
        root = _plain(Path(run([uv, "tool", "dir"])) / "uni-dl")
        folder = _plain(Path(run([uv, "tool", "dir", "--bin"])))
        if (root != target or Path(sys.executable).resolve().is_relative_to(root)
                or folder.is_relative_to(root)):
            raise RuntimeError("uv 目标环境与当前安装不一致，已停止更新")
        return cls(root, folder)

    def check_receipt(self) -> None:
        receipt = tomllib.loads(_plain(self.root / "uv-receipt.toml").read_text(encoding="utf-8"))["tool"]
        if [r.get("name") for r in receipt["requirements"]] != ["uni-dl"]:
            raise ValueError("未知的 uv 工具目录")
        if any(r.get("editable") for r in receipt["requirements"]):
            raise ValueError("开发环境请从源码仓库更新")
        entries = {Path(e["install-path"]) for e in receipt["entrypoints"]}
        expected = {_plain(self.bin / name) for name in _LAUNCHERS}
        if entries != expected:
            raise ValueError("uv 启动器路径不匹配")
        for launcher in expected:
            owner = _plain(self.root / "Scripts" / launcher.name)
            if launcher.exists() and (not owner.is_file() or launcher.read_bytes() != owner.read_bytes()):
                raise ValueError("启动器已由其他安装管理")

    def fingerprint(self) -> dict:
        return {d.name: d.version for d in importlib.metadata.distributions(path=[str(self.site)])}

    def verify(self, version: str) -> None:
        self.check_receipt()
        if run([self.bin / "udl.exe", "--version"]) != "uni-dl " + version:
            raise RuntimeError("命令行版本验证失败")
        probe = ("import sys, json, uni_dl, uni_dl.cli, uni_dl.daemon, yt_dlp, gallery_dl, curl_cffi; "
                 "print(json.dumps([sys.prefix, uni_dl.__version__]))")
        prefix, found = json.loads(run([self.python, "-I", "-c", probe]))
        if Path(prefix) != self.root or found != version or read_extension_version(self.extension) != version:
            raise RuntimeError("解释器、程序与内置扩展版本不匹配")

    def wait_free(self, timeout=8.0) -> None:
        """Probe Windows image locks without modifying a single byte."""
        paths = [self.bin / name for name in _LAUNCHERS]
        paths += list((self.root / "Scripts").glob("*.exe"))
        # uv can hard-link dependencies across unrelated environments. A mapped
        # copy in another tool doesn't own this environment's launcher.
        paths += [p for p in self.site.rglob("*") if p.suffix.lower() in (".dll", ".pyd")
                  and p.stat().st_nlink == 1]
        deadline = time.monotonic() + timeout
        for path in paths:
            while path.exists():
                try:
                    with _plain(path).open("r+b"):
                        break
                except OSError as exc:
                    if time.monotonic() >= deadline:
                        raise RuntimeError(f"{path.name} 仍被占用或不可写，保留原安装") from exc
                    time.sleep(.15)


def install(uv: str, tool: Tool, wheel: Path, *, staged: bool, digest: str) -> None:
    """Install only into a vacant location. Never let uv uninstall a working environment."""
    if tool.root.exists() or any((tool.bin / name).exists() for name in _LAUNCHERS):
        raise FileExistsError("安装目录或启动器未释放")
    if hashlib.sha256(wheel.read_bytes()).hexdigest() != digest:
        raise ValueError("更新包在校验后发生变化")
    env = dict(os.environ, UV_TOOL_DIR=str(tool.root.parent), UV_TOOL_BIN_DIR=str(tool.bin),
               UV_PYTHON_DOWNLOADS="never", UV_NO_PROGRESS="1", UV_LINK_MODE="copy", PYTHONUTF8="1")
    # Resolve once before downtime. The final install must work from the warm cache.
    mode = "--upgrade" if staged else "--offline"
    run([uv, "tool", "install", mode, "--python", sys.executable, wheel], env=env, timeout=300 if staged else 90)


@contextmanager
def replacement(tool: Tool):
    """Rename, never recursively remove, the live install. Keep originals on rollback errors."""
    tool.check_receipt()
    tool.wait_free()
    env_backup = Path(tempfile.mkdtemp(prefix=".uni-dl-save-", dir=tool.root.parent))
    bin_backup = Path(tempfile.mkdtemp(prefix=".uni-dl-save-", dir=tool.bin))
    moves = []
    safe_to_clean = False
    try:
        # Withdraw the two public commands first so new invocations cannot
        # launch the old interpreter during the environment rename.
        paths = [(tool.bin / name, bin_backup / name) for name in _LAUNCHERS]
        paths.append((tool.root, env_backup / "original"))
        for source, backup in paths:
            if source.exists():
                _plain(source).rename(backup)
                moves.append((source, backup, True))
            else:
                moves.append((source, backup, False))
        yield
        safe_to_clean = True
    except BaseException:
        # A failed candidate is first moved aside, never merged with the old tree.
        try:
            for path, backup, existed in reversed(moves):
                if path.exists():
                    _plain(path).rename(backup.with_name("failed-" + backup.name))
                if existed:
                    backup.rename(path)
            safe_to_clean = True
        except OSError as exc:
            raise RuntimeError(f"恢复遇到占用，已保留原环境 {env_backup} 和启动器 {bin_backup}") from exc
        raise
    finally:
        if safe_to_clean:
            for folder, parent in ((env_backup, tool.root.parent), (bin_backup, tool.bin)):
                if folder.resolve().parent == parent and folder.name.startswith(".uni-dl-save-"):
                    shutil.rmtree(folder, ignore_errors=True)
