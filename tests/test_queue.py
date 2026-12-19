"""Queue state and persistence regressions. No external downloads."""

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from uni_dl import cli, queue_mgr, router
from uni_dl.engines.base import DownloadRequest, DownloadResult
from uni_dl.queue_mgr import QueueManager


def test_worker_exception_fails_task_and_releases_slot(tmp_path, monkeypatch):
    def error(req, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(router, "execute", error)
    path = tmp_path / "history.json"
    mgr = QueueManager(1, path)
    try:
        task = mgr.submit(DownloadRequest("https://example.test/a.jpg", str(tmp_path)))
        mgr._pool.submit(lambda: None).result(timeout=5)
        assert (task.status, task.error, mgr.active_count()) == ("failed", "disk full", 0)
        assert json.loads(path.read_text(encoding="utf-8"))[0]["status"] == "failed"
    finally:
        mgr.shutdown(wait=True)


def test_history_bounds_keep_active_tasks_and_cancel_is_final(tmp_path, monkeypatch):
    started = threading.Event()
    release = threading.Event()

    def blocked(req, **kwargs):
        started.set()
        release.wait(timeout=5)
        return DownloadResult(True, req.url, "direct")

    monkeypatch.setattr(router, "execute", blocked)
    monkeypatch.setattr(queue_mgr, "_HISTORY_LIMIT", 3)
    mgr = QueueManager(1, None)
    try:
        running, queued = [mgr.submit(DownloadRequest("https://example.test/a.jpg", str(tmp_path))) for _ in range(2)]
        assert started.wait(3)
        for i in range(6):
            mgr.record_instant_file(title=str(i), output_dir=str(tmp_path), file_path=str(tmp_path / f"{i}.png"))
        assert mgr.active_count() == 2
        assert len(mgr.list_tasks()) == 5
        assert {t["id"] for t in mgr.list_tasks(limit=2)} >= {running.id, queued.id}
        assert mgr.cancel(queued.id)
        assert mgr.cancel(running.id)
        assert not mgr.cancel(running.id)
        release.set()
        mgr._pool.submit(lambda: None).result(timeout=3)
        assert queued.status == running.status == "canceled"
        assert not mgr.active_count()
    finally:
        release.set()
        mgr.shutdown(wait=True)


def test_history_serializes_snapshot_and_write(tmp_path, monkeypatch):
    path = tmp_path / "history.json"
    mgr = QueueManager(1, path)
    entered = threading.Event()
    release = threading.Event()
    real_write = queue_mgr.write_json_atomic

    def slow_write(dest, rows):
        if len(rows) == 1:
            entered.set()
            release.wait(timeout=4)
        real_write(dest, rows)

    monkeypatch.setattr(queue_mgr, "write_json_atomic", slow_write)

    def record(name):
        mgr.record_instant_file(title=name, output_dir=str(tmp_path), file_path=str(tmp_path / name))

    try:
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(record, "one.png")
            assert entered.wait(2)
            second = pool.submit(record, "two.png")
            try:
                second.result(timeout=0.15)
            except TimeoutError:
                pass
            release.set()
            first.result(timeout=3)
            second.result(timeout=3)
        assert [r["title"] for r in json.loads(path.read_text(encoding="utf-8"))] == ["one.png", "two.png"]
    finally:
        release.set()
        mgr.shutdown(wait=True)


def test_cli_interrupt_signals_workers_before_pool_exit(monkeypatch, tmp_path: Path):
    entered = threading.Event()
    observed = []

    def worker(req, cancel=None, **kwargs):
        entered.set()
        observed.append(cancel.wait(timeout=2))
        return DownloadResult(False, req.url, "direct", error="canceled")

    def interrupt(_):
        assert entered.wait(2)
        raise KeyboardInterrupt

    monkeypatch.setattr(router, "execute", worker)
    monkeypatch.setattr(cli, "as_completed", interrupt)
    requests = [DownloadRequest(f"https://example.test/{i}.gif", str(tmp_path)) for i in range(3)]
    assert cli._run_downloads(requests, jobs=1) == 130
    assert observed and all(observed)
