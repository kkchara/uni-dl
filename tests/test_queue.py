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


def test_pause_releases_slot_and_promote_only_reorders_waiting_jobs(tmp_path, monkeypatch):
    started, stopping, release = threading.Event(), threading.Event(), threading.Event()
    calls, callbacks = [], []

    def worker(req, on_progress, cancel):
        calls.append(req.transfer_id)
        callbacks.append(on_progress)
        if len(calls) == 1:
            on_progress(42, "42 MB")
            started.set()
            assert cancel.wait(3) and cancel.paused
            stopping.set()
            release.wait(3)
            return DownloadResult(False, req.url, "direct")
        on_progress(68, "68 MB")
        callbacks[0](19, "late progress")
        return DownloadResult(True, req.url, "direct")

    monkeypatch.setattr(router, "execute", worker)
    monkeypatch.setattr(queue_mgr.direct_engine, "transfer_progress", lambda *_: (42, 100))
    mgr = QueueManager(1, None)
    try:
        one, two, three = [mgr.submit(DownloadRequest(f"https://example.test/{i}.mp4", str(tmp_path)))
                           for i in range(3)]
        assert started.wait(2)
        assert mgr.pause(two.id) and mgr.has_paused() and mgr.resume(two.id) and not mgr.has_paused()
        assert mgr.promote(two.id) and not mgr.promote(one.id)
        assert [t["id"] for t in mgr.list_tasks()] == [one.id, two.id, three.id]
        assert mgr.pause(one.id) and stopping.wait(2)
        assert one.status == "pausing" and not mgr.resume(one.id)
        release.set()
        mgr._pool.submit(lambda: None).result(4)
        assert one.status == "paused" and one.progress == 42 and one.to_dict()["can_resume"]
        assert calls == [one.id, two.id, three.id] and mgr.active_count() == 0 and mgr.has_paused()
        assert mgr.clear_finished() == 2 and mgr.get(one.id)
        assert mgr.resume(one.id) and not mgr.resume(one.id)
        mgr._pool.submit(lambda: None).result(4)
        assert calls[-1] == one.id and one.status == "done"
        assert not mgr.has_paused()
    finally:
        release.set()
        mgr.shutdown(wait=True)


def test_restart_only_replays_unfinished_public_transfers_with_checkpoints(tmp_path, monkeypatch):
    path, started = tmp_path / "history.json", threading.Event()
    original, resumed = [], []

    def interrupted(req, cancel, **kw):
        original.append(req)
        started.set()
        cancel.wait(5)
        return DownloadResult(False, req.url, "direct")

    monkeypatch.setattr(router, "execute", interrupted)
    mgr = QueueManager(1, path)
    url = "https://example.test/"
    pattern = "{title}_20261220_081212_345"
    try:
        public = mgr.submit(DownloadRequest(url + "a.mp4", str(tmp_path), filename_template=pattern))
        assert started.wait(2)
        queued = mgr.submit(DownloadRequest(url + "b.mp4", str(tmp_path)))
        paused = mgr.submit(DownloadRequest(url + "c.mp4", str(tmp_path)))
        assert mgr.pause(paused.id)
        # A generic word like "private" also occurs in macOS temporary paths.
        secret = "udl-test-secret-83d2"
        signed = mgr.submit(DownloadRequest(url + f"d.mp4?sig={secret}", str(tmp_path),
                                           filename_template=pattern,
                                           referer=f"https://{secret}.test/watch", user_agent=f"{secret} agent"))
        session = mgr.submit(DownloadRequest(url + "e.mp4", str(tmp_path), cookies=[{"value": secret}]))
    finally:
        mgr.shutdown(wait=True)
    assert len(original) == 1
    assert secret not in path.read_text("utf8")

    def completed(req, **kw):
        resumed.append(req)
        return DownloadResult(True, req.url, "direct")

    monkeypatch.setattr(router, "execute", completed)
    monkeypatch.setattr(queue_mgr.direct_engine, "transfer_progress",
                        lambda folder, tid: None if tid == queued.id else (60, 100))
    mgr = QueueManager(1, path)
    try:
        assert not resumed  # No network activity until the service has successfully bound.
        mgr.recover()
        mgr._pool.submit(lambda: None).result(4)
        assert [r.transfer_id for r in resumed] == [public.id]
        assert resumed[0].filename_template == pattern
        assert mgr.get(paused.id).status == "paused" and mgr.get(paused.id).progress == 60
        assert mgr.has_paused()
        assert mgr.get(queued.id).status == "paused"
        assert "从头下载" in mgr.get(queued.id).message
        for old in (signed, session):
            flags = mgr.get(old.id).to_dict()
            assert flags["status"] == "failed" and flags["can_refresh"] and not flags["can_retry"]
            assert not mgr.retry(old.id)
        fresh = url + f"d.mp4?sig={secret}-refreshed"
        assert mgr.refresh(signed.id, fresh)
        mgr._pool.submit(lambda: None).result(4)
        assert resumed[-1].transfer_id == signed.id and resumed[-1].url == fresh
        assert resumed[-1].filename_template == pattern
        assert secret not in path.read_text("utf8")
    finally:
        mgr.shutdown(wait=True)


def test_cancel_during_pause_and_failed_record_cleanup(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    discarded = []

    def fail(req, **kwargs):
        started.set()
        release.wait(3)
        return DownloadResult(False, req.url, "direct", error="connection lost")

    monkeypatch.setattr(router, "execute", fail)
    monkeypatch.setattr(queue_mgr.direct_engine, "discard_transfer", lambda folder, tid: discarded.append(tid))
    mgr = QueueManager(1, None)
    try:
        active, queued, failed = [mgr.submit(DownloadRequest(f"https://example.test/{i}.mp4", str(tmp_path)))
                                   for i in range(3)]
        assert started.wait(2)
        assert mgr.pause(active.id) and mgr.cancel(active.id)
        assert mgr.pause(queued.id) and mgr.cancel(queued.id)
        release.set()
        mgr._pool.submit(lambda: None).result(4)
        assert active.status == queued.status == "canceled" and failed.status == "failed"
        assert set(discarded) == {active.id, queued.id}
        assert mgr.clear_finished() == 3 and discarded[-1] == failed.id
    finally:
        release.set()
        mgr.shutdown(wait=True)


def test_unvalidated_stream_has_no_pause_control(tmp_path, monkeypatch):
    connected = threading.Event()

    def worker(req, on_progress, cancel):
        on_progress.set_resumable(False)
        connected.set()
        cancel.wait(3)
        return DownloadResult(False, req.url, "direct")

    monkeypatch.setattr(router, "execute", worker)
    mgr = QueueManager(1, None)
    try:
        task = mgr.submit(DownloadRequest("https://example.test/movie.mp4", str(tmp_path)))
        assert connected.wait(2)
        assert not task.to_dict()["can_pause"] and not mgr.pause(task.id)
        assert mgr.cancel(task.id)
    finally:
        mgr.shutdown(wait=True)
