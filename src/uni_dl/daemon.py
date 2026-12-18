"""Ultra-lightweight windowless background daemon (`udl-daemon`) for uni-dl.

Intentionally avoids importing `rich`, `curl_cffi`, or heavy engines at startup so
idle RAM stays minimal when running continuously from Windows login.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from .config import LOG_FILE, PID_FILE, load_config
from .queue_mgr import QueueManager
from .server import create_server

_MAX_LOG_BYTES = 256 * 1024
_SKIP_UPDATE_ENV = "UNIDL_SKIP_STARTUP_UPDATE"


def _log(msg: str) -> None:
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        if LOG_FILE.exists() and LOG_FILE.stat().st_size > _MAX_LOG_BYTES:
            # Keep tail when log grows beyond 256 KB
            tail = LOG_FILE.read_bytes()[-65536:]
            LOG_FILE.write_bytes(tail)
        ts = time.strftime("%Y-%m-%d %H:%M:%S")
        with open(LOG_FILE, "a", encoding="utf-8") as fp:
            fp.write(f"[{ts}] {msg}\n")
    except OSError:
        pass


def _already_running(host: str, port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://{host}:{port}/api/health", timeout=0.6) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                return bool(data.get("ok") and data.get("app") == "uni-dl")
    except Exception:
        return False
    return False


def _write_pid(host: str, port: int) -> None:
    try:
        PID_FILE.parent.mkdir(parents=True, exist_ok=True)
        payload = {"pid": os.getpid(), "host": host, "port": port, "started_at": time.time()}
        tmp = PID_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        tmp.replace(PID_FILE)
    except OSError:
        pass


def _clear_pid() -> None:
    try:
        if PID_FILE.exists():
            data = json.loads(PID_FILE.read_text(encoding="utf-8"))
            if data.get("pid") == os.getpid():
                PID_FILE.unlink(missing_ok=True)
    except Exception:
        pass


def _spawn_detached(cmd: list[str], extra_env: dict[str, str] | None = None) -> None:
    env = dict(os.environ)
    if extra_env:
        env.update(extra_env)
    popen_kwargs: dict[str, object] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "env": env,
    }
    if sys.platform == "win32":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True
    subprocess.Popen(cmd, **popen_kwargs)  # type: ignore[arg-type]


def _wait_pid_exit(pid: int, timeout_sec: float = 12.0) -> None:
    if pid <= 0 or pid == os.getpid():
        return
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if sys.platform == "win32":
            import ctypes

            SYNCHRONIZE = 0x00100000
            handle = ctypes.WinDLL("kernel32", use_last_error=True).OpenProcess(SYNCHRONIZE, False, int(pid))
            if not handle:
                return
            ctypes.WinDLL("kernel32", use_last_error=True).CloseHandle(handle)
        else:
            try:
                os.kill(int(pid), 0)
            except OSError:
                return
        time.sleep(0.2)


def _run_upgrade_and_relaunch_helper(old_pid: int) -> int:
    from . import autostart, updater

    _wait_pid_exit(old_pid)
    cfg = load_config()
    try:
        res, _, _ = updater.upgrade_self()
        _log(f"Deferred startup self-upgrade: ok={res.ok} {res.before}->{res.after} ({res.message})")
        if cfg.extension_dir.strip():
            ext_res, ext_changed, _ = updater.upgrade_extension(target_dir=cfg.extension_dir)
            if ext_changed:
                _log(f"Deferred extension sync: {ext_res.before}->{ext_res.after}")
    except Exception as exc:
        _log(f"Deferred startup self-upgrade error: {exc}")
    cmd = autostart.resolve_daemon_command()
    _spawn_detached(cmd, {_SKIP_UPDATE_ENV: "1"})
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) >= 2 and args[0] == "--upgrade-and-relaunch":
        try:
            old_pid = int(args[1])
        except ValueError:
            old_pid = 0
        return _run_upgrade_and_relaunch_helper(old_pid)

    cfg = load_config()
    if _already_running(cfg.host, cfg.port):
        _log(f"Daemon already running on http://{cfg.host}:{cfg.port}; skipping duplicate start.")
        return 0

    qm = QueueManager(max_workers=cfg.jobs)
    try:
        srv = create_server(cfg, qm)
    except OSError as exc:
        _log(f"Failed to bind http://{cfg.host}:{cfg.port}: {exc}")
        qm.shutdown(wait=False)
        return 1

    _write_pid(cfg.host, cfg.port)
    _log(f"Daemon started pid={os.getpid()} on http://{cfg.host}:{cfg.port} (jobs={cfg.jobs})")

    restart_state = {"action": ""}  # "" | "relaunch" | "upgrade_and_relaunch"
    stop_event = threading.Event()

    def _stop_handler(_signum, _frame) -> None:
        stop_event.set()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _stop_handler)
            except (OSError, ValueError):
                pass

    if (
        cfg.auto_update_on_start
        and os.environ.get(_SKIP_UPDATE_ENV) != "1"
        and not os.environ.get("PYTEST_CURRENT_TEST")
    ):
        def _startup_update_worker() -> None:
            if stop_event.wait(1.0):
                return
            try:
                from . import updater

                defer_self = sys.platform == "win32" and updater.find_editable_repo_root() is None
                # Wait for any in-flight downloads to finish before updating/restarting
                wait_deadline = time.monotonic() + 300.0
                while qm.active_count() > 0 and time.monotonic() < wait_deadline and not stop_event.is_set():
                    stop_event.wait(1.0)
                if stop_event.is_set():
                    return
                res = updater.perform_startup_update(
                    extension_dir=cfg.extension_dir,
                    defer_self_upgrade=defer_self,
                )
                _log(f"Startup update check: {res['summary']}")
                if res.get("restart_needed") and not stop_event.is_set():
                    while qm.active_count() > 0 and not stop_event.is_set():
                        stop_event.wait(1.0)
                    if stop_event.is_set():
                        return
                    restart_state["action"] = (
                        "upgrade_and_relaunch" if res.get("deferred_self_upgrade") else "relaunch"
                    )
                    _log(f"Scheduling daemon restart ({restart_state['action']}) after startup update.")
                    srv.shutdown()
            except Exception as exc:
                _log(f"Startup update check failed (non-fatal): {exc}")

        threading.Thread(target=_startup_update_worker, name="unidl-startup-update", daemon=True).start()

    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        srv.server_close()
        qm.shutdown(wait=False)
        _clear_pid()
        _log(f"Daemon stopped pid={os.getpid()}")

        if restart_state["action"]:
            try:
                from . import autostart
                from .engines.base import console_python_executable

                if restart_state["action"] == "upgrade_and_relaunch":
                    helper_cmd = [console_python_executable(), "-m", "uni_dl.daemon", "--upgrade-and-relaunch", str(os.getpid())]
                    _spawn_detached(helper_cmd, {_SKIP_UPDATE_ENV: "1"})
                else:
                    _spawn_detached(autostart.resolve_daemon_command(), {_SKIP_UPDATE_ENV: "1"})
            except Exception as exc:
                _log(f"Failed to relaunch daemon after update: {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
