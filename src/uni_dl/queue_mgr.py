"""Thread-pool download queue manager with JSON history persistence."""

from __future__ import annotations

import json
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from . import router
from .config import HISTORY_FILE
from .engines.base import DownloadRequest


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
            for item in raw[-100:]:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                filtered = {k: v for k, v in item.items() if k in known}
                rec = TaskRecord(**filtered)
                if rec.status in ("queued", "running"):
                    rec.status = "canceled"
                    rec.message = "Interrupted by previous exit"
                self._tasks[rec.id] = rec
                self._order.append(rec.id)
        except (OSError, ValueError, TypeError):
            pass

    def _save_history(self) -> None:
        if not self._history_path:
            return
        with self._lock:
            rows = [self._tasks[tid].to_dict() for tid in self._order[-200:] if tid in self._tasks]
        try:
            self._history_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._history_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            tmp.replace(self._history_path)
        except OSError:
            pass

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
            self._tasks[tid] = rec
            self._order.append(tid)
            self._cancels[tid] = cancel_ev
        self._pool.submit(self._run_task, tid, req, cancel_ev)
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
                if rec:
                    rec.status = "canceled"
                    rec.message = "Cancelled"
                    rec.updated_at = time.time()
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

        res = router.execute(req, on_progress=_on_progress, cancel=cancel_ev)
        with self._lock:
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
            ids = list(reversed(self._order))[:limit]
            return [self._tasks[tid].to_dict() for tid in ids if tid in self._tasks]

    def active_count(self) -> int:
        with self._lock:
            return sum(1 for t in self._tasks.values() if t.status in ("queued", "running"))

    def cancel(self, tid: str) -> bool:
        with self._lock:
            rec = self._tasks.get(tid)
            ev = self._cancels.get(tid)
            if not rec:
                return False
            if ev:
                ev.set()
            if rec.status in ("queued", "running"):
                rec.status = "canceled"
                rec.message = "Cancelling..."
                rec.updated_at = time.time()
                return True
            return False

    def clear_finished(self) -> int:
        removed = 0
        with self._lock:
            keep_ids = []
            for tid in self._order:
                t = self._tasks.get(tid)
                if t and t.status in ("queued", "running"):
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
            for ev in self._cancels.values():
                ev.set()
        self._save_history()
        self._pool.shutdown(wait=wait, cancel_futures=True)
