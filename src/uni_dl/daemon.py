"""Ultra-lightweight windowless background daemon (`udl-daemon`) for uni-dl.

Intentionally avoids importing `rich`, `curl_cffi`, or heavy engines at startup so
idle RAM stays minimal when running continuously from Windows login.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from .config import LOG_FILE, PID_FILE, Config, load_config
from .queue_mgr import QueueManager
from .server import UniDLHTTPServer, create_server

_MAX_LOG_BYTES = 256 * 1024
_SKIP_UPDATE_ENV = "UNIDL_SKIP_STARTUP_UPDATE"
_STATUS_ENV = "UNIDL_UPDATE_STATUS"
_CHECK_INTERVAL = 30 * 60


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


def _wait_pid_exit(pid: int) -> None:
    """Wait for the old Windows daemon's file handles to be released."""
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if handle:
        try:
            if kernel.WaitForSingleObject(wintypes.HANDLE(handle), 12000) != 0:
                raise TimeoutError("Daemon did not exit before upgrade")
        finally:
            kernel.CloseHandle(wintypes.HANDLE(handle))


def _extension_status(cfg: Config) -> dict:
    from . import updater

    path = Path(cfg.extension_dir).expanduser() if cfg.extension_dir.strip() else updater.find_bundled_extension_dir()
    return {"extension_bound": bool(cfg.extension_dir.strip()), "extension_version": updater.read_extension_version(path)}


def _restart_env(status: dict) -> dict[str, str]:
    return {_SKIP_UPDATE_ENV: "1", _STATUS_ENV: json.dumps({**status, "restart_pending": False})}


def _previous_status() -> dict:
    try:
        data = json.loads(os.environ.pop(_STATUS_ENV, "{}"))
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _relaunch(python: str, overrides: list[str], status: dict) -> None:
    """Keep the same interpreter, CLI overrides and service manager identity."""
    cmd = [python, "-m", "uni_dl.daemon", *overrides]
    extra = _restart_env(status)
    if sys.platform == "win32":
        _spawn_detached(cmd, extra)
    else:
        # Leaving the launchd/systemd unit would also terminate its detached children.
        os.execvpe(cmd[0], cmd, {**os.environ, **extra})


def _start_windows_helper(tag: str, overrides: list[str], status: dict) -> None:
    """Run outside the uv tool environment so Windows releases its launcher and Python image."""
    from .engines.base import console_python_executable

    python = console_python_executable()
    base = getattr(sys, "_base_executable", None) or python
    # The helper imports only the stdlib and this package. Keep the old environment
    # out of its DLL search path and use the target interpreter for version probes.
    cmd = [
        base, "-I", "-c",
        "import sys; sys.path.insert(0, sys.argv.pop(1)); from uni_dl.daemon import main; sys.exit(main())",
        str(Path(__file__).resolve().parents[1]), "--upgrade-and-relaunch", str(os.getpid()), tag, python, *overrides,
    ]
    from . import releases
    env = _restart_env(status)
    if releases.has_wheel(tag):
        env["UNIDL_CHECKED_WHEEL"] = tag
    _spawn_detached(cmd, env)


def _run_upgrade_and_relaunch_helper(old_pid: int, tag: str, python: str, overrides: list[str]) -> int:
    from . import updater

    status = _previous_status()
    try:
        _wait_pid_exit(old_pid)
        cfg = load_config()
        if cfg.auto_update_on_start:
            plan = dict(self_outdated=True, deps_outdated=[], ext_outdated=bool(cfg.extension_dir.strip()),
                        latest_self=tag.lstrip("vV"), release_tag=tag)
            result = updater.apply_checked_update(plan, cfg.extension_dir, python_exe=python)
            status["error"] = result["error"]
            _log(f"Deferred self-upgrade: {result['summary']}")
    except Exception as exc:
        status["error"] = "upgrade_failed"
        _log(f"Deferred self-upgrade error: {exc}")
    # Keep serving the previous install when the upgrade failed. Skip only the
    # immediate startup check; the next periodic check must still run.
    os.environ.pop("UNIDL_CHECKED_WHEEL", None)
    _relaunch(python, overrides, status)
    return 0


def _check_and_apply(
    srv: UniDLHTTPServer, stop: threading.Event, restart: dict | None, *, startup: bool, deadline: float,
) -> bool:
    """Probe without blocking downloads. Return true only when a restart was arranged."""
    from . import updater

    cfg = load_config()
    srv.config.auto_update_on_start = cfg.auto_update_on_start
    if not cfg.auto_update_on_start:
        srv.update_status = {**_extension_status(cfg), "restart_pending": False}
        return False

    plan = updater.check_startup_updates(cfg.extension_dir, include_deps=startup and restart is not None)
    status = {
        **_extension_status(cfg), "latest_version": plan["latest_self"],
        "checked_at": time.time(), "restart_pending": False, "error": plan["error"],
        "extension_updated": srv.update_status.get("extension_updated", False),
    }
    srv.update_status = status
    if plan["error"]:
        _log("GitHub release check failed; retrying on the next interval")
    # Foreground 'udl serve' stays in the terminal and only advertises new releases.
    if restart is None or not (plan["self_outdated"] or plan["deps_outdated"] or plan["ext_outdated"]):
        return False

    srv.update_status = {**status, "restart_pending": bool(plan["self_outdated"] or plan["deps_outdated"])}
    while not stop.is_set():
        # The HTTP submitter holds the same lock when admitting jobs. Do not
        # hold it during the network check, the idle wait or installation.
        with srv.update_lock:
            if not srv.queue_mgr.active_count() and not srv.queue_mgr.has_paused():
                srv.updating = True
                break
        if time.monotonic() >= deadline or stop.wait(1.0):
            return False
    else:
        return False

    try:
        latest_cfg = load_config()
        if stop.is_set() or not latest_cfg.auto_update_on_start or latest_cfg.extension_dir != cfg.extension_dir:
            srv.update_status = status
            return False
        from . import win_update
        if win_update.managed() and (plan["self_outdated"] or plan["deps_outdated"]):
            try:
                pending = win_update.request(
                    srv.config, tag=plan["release_tag"] if plan["self_outdated"] else "",
                    automatic=True, service=os.getpid(), args=restart.get("args", []), status=status,
                )
            except Exception as exc:
                _log(f"Update preflight failed: {exc}")
                srv.update_status = {**status, "error": "upgrade_failed"}
                return False
            if not pending:
                srv.update_status = status
                return False
            _log("Automatic update staged. External updater owns the restart.")
            restart["action"] = "helper"
            srv.shutdown()
            return True
        defer = sys.platform == "win32" and updater.find_editable_repo_root() is None
        result = updater.apply_checked_update(plan, cfg.extension_dir, defer_self_upgrade=defer)
        _log(f"Automatic update: {result['summary']}")
        disk = _extension_status(cfg)
        changed = updater.is_newer_version(status["extension_version"], disk["extension_version"])
        status = {
            **status, **disk, "error": result["error"], "restart_pending": result["restart_needed"],
            "extension_updated": changed or status["extension_updated"],
        }
        srv.update_status = status
        if not result["restart_needed"] or stop.is_set():
            return False
        if result["deferred_self_upgrade"]:
            # If the helper cannot start, this server remains available.
            _start_windows_helper(plan["release_tag"], restart["args"], status)
            restart["action"] = "helper"
        else:
            restart["action"] = "relaunch"
        srv.shutdown()
        return True
    finally:
        if not restart.get("action"):
            with srv.update_lock:
                srv.updating = False


def _update_loop(srv: UniDLHTTPServer, stop: threading.Event, restart: dict | None, skip_startup: bool) -> None:
    startup = not skip_startup
    delay = 1.0 if startup else _CHECK_INTERVAL
    while not stop.wait(delay):
        deadline = time.monotonic() + _CHECK_INTERVAL
        try:
            if _check_and_apply(srv, stop, restart, startup=startup, deadline=deadline):
                return
        except Exception as exc:
            srv.update_status = {**srv.update_status, "error": "upgrade_failed", "restart_pending": False}
            _log(f"Automatic update failed (non-fatal): {exc}")
        startup = False
        delay = max(1.0, deadline - time.monotonic())


def start_update_monitor(
    srv: UniDLHTTPServer, stop_event: threading.Event, restart_state: dict | None = None,
) -> threading.Thread | None:
    """Refresh the GitHub status every 30 minutes. Only managed daemons install updates."""
    from . import updater

    previous = _previous_status()
    disk = _extension_status(srv.config)
    changed = bool(previous) and updater.is_newer_version(previous.get("extension_version", ""), disk["extension_version"])
    srv.update_status = {
        **disk, "latest_version": previous.get("latest_version", ""), "checked_at": previous.get("checked_at", 0),
        "extension_updated": changed or previous.get("extension_updated", False), "restart_pending": False,
        "error": previous.get("error", ""),
    }
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return None
    skip = os.environ.pop(_SKIP_UPDATE_ENV, "") == "1"
    worker = threading.Thread(
        target=_update_loop, args=(srv, stop_event, restart_state, skip), name="unidl-update", daemon=True,
    )
    worker.start()
    return worker


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) >= 4 and args[0] == "--upgrade-and-relaunch":
        return _run_upgrade_and_relaunch_helper(int(args[1]), args[2], args[3], args[4:])

    cfg = load_config()
    parser = argparse.ArgumentParser(prog="udl-daemon")
    parser.add_argument("--host", default=cfg.host)
    parser.add_argument("--port", type=int, default=cfg.port)
    parser.add_argument("--jobs", type=int, default=cfg.jobs)
    parser.add_argument("--out", default=cfg.download_dir)
    options = parser.parse_args(args)
    cfg.host, cfg.port = options.host, options.port
    cfg.jobs, cfg.download_dir = options.jobs, options.out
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

    restart_state = {"action": "", "args": args}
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

    start_update_monitor(srv, stop_event, restart_state)

    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        # Keep ownership of the listening socket until transfer files are closed.
        qm.shutdown(wait=True)
        srv.server_close()
        _clear_pid()
        _log(f"Daemon stopped pid={os.getpid()}")

    if restart_state["action"] == "relaunch":
        try:
            _relaunch(sys.executable, args, srv.update_status)
        except Exception as exc:
            _log(f"Failed to relaunch daemon after update: {exc}")
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
