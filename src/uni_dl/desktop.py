"""Native directory choosers and file manager integration for the local daemon."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import Future
from pathlib import Path

from .engines.base import NO_WINDOW_FLAGS


def open_directory(path: str) -> None:
    p = Path(path).expanduser().resolve()
    p.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(str(p))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(p)])
    elif shutil.which("xdg-open"):
        subprocess.Popen(["xdg-open", str(p)])
    else:
        raise RuntimeError("未找到 xdg-open，请手动打开目录：" + str(p))


def reveal_in_file_manager(target_path: str, fallback_dir: str = "") -> str:
    """Open the OS file manager and select/highlight the downloaded file when possible."""
    candidate = Path(target_path).expanduser() if target_path else None
    if candidate and candidate.is_file():
        resolved = candidate.resolve()
        if sys.platform == "win32":
            # Pass unquoted /select, followed by quoted path so explorer.exe handles spaces/commas reliably.
            subprocess.Popen(f'explorer.exe /select,"{resolved}"')
            return str(resolved)
        if sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(resolved)])
            return str(resolved)
        if shutil.which("xdg-open"):
            subprocess.Popen(["xdg-open", str(resolved.parent)])
            return str(resolved)
        raise RuntimeError("未找到 xdg-open，请手动查看：" + str(resolved))

    target_dir = Path(fallback_dir).expanduser() if fallback_dir else (candidate.parent if candidate else None)
    if target_dir and target_dir.exists():
        resolved_dir = target_dir.resolve()
        open_directory(str(resolved_dir))
        return str(resolved_dir)
    raise FileNotFoundError("文件或所在目录已不存在（可能已被移动或删除）")


def _open_picker(initial: str, title: str) -> subprocess.Popen[str]:
    if sys.platform == "win32":
        # Run Tk on its own main thread, outside the threaded HTTP daemon.
        cmd = [sys.executable, "-I", str(Path(__file__).with_name("_win_picker.py")), initial, title]
    elif sys.platform == "darwin":
        if not shutil.which("osascript"):
            raise RuntimeError("未找到 osascript，请直接手动输入目录路径")
        safe_title = title.replace("\\", "\\\\").replace('"', '\\"')
        script = f'POSIX path of (choose folder with prompt "{safe_title}")'
        cmd = ["osascript", "-e", script]
    elif shutil.which("zenity"):
        cmd = ["zenity", "--file-selection", "--directory", f"--title={title}"]
        if initial:
            cmd.append(f"--filename={initial.rstrip('/')}/")
    elif shutil.which("kdialog"):
        cmd = ["kdialog", "--getexistingdirectory", initial or str(Path.home()), "--title", title]
    else:
        raise RuntimeError("Linux 下未检测到 zenity 或 kdialog，请直接手动输入目录路径")
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            encoding="utf-8", errors="replace", creationflags=NO_WINDOW_FLAGS)


def _picker_result(proc: subprocess.Popen[str], timeout: float) -> str:
    try:
        path, error = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise TimeoutError("目录选择超时，请重新选择或直接输入目录") from None
    if proc.returncode:
        if sys.platform == "darwin" and "-128" in error:
            return ""
        if sys.platform not in {"win32", "darwin"} and proc.returncode == 1 and not error.strip():
            return ""
        raise RuntimeError("无法打开系统目录窗口，请直接输入目录")
    return path.strip()


def pick_directory(initial: str = "", title: str = "选择下载目录") -> str:
    """Compatibility for clients that wait for the whole dialog in one request."""
    return _picker_result(_open_picker(initial, title), 120)


class DirectoryPicker:
    """One native dialog per daemon. A closed tab stops renewing its lease."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._id = ""
        self._process: subprocess.Popen[str] | None = None
        self._result: Future[str] = Future()
        self._last_poll = 0.0

    def start(self, initial: str, title: str) -> str:
        with self._lock:
            if self._id:
                raise RuntimeError("已有目录选择窗口，请先完成选择或直接输入目录")
            process = self._process = _open_picker(initial, title)
            self._last_poll = time.monotonic()
            self._id = uuid.uuid4().hex
            self._result = Future()
            threading.Thread(target=self._wait, args=(process, self._result), daemon=True).start()
            return self._id

    def _wait(self, process: subprocess.Popen[str], result: Future[str]) -> None:
        try:
            result.set_result(_picker_result(process, 120))
        except Exception as exc:
            result.set_exception(exc)

    def poll(self, picker_id: str, cancel: bool = False) -> str | None:
        with self._lock:
            if not self._id or self._id != picker_id:
                raise ValueError("目录选择已结束，请重新选择")
            self._last_poll = time.monotonic()
            if not cancel and not self._result.done():
                return None
            self._close()
            return "" if cancel else self._result.result()

    def _close(self) -> None:
        if self._process is not None and self._process.poll() is None:
            self._process.kill()
        self._process = None
        self._id = ""

    def close(self, *, expired_only: bool = False) -> None:
        with self._lock:
            if not expired_only or time.monotonic() - self._last_poll > 20:
                self._close()
