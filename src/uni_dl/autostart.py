"""Windows startup registration (`udl autostart`) and background daemon lifecycle/RAM diagnostics."""

from __future__ import annotations

import ctypes
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

from .config import PID_FILE, Config

RUN_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE_NAME = "UniDLServer"


def resolve_daemon_command() -> list[str]:
    """Find the best windowless executable for launching uni-dl daemon on Windows."""
    if sys.platform == "win32":
        candidates = [
            Path.home() / ".local" / "bin" / "udl-daemon.exe",
            Path(sys.executable).with_name("udl-daemon.exe"),
        ]
        which = shutil.which("udl-daemon")
        if which:
            candidates.insert(0, Path(which))
        for cand in candidates:
            if cand.is_file():
                return [str(cand)]
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        if pythonw.is_file():
            return [str(pythonw), "-m", "uni_dl.daemon"]
    return [sys.executable, "-m", "uni_dl.daemon"]


def enable_autostart() -> str:
    """Register windowless `udl-daemon` in HKCU Run so it launches silently on Windows login."""
    if sys.platform != "win32":
        raise RuntimeError("Autostart registry management is currently implemented for Windows only")
    import winreg

    cmd_parts = resolve_daemon_command()
    command_line = " ".join(f'"{p}"' if " " in p else p for p in cmd_parts)
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, RUN_VALUE_NAME, 0, winreg.REG_SZ, command_line)
    return command_line


def disable_autostart() -> bool:
    """Remove `UniDLServer` from HKCU Run."""
    if sys.platform != "win32":
        return False
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
            winreg.DeleteValue(key, RUN_VALUE_NAME)
        return True
    except FileNotFoundError:
        return False


def get_autostart_info() -> tuple[bool, str]:
    """Return (enabled, command_line) from HKCU Run."""
    if sys.platform != "win32":
        return False, ""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, RUN_VALUE_NAME)
            return True, str(val)
    except FileNotFoundError:
        return False, ""


def query_process_memory_mb(pid: int) -> dict[str, float] | None:
    """Query exact WorkingSet and PrivateUsage (MB) of a Windows PID via Win32 psapi."""
    if sys.platform != "win32" or pid <= 0:
        return None
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_VM_READ = 0x0010

    class PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("PageFaultCount", ctypes.c_ulong),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
            ("PrivateUsage", ctypes.c_size_t),
        ]

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, int(pid))
    if not handle:
        handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        counters = PROCESS_MEMORY_COUNTERS_EX()
        counters.cb = ctypes.sizeof(counters)
        ok = psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
        if not ok:
            return None
        return {
            "working_set_mb": round(counters.WorkingSetSize / (1024 * 1024), 2),
            "private_mb": round(counters.PrivateUsage / (1024 * 1024), 2),
            "peak_ws_mb": round(counters.PeakWorkingSetSize / (1024 * 1024), 2),
        }
    finally:
        k32.CloseHandle(handle)


def _read_pid_file() -> dict[str, Any]:
    try:
        if PID_FILE.is_file():
            data = json.loads(PID_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError):
        pass
    return {}


def daemon_status(cfg: Config) -> dict[str, Any]:
    """Check whether local udl serve is healthy, plus PID, uptime, and memory usage."""
    enabled, reg_cmd = get_autostart_info()
    info: dict[str, Any] = {
        "autostart_enabled": enabled,
        "autostart_command": reg_cmd,
        "running": False,
        "url": f"http://{cfg.host}:{cfg.port}",
        "pid": 0,
        "uptime_sec": 0.0,
        "memory": None,
        "active_tasks": 0,
    }
    try:
        with urllib.request.urlopen(f"http://{cfg.host}:{cfg.port}/api/health", timeout=0.8) as resp:
            if resp.status == 200:
                hd = json.loads(resp.read().decode("utf-8"))
                if hd.get("ok") and hd.get("app") == "uni-dl":
                    info["running"] = True
                    if isinstance(hd.get("pid"), int):
                        info["pid"] = hd["pid"]
                    if isinstance(hd.get("uptime_sec"), (int, float)):
                        info["uptime_sec"] = float(hd["uptime_sec"])
    except Exception:
        pass

    pid_data = _read_pid_file()
    if info["running"] and not info["pid"] and isinstance(pid_data.get("pid"), int):
        info["pid"] = pid_data["pid"]
    if info["running"] and not info["uptime_sec"] and isinstance(pid_data.get("started_at"), (int, float)):
        info["uptime_sec"] = max(0.0, time.time() - float(pid_data["started_at"]))

    if info["running"] and info["pid"]:
        info["memory"] = query_process_memory_mb(info["pid"])

    if info["running"] and cfg.token:
        try:
            req = urllib.request.Request(
                f"http://{cfg.host}:{cfg.port}/api/tasks",
                headers={"Authorization": f"Bearer {cfg.token}"},
            )
            with urllib.request.urlopen(req, timeout=0.8) as resp:
                td = json.loads(resp.read().decode("utf-8"))
                info["active_tasks"] = int(td.get("active_count") or 0)
        except Exception:
            pass

    return info


def start_background_daemon(cfg: Config, wait_sec: float = 4.0) -> dict[str, Any]:
    """Spawn windowless `udl-daemon` if not already running and wait until healthy."""
    st = daemon_status(cfg)
    if st["running"]:
        return st

    cmd = resolve_daemon_command()
    flags = 0
    if sys.platform == "win32":
        flags = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
        close_fds=True,
    )
    deadline = time.monotonic() + wait_sec
    while time.monotonic() < deadline:
        st = daemon_status(cfg)
        if st["running"]:
            return st
        time.sleep(0.15)
    return daemon_status(cfg)


def stop_background_daemon(cfg: Config) -> bool:
    """Gracefully stop running daemon via /api/shutdown, falling back to PID termination."""
    st = daemon_status(cfg)
    if not st["running"]:
        return False

    stopped = False
    try:
        req = urllib.request.Request(
            f"http://{cfg.host}:{cfg.port}/api/shutdown",
            data=b"{}",
            headers={"Authorization": f"Bearer {cfg.token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            stopped = resp.status == 200
    except Exception:
        pass

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        if not daemon_status(cfg)["running"]:
            return True
        time.sleep(0.15)

    pid = st.get("pid") or _read_pid_file().get("pid")
    if pid and sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/F", "/PID", str(pid)],
            capture_output=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        PID_FILE.unlink(missing_ok=True)
        return True
    return stopped
