"""Native directory choosers and file manager integration for the local daemon."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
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


def pick_directory(initial: str = "", title: str = "选择下载目录") -> str:
    """Open a native OS directory chooser dialog without flashing a console window."""
    init = str(Path(initial)) if initial and Path(initial).exists() else ""
    if sys.platform == "win32":
        ps = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$f = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$f.Description = '{title.replace(chr(39), '')}'; "
            "$f.UseDescriptionForTitle = $true; "
            + (f"$f.SelectedPath = '{init.replace(chr(39), chr(39) * 2)}'; " if init else "")
            + "$owner = New-Object System.Windows.Forms.Form; $owner.TopMost = $true; "
            "if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { "
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $f.SelectedPath }"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-STA", "-Command", ps],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=NO_WINDOW_FLAGS,
            timeout=120,
            check=False,
        )
        return (proc.stdout or "").strip()
    if sys.platform == "darwin":
        if not shutil.which("osascript"):
            raise RuntimeError("未找到 osascript，请直接手动输入目录路径")
        safe_title = title.replace("\\", "\\\\").replace('"', '\\"')
        script = f'POSIX path of (choose folder with prompt "{safe_title}")'
        proc = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=120, check=False)
        return (proc.stdout or "").strip() if proc.returncode == 0 else ""
    if shutil.which("zenity"):
        cmd = ["zenity", "--file-selection", "--directory", f"--title={title}"]
        if init:
            cmd.append(f"--filename={init.rstrip('/')}/")
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=False)
        return (proc.stdout or "").strip() if proc.returncode == 0 else ""
    if shutil.which("kdialog"):
        proc = subprocess.run(["kdialog", "--getexistingdirectory", init or str(Path.home()), "--title", title], capture_output=True, text=True, timeout=120, check=False)
        return (proc.stdout or "").strip() if proc.returncode == 0 else ""
    raise RuntimeError("Linux 下未检测到 zenity 或 kdialog，请直接手动输入目录路径")
