"""Thread-pool download queue manager with JSON history persistence."""

from __future__ import annotations

import json
import logging
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from . import router
from .config import HISTORY_FILE, write_json_atomic
from .engines.base import DownloadRequest, DownloadResult

_HISTORY_LIMIT = 200
_ACTIVE = ("queued", "running")
_log = logging.getLogger(__name__)


@dataclass
class TaskRecord:
    id: str
    url: str
    output_dir: str
    engine_plan: list[str]
    engine_used: str = ""
    status: str = "queued"  # queued | running | done | failed | canceled
    progress: float | None = None
    message: str = "Queued"
    title: str = ""
    files: list[str] = field(default_factory=list)
    error: str = ""
    audio_only: bool = False
    as_gif: bool = False
    quality: str = "best"
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class QueueManager:
    """Manages concurrent downloads for both batch CLI runs and the local HTTP server."""

    def __init__(self, max_workers: int = 3, history_path: Path | None = HISTORY_FILE) -> None:
        self._max_workers = max(1, int(max_workers or 1))
        self._pool = ThreadPoolExecutor(max_workers=self._max_workers, thread_name_prefix="unidl-worker")
        self._lock = threading.RLock()
        self._history_lock = threading.Lock()
        self._closed = False
        self._tasks: dict[str, TaskRecord] = {}
        self._order: list[str] = []
        self._cancels: dict[str, threading.Event] = {}
        self._history_path = history_path
        self._load_history()

    def _load_history(self) -> None:
        if not self._history_path or not self._history_path.exists():
            return
        try:
            raw = json.loads(self._history_path.read_text(encoding="utf-8"))
            if not isinstance(raw, list):
                return
            known = {f.name for f in TaskRecord.__dataclass_fields__.values()}
            for item in raw[-_HISTORY_LIMIT:]:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                filtered = {k: v for k, v in item.items() if k in known}
                rec = TaskRecord(**filtered)
                if rec.status in _ACTIVE:
                    rec.status = "canceled"
                    rec.message = "Interrupted by previous exit"
                self._tasks[rec.id] = rec
                self._order.append(rec.id)
        except (OSError, ValueError, TypeError):
            pass

    def _save_history(self) -> None:
        # Serialize from snapshot to publish, but let downloads report progress during disk I/O.
        with self._history_lock:
            with self._lock:
                if len(self._order) > _HISTORY_LIMIT:
                    finished = [tid for tid in self._order if self._tasks[tid].status not in _ACTIVE]
                    stale = set(finished[:-_HISTORY_LIMIT])
                    if stale:
                        self._order = [tid for tid in self._order if tid not in stale]
                        for tid in stale:
                            self._tasks.pop(tid, None)
                if not self._history_path:
                    return
                rows = [self._tasks[tid].to_dict() for tid in self._order[-_HISTORY_LIMIT:]]
            try:
                write_json_atomic(self._history_path, rows)
            except OSError:
                _log.warning("Failed to save download history", exc_info=True)

    def submit(self, req: DownloadRequest) -> TaskRecord:
        plan = router.plan_route(req)
        tid = secrets.token_hex(6)
        rec = TaskRecord(
            id=tid,
            url=req.url,
            output_dir=req.output_dir,
            engine_plan=plan,
            title=req.title_hint or "",
            audio_only=req.audio_only,
            as_gif=req.as_gif,
            quality=req.quality,
        )
        cancel_ev = threading.Event()
        with self._lock:
            if self._closed:
                raise RuntimeError("Download queue is shutting down")
            self._pool.submit(self._run_task, tid, req, cancel_ev)
            self._tasks[tid] = rec
            self._order.append(tid)
            self._cancels[tid] = cancel_ev
        return rec

    def record_instant_file(
        self,
        *,
        title: str,
        output_dir: str,
        file_path: str,
        url: str = "",
        engine: str = "dom-capture",
        message: str = "Saved",
    ) -> TaskRecord:
        """Record an already-written file (e.g. Canvas PNG / inline SVG) in queue history."""
        tid = secrets.token_hex(6)
        now = time.time()
        rec = TaskRecord(
            id=tid,
            url=url or file_path,
            output_dir=output_dir,
            engine_plan=[engine],
            engine_used=engine,
            status="done",
            progress=100.0,
            message=message,
            title=title or Path(file_path).name,
            files=[file_path],
            as_gif=False,
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._tasks[tid] = rec
            self._order.append(tid)
        self._save_history()
        return rec

    def _run_task(self, tid: str, req: DownloadRequest, cancel_ev: threading.Event) -> None:
        with self._lock:
            rec = self._tasks.get(tid)
            if rec is None or cancel_ev.is_set():
                return
            rec.status = "running"
            rec.message = f"Starting ({' -> '.join(rec.engine_plan)})"
            rec.updated_at = time.time()

        def _on_progress(pct: float | None, msg: str) -> None:
            with self._lock:
                r = self._tasks.get(tid)
                if r and r.status == "running":
                    if pct is not None:
                        r.progress = round(pct, 1)
                    if msg:
                        r.message = msg[:160]
                    r.updated_at = time.time()

        try:
            res = router.execute(req, on_progress=_on_progress, cancel=cancel_ev)
        except Exception as exc:
            # Exceptions outside an engine's own error handler must still finish the job.
            res = DownloadResult(
                ok=False, url=req.url, engine=rec.engine_plan[0], error=str(exc) or type(exc).__name__,
            )
        with self._lock:
            self._cancels.pop(tid, None)
            r = self._tasks.get(tid)
            if r:
                r.engine_used = res.engine
                r.updated_at = time.time()
                if cancel_ev.is_set():
                    r.status = "canceled"
                    r.message = "Cancelled"
                elif res.ok:
                    r.status = "done"
                    r.progress = 100.0
                    r.files = res.files
                    r.title = res.title or r.title
                    r.message = res.message or "Done"
                    r.error = ""
                else:
                    r.status = "failed"
                    r.error = res.error
                    r.message = "Failed"
        self._save_history()

    def get(self, tid: str) -> TaskRecord | None:
        with self._lock:
            return self._tasks.get(tid)

    def list_tasks(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            # Active jobs remain visible even in a batch larger than the history window.
            active = list(reversed(self._cancels))
            recent = [tid for tid in reversed(self._order) if tid not in self._cancels]
            ids = active + recent[:max(0, limit - len(active))]
            return [self._tasks[tid].to_dict() for tid in ids]

    def active_count(self) -> int:
        with self._lock:
            return len(self._cancels)

    def cancel(self, tid: str) -> bool:
        with self._lock:
            rec = self._tasks.get(tid)
            ev = self._cancels.pop(tid, None)
            if not rec or ev is None:
                return False
            ev.set()
            rec.status = "canceled"
            rec.message = "Cancelled"
            rec.updated_at = time.time()
        self._save_history()
        return True

    def clear_finished(self) -> int:
        removed = 0
        with self._lock:
            keep_ids = []
            for tid in self._order:
                t = self._tasks.get(tid)
                if t and t.status in _ACTIVE:
                    keep_ids.append(tid)
                else:
                    self._tasks.pop(tid, None)
                    self._cancels.pop(tid, None)
                    removed += 1
            self._order = keep_ids
        self._save_history()
        return removed

    def shutdown(self, wait: bool = False) -> None:
        with self._lock:
            self._closed = True
            for tid, ev in self._cancels.items():
                ev.set()
                rec = self._tasks[tid]
                rec.status = "canceled"
                rec.message = "Cancelled"
                rec.updated_at = time.time()
            self._cancels.clear()
        self._pool.shutdown(wait=wait, cancel_futures=True)
        self._save_history()
