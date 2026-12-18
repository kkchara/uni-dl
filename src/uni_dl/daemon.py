"""Ultra-lightweight windowless background daemon (`udl-daemon`) for uni-dl.

Intentionally avoids importing `rich`, `curl_cffi`, or heavy engines at startup so
idle RAM stays minimal when running continuously from Windows login.
"""

from __future__ import annotations

import json
import os
import signal
import sys
import time
import urllib.request
from pathlib import Path

from .config import LOG_FILE, PID_FILE, load_config
from .queue_mgr import QueueManager
from .server import create_server

_MAX_LOG_BYTES = 256 * 1024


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


def main() -> int:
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

    def _stop_handler(_signum, _frame) -> None:
        import threading

        threading.Thread(target=srv.shutdown, daemon=True).start()

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _stop_handler)
            except (OSError, ValueError):
                pass

    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        qm.shutdown(wait=False)
        _clear_pid()
        _log(f"Daemon stopped pid={os.getpid()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
