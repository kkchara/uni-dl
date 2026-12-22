"""Cross-platform startup registration (`udl autostart`) and background daemon lifecycle/RAM diagnostics."""

from __future__ import annotations

import ctypes
import json
import plistlib
import shlex
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

from .config import LOG_FILE, PID_FILE, Config

RUN_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE_NAME = "UniDLServer"

MAC_LAUNCH_AGENT_LABEL = "io.github.uni-dl.daemon"
LINUX_SERVICE_NAME = "uni-dl.service"
LINUX_DESKTOP_NAME = "uni-dl.desktop"


def platform_label() -> str:
    if sys.platform == "win32":
        return "Windows"
    if sys.platform == "darwin":
        return "macOS"
    return "Linux"


def _mac_plist_path() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{MAC_LAUNCH_AGENT_LABEL}.plist"


def _linux_systemd_unit_path() -> Path:
    return Path.home() / ".config" / "systemd" / "user" / LINUX_SERVICE_NAME


def _linux_desktop_path() -> Path:
    return Path.home() / ".config" / "autostart" / LINUX_DESKTOP_NAME


def _has_user_systemd() -> bool:
    if sys.platform != "linux" or not shutil.which("systemctl"):
        return False
    try:
        proc = subprocess.run(
            ["systemctl", "--user", "show", "--property=Version"],
            capture_output=True,
            timeout=3,
            check=False,
        )
        return proc.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _format_command(cmd_parts: list[str]) -> str:
    if sys.platform == "win32":
        return subprocess.list2cmdline(cmd_parts)
    return shlex.join(cmd_parts)


def resolve_daemon_command() -> list[str]:
    """Find the best background executable for launching uni-dl daemon on the current OS."""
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

    which = shutil.which("udl-daemon")
    if which:
        return [which]
    posix_candidates = [
        Path.home() / ".local" / "bin" / "udl-daemon",
        Path(sys.executable).with_name("udl-daemon"),
    ]
    for cand in posix_candidates:
        if cand.is_file():
            return [str(cand)]
    return [sys.executable, "-m", "uni_dl.daemon"]


def build_macos_plist(cmd_parts: list[str], log_file: Path = LOG_FILE) -> bytes:
    """Build a valid macOS LaunchAgent plist launching `udl-daemon` at login."""
    data = {
        "Label": MAC_LAUNCH_AGENT_LABEL,
        "ProgramArguments": cmd_parts,
        "RunAtLoad": True,
        # Login agents don't inherit the shell's search path for uv, FFmpeg or Node.
        "EnvironmentVariables": {"PATH": f"{Path.home()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"},
        "KeepAlive": False,
        "ProcessType": "Background",
        "StandardOutPath": str(log_file),
        "StandardErrorPath": str(log_file),
    }
    return plistlib.dumps(data)


def build_linux_systemd_unit(cmd_parts: list[str]) -> str:
    """Build a systemd --user unit file launching `udl-daemon`."""
    exec_start = shlex.join(cmd_parts).replace("%", "%%")
    return (
        "[Unit]\n"
        "Description=uni-dl local download bridge daemon\n"
        "After=network-online.target\n\n"
        "[Service]\n"
        "Type=simple\n"
        "Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin\n"
        f"ExecStart={exec_start}\n"
        "Restart=on-failure\n"
        "RestartSec=3\n\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )


def build_linux_desktop_entry(cmd_parts: list[str]) -> str:
    """Build an XDG autostart .desktop entry for Linux desktop environments."""
    def quote(arg: str) -> str:
        escaped = "".join("\\" + c if c in '`"$\\' else c for c in arg)
        return '"' + escaped.replace("\\", "\\\\").replace("%", "%%") + '"'

    exec_cmd = " ".join(quote(arg) for arg in cmd_parts)
    return (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=uni-dl daemon\n"
        "Comment=Local download bridge daemon for uni-dl browser extension\n"
        f"Exec={exec_cmd}\n"
        "Terminal=false\n"
        "X-GNOME-Autostart-enabled=true\n"
    )


def enable_autostart() -> str:
    """Register `udl-daemon` to start silently at user login on Windows, macOS, or Linux."""
    cmd_parts = resolve_daemon_command()
    command_line = _format_command(cmd_parts)

    if sys.platform == "win32":
        import winreg

        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, RUN_VALUE_NAME, 0, winreg.REG_SZ, command_line)
        if get_autostart_info() != (True, command_line):
            raise RuntimeError("无法确认 Windows 登录自启动项，请检查启动应用设置")
        return command_line

    if sys.platform == "darwin":
        plist_path = _mac_plist_path()
        plist_path.parent.mkdir(parents=True, exist_ok=True)
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        plist_path.write_bytes(build_macos_plist(cmd_parts, LOG_FILE))
        if shutil.which("launchctl"):
            subprocess.run(["launchctl", "unload", str(plist_path)], capture_output=True, check=False)
            subprocess.run(["launchctl", "load", "-w", str(plist_path)], capture_output=True, check=True)
        return f"{command_line} ({plist_path})"

    # Linux: prefer systemd --user when available, otherwise XDG autostart .desktop
    if _has_user_systemd():
        unit_path = _linux_systemd_unit_path()
        unit_path.parent.mkdir(parents=True, exist_ok=True)
        unit_path.write_text(build_linux_systemd_unit(cmd_parts), encoding="utf-8")
        try:
            for action in (["daemon-reload"], ["enable", LINUX_SERVICE_NAME], ["is-enabled", LINUX_SERVICE_NAME]):
                subprocess.run(["systemctl", "--user", *action], capture_output=True, check=True, timeout=8)
        except (OSError, subprocess.SubprocessError):
            pass  # No working user manager. Install the desktop login entry below.
        else:
            _linux_desktop_path().unlink(missing_ok=True)
            return f"{command_line} ({unit_path})"

    desktop_path = _linux_desktop_path()
    desktop_path.parent.mkdir(parents=True, exist_ok=True)
    desktop_path.write_text(build_linux_desktop_entry(cmd_parts), encoding="utf-8")
    return f"{command_line} ({desktop_path})"


def disable_autostart() -> bool:
    """Remove login autostart entry on Windows, macOS, or Linux."""
    if sys.platform == "win32":
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
                winreg.DeleteValue(key, RUN_VALUE_NAME)
            return True
        except FileNotFoundError:
            return False

    if sys.platform == "darwin":
        plist_path = _mac_plist_path()
        if not plist_path.exists():
            return False
        if shutil.which("launchctl"):
            subprocess.run(["launchctl", "unload", "-w", str(plist_path)], capture_output=True, check=False)
        plist_path.unlink(missing_ok=True)
        return True

    removed = False
    unit_path = _linux_systemd_unit_path()
    if unit_path.exists():
        if shutil.which("systemctl"):
            subprocess.run(["systemctl", "--user", "disable", "--now", LINUX_SERVICE_NAME], capture_output=True, check=False)
        unit_path.unlink(missing_ok=True)
        if shutil.which("systemctl"):
            subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True, check=False)
        removed = True

    desktop_path = _linux_desktop_path()
    if desktop_path.exists():
        desktop_path.unlink(missing_ok=True)
        removed = True
    return removed


def get_autostart_info() -> tuple[bool, str]:
    """Return (enabled, command_or_unit_path) for the current OS."""
    if sys.platform == "win32":
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_READ) as key:
                val, _ = winreg.QueryValueEx(key, RUN_VALUE_NAME)
                return True, str(val)
        except FileNotFoundError:
            return False, ""

    if sys.platform == "darwin":
        plist_path = _mac_plist_path()
        if plist_path.is_file():
            try:
                parsed = plistlib.loads(plist_path.read_bytes())
                args = parsed.get("ProgramArguments") or []
                return True, f"{_format_command([str(a) for a in args])} ({plist_path})"
            except Exception:
                return True, str(plist_path)
        return False, ""

    unit_path = _linux_systemd_unit_path()
    if unit_path.is_file() and shutil.which("systemctl"):
        try:
            status = subprocess.run(["systemctl", "--user", "is-enabled", LINUX_SERVICE_NAME],
                                    capture_output=True, timeout=3, check=False)
            if status.returncode == 0:
                return True, str(unit_path)
        except (OSError, subprocess.TimeoutExpired):
            pass
    desktop_path = _linux_desktop_path()
    if desktop_path.is_file():
        return True, str(desktop_path)
    return False, ""


def query_process_memory_mb(pid: int) -> dict[str, float] | None:
    """Query process memory usage (MB) on Windows (psapi), Linux (/proc), or macOS (ps)."""
    if pid <= 0:
        return None
    if sys.platform == "win32":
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

    # Linux: /proc/<pid>/status
    status_file = Path(f"/proc/{pid}/status")
    if status_file.is_file():
        try:
            vals: dict[str, float] = {}
            for line in status_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.startswith(("VmRSS:", "VmHWM:", "RssAnon:")):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        vals[parts[0]] = round(int(parts[1]) / 1024.0, 2)
            rss = vals.get("VmRSS:", 0.0)
            if rss > 0:
                return {
                    "working_set_mb": rss,
                    "private_mb": vals.get("RssAnon:", rss),
                    "peak_ws_mb": vals.get("VmHWM:", rss),
                }
        except OSError:
            pass

    # macOS / POSIX fallback: ps -o rss= -p <pid> (reports KB)
    if shutil.which("ps"):
        try:
            proc = subprocess.run(
                ["ps", "-o", "rss=", "-p", str(pid)],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            raw = (proc.stdout or "").strip()
            if proc.returncode == 0 and raw.isdigit():
                rss_mb = round(int(raw) / 1024.0, 2)
                return {"working_set_mb": rss_mb, "private_mb": rss_mb, "peak_ws_mb": rss_mb}
        except OSError:
            pass

    return None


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
                    info["version"] = hd.get("version", "")
                    info["updating"] = bool(hd.get("updating"))
                    if "update_status" in hd:
                        info["update_status"] = hd["update_status"]
                        info["auto_update_on_start"] = bool(hd.get("auto_update_on_start"))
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

    if info["running"]:
        try:
            req = urllib.request.Request(
                f"http://{cfg.host}:{cfg.port}/api/tasks",
                headers={"Authorization": f"Bearer {cfg.token}"} if cfg.token else {},
            )
            with urllib.request.urlopen(req, timeout=0.8) as resp:
                td = json.loads(resp.read().decode("utf-8"))
                info["active_tasks"] = int(td.get("active_count") or 0)
                info["pending_tasks"] = any(t.get("status") in ("paused", "pausing", "queued", "running")
                                            for t in td.get("tasks", []))
        except Exception:
            pass

    return info


def start_background_daemon(
    cfg: Config, wait_sec: float = 4.0, *, overrides: list[str] | None = None,
) -> dict[str, Any]:
    """Spawn detached `udl-daemon` if not already running and wait until healthy."""
    st = daemon_status(cfg)
    if st["running"]:
        return st

    cmd = [*resolve_daemon_command(), *(overrides or [])]
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if sys.platform == "win32":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True

    subprocess.Popen(cmd, **popen_kwargs)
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
    if pid:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/PID", str(pid)],
                capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                check=False,
            )
            PID_FILE.unlink(missing_ok=True)
            return True
        try:
            import os

            os.kill(int(pid), signal.SIGTERM)
            PID_FILE.unlink(missing_ok=True)
            return True
        except OSError:
            pass
    return stopped
