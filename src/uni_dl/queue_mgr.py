"""Thread-pool download queue manager with JSON history persistence."""

from __future__ import annotations

import json
import logging
import re
import secrets
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from . import router
from .config import HISTORY_FILE, write_json_atomic
from .engines import direct_engine
from .engines.base import DownloadRequest, DownloadResult

_HISTORY_LIMIT = 200
_ACTIVE = ("queued", "running", "pausing", "paused")
_log = logging.getLogger(__name__)


class _Stop(threading.Event):
    paused = False


def _resource(url: str) -> str:
    """Public identity for matching a new signed URL. Never persist its credentials."""
    try:
        u = urlsplit(url)
        if u.scheme in ("http", "https") and u.hostname and "@" not in u.netloc:
            return u._replace(query="", fragment="").geturl()
    except ValueError:
        pass
    return ""


@dataclass
class TaskRecord:
    id: str
    url: str
    output_dir: str
    engine_plan: list[str]
    engine_used: str = ""
    status: str = "queued"  # queued | running | pausing | paused | done | failed | canceled
    progress: float | None = None
    message: str = "Queued"
    title: str = ""
    files: list[str] = field(default_factory=list)
    error: str = ""
    audio_only: bool = False
    as_gif: bool = False
    quality: str = "best"
    media_hint: str = ""
    can_retry: bool = False
    resumable: bool | None = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    filename_template: str = ""
    request_id: str = ""
    media_key: str = ""
    source_page: str = ""
    output_format: str = ""
    folder_template: str = ""
    metadata: dict[str, str] = field(default_factory=dict)

    @property
    def direct(self) -> bool:
        return self.engine_plan == ["direct"] and not self.audio_only and not self.as_gif and not self.output_format

    @property
    def can_pause(self) -> bool:
        return self.status == "queued" or (self.status == "running" and self.direct and self.resumable is not False)

    def direct_request(self) -> DownloadRequest:
        return DownloadRequest(self.url, self.output_dir, engine="direct", quality=self.quality,
                               media_hint=self.media_hint, title_hint=self.title, transfer_id=self.id,
                               filename_template=self.filename_template, folder_template=self.folder_template,
                               metadata=self.metadata, source_page=self.source_page, media_key=self.media_key)

    def to_dict(self) -> dict[str, Any]:
        public = asdict(self)
        for key in ("filename_template", "metadata", "folder_template"):
            public.pop(key)
        return dict(public, can_pause=self.can_pause, can_resume=self.status == "paused",
                    can_promote=self.status == "queued",
                    can_refresh=self.direct and self.status == "failed" and bool(_resource(self.url)))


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
        self._cancels: dict[str, _Stop] = {}
        self._pending: deque[str] = deque()
        self._requests: dict[str, DownloadRequest] = {}  # Never serialize requests or cookies.
        self._interrupted: set[str] = set()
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
            for item in raw:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                    continue
                if not re.fullmatch(r"[0-9a-f]{12}", item["id"]) or item["id"] in self._tasks:
                    continue
                filtered = {k: v for k, v in item.items() if k in known}
                rec = TaskRecord(**filtered)
                rec.can_retry = False
                if rec.direct and (rec.status in _ACTIVE or rec.status == "failed"):
                    if item.get("restorable") and rec.url and _resource(rec.url) == rec.url:
                        self._requests[rec.id] = rec.direct_request()
                        if rec.status in ("running", "queued"):
                            self._interrupted.add(rec.id)
                        if rec.status == "failed":
                            rec.can_retry = True
                        else:
                            rec.status, rec.message = "paused", "已暂停"
                    else:
                        rec.status, rec.error = "failed", "请重新拖动原文件以刷新下载地址"
                        rec.message = "需要新链接"
                elif rec.status in _ACTIVE:
                    rec.status = "canceled"
                    rec.message = "Interrupted by previous exit"
                self._tasks[rec.id] = rec
                self._order.append(rec.id)
        except (OSError, ValueError, TypeError):
            pass

    def recover(self, proxy: str = "") -> None:
        """Only start network jobs once this process owns the listening socket."""
        for tid, req in list(self._requests.items()):
            req.proxy = proxy
            rec = self._tasks[tid]
            if rec.status == "paused" and self._paused(rec) and tid in self._interrupted:
                self.resume(tid)
        self._interrupted.clear()

    @staticmethod
    def _paused(rec: TaskRecord) -> bool:
        check = direct_engine.transfer_progress(rec.output_dir, rec.id) if rec.direct else None
        rec.status, rec.message = "paused", "已暂停"
        if check:
            done, total = check
            rec.progress = round(100 * done / total, 1)
        elif rec.direct:
            rec.progress, rec.message = 0, "已暂停，继续时从头下载"
        return bool(check)

    def _snapshot(self, rec: TaskRecord) -> dict[str, Any]:
        row = asdict(rec)
        if not rec.direct or not rec.filename_template or rec.status in ("done", "canceled"):
            row.pop("filename_template")
        if not rec.direct or rec.status in ("done", "canceled"):
            row.pop("folder_template")
            row.pop("metadata")
        req = self._requests.get(rec.id)
        if rec.id in self._interrupted:
            row["status"] = "running"
        row["url"] = _resource(rec.url)
        if req:
            private = req.url != row["url"] or req.cookies or req.cookies_file or req.cookies_browser
            if rec.direct:
                row["restorable"] = bool(row["url"] and not private)
            if private or req.proxy:
                row["message"], row["error"] = "", ""
        # Download errors and progress can include temporary links and proxy credentials.
        for field_name in ("error", "message", "title"):
            if "://" in row[field_name]:
                row[field_name] = ""
        return row

    def _forget(self, tid: str) -> None:
        rec = self._tasks.pop(tid)
        self._requests.pop(tid, None)
        if rec.direct and rec.status == "failed":
            self._discard(rec.output_dir, tid)

    @staticmethod
    def _discard(folder: str, tid: str) -> None:
        try:
            direct_engine.discard_transfer(folder, tid)
        except OSError:
            _log.warning("Could not remove checkpoint for task %s", tid)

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
                            self._forget(tid)
                if not self._history_path:
                    return
                rows = [self._snapshot(self._tasks[tid]) for tid in self._order]
            try:
                write_json_atomic(self._history_path, rows)
            except OSError:
                _log.warning("Failed to save download history", exc_info=True)

    def _enqueue(self, rec: TaskRecord, req: DownloadRequest) -> None:
        if self._closed:
            raise RuntimeError("Download queue is shutting down")
        ev = _Stop()
        # Pick the job when a slot opens, so a queued job can be moved forward.
        self._pool.submit(self._run_task)
        self._pending.append(rec.id)
        self._cancels[rec.id] = ev
        self._requests[rec.id] = req
        self._interrupted.discard(rec.id)
        rec.status, rec.message = "queued", "Queued"
        rec.resumable = None
        rec.can_retry, rec.error = False, ""
        rec.updated_at = time.time()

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
            media_hint=req.media_hint,
            filename_template=req.filename_template, request_id=req.request_id, media_key=req.media_key,
            source_page=req.source_page, output_format=req.output_format,
            folder_template=req.folder_template, metadata=req.metadata.copy(),
        )
        with self._lock:
            self._enqueue(rec, replace(req, transfer_id=tid if rec.direct else ""))
            self._tasks[tid] = rec
            self._order.append(tid)
        if rec.direct or rec.request_id:
            self._save_history()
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
        request_id: str = "",
        media_key: str = "",
        source_page: str = "",
    ) -> TaskRecord:
        """Record an already-written file (e.g. Canvas PNG / inline SVG) in queue history."""
        tid = secrets.token_hex(6)
        now = time.time()
        rec = TaskRecord(
            id=tid,
            url=url or file_path, request_id=request_id, media_key=media_key,
            source_page=source_page, media_hint="image",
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

    def _run_task(self) -> None:
        with self._lock:
            if not self._pending:
                return
            tid = self._pending.popleft()
            rec, req, cancel_ev = self._tasks[tid], self._requests[tid], self._cancels[tid]
            rec.status = "running"
            rec.message = f"Starting ({' -> '.join(rec.engine_plan)})"
            rec.updated_at = time.time()

        def _on_progress(pct: float | None, msg: str) -> None:
            with self._lock:
                r = self._tasks.get(tid)
                if r and r.status == "running" and self._cancels.get(tid) is cancel_ev:
                    if pct is not None:
                        r.progress = round(pct, 1)
                    if msg:
                        r.message = msg[:160]
                    r.updated_at = time.time()

        def _resumable(value: bool) -> None:
            with self._lock:
                if self._cancels.get(tid) is cancel_ev:
                    rec.resumable = value

        _on_progress.set_resumable = _resumable
        try:
            res = router.execute(req, on_progress=_on_progress, cancel=cancel_ev)
        except Exception as exc:
            # Exceptions outside an engine's own error handler must still finish the job.
            res = DownloadResult(
                ok=False, url=req.url, engine=rec.engine_plan[0], error=str(exc) or type(exc).__name__,
            )
        with self._lock:
            r = self._tasks.get(tid)
            if not r or self._cancels.get(tid) is not cancel_ev:
                if req.transfer_id and not cancel_ev.paused:
                    self._discard(req.output_dir, tid)
                return
            self._cancels.pop(tid)
            r.engine_used = res.engine
            r.updated_at = time.time()
            if res.ok:
                # A pause may arrive after publication. Never queue a second copy.
                r.status = "done"
                r.progress = 100.0
                r.files = res.files
                r.title = res.title or r.title
                r.message = res.message or "Done"
                r.error = ""
                self._requests.pop(tid, None)
            elif cancel_ev.paused:
                self._paused(r)
            else:
                r.status = "failed"
                r.error = res.error
                r.can_retry = True
                r.message = "Failed"
        self._save_history()

    def get(self, tid: str) -> TaskRecord | None:
        with self._lock:
            return self._tasks.get(tid)

    def list_tasks(self, limit: int = 50, *, watch: set[str] | None = None) -> list[dict[str, Any]]:
        with self._lock:
            # Active jobs remain visible even in a batch larger than the history window.
            active = [tid for tid in reversed(self._order) if self._tasks[tid].status in ("running", "pausing")]
            active.extend(self._pending)
            active.extend(tid for tid in reversed(self._order) if self._tasks[tid].status == "paused")
            recent = [tid for tid in reversed(self._order) if self._tasks[tid].status not in _ACTIVE]
            # A gallery may finish out of order while younger items fill the
            # entire queue. Allow its owner to collect each final result once.
            end = max(0, limit - len(active))
            ids = active + recent[:end]
            if watch:
                ids.extend(tid for tid in recent[end:] if tid in watch)
            return [self._tasks[tid].to_dict() for tid in ids]

    def match_media(self, key: str) -> list[dict[str, Any]]:
        with self._lock:
            return [self._tasks[i].to_dict() for i in reversed(self._order) if self._tasks[i].media_key == key]

    def receipt(self, request_id: str) -> list[dict[str, Any]]:
        with self._lock:
            return [t.to_dict() for t in self._tasks.values() if request_id and t.request_id == request_id]

    def active_count(self) -> int:
        with self._lock:
            return len(self._cancels)

    def has_paused(self) -> bool:
        # Paused jobs occupy no worker, but may still require an in-memory session.
        with self._lock:
            return any(rec.status == "paused" for rec in self._tasks.values())

    def promote(self, tid: str) -> bool:
        with self._lock:
            if tid not in self._pending:
                return False
            self._pending.remove(tid)
            self._pending.appendleft(tid)
            return True

    def pause(self, tid: str) -> bool:
        with self._lock:
            rec = self._tasks.get(tid)
            if not rec or not rec.can_pause or self._closed:
                return False
            ev = self._cancels[tid]
            ev.paused = True
            ev.set()
            if rec.status == "queued":
                self._pending.remove(tid)
                self._cancels.pop(tid)
                rec.status, rec.message = "paused", "已暂停"
            else:
                # Do not permit resume until the worker has closed its files.
                rec.status, rec.message = "pausing", "正在暂停"
            rec.updated_at = time.time()
        self._save_history()
        return True

    def _restart(self, tid: str, expected: str, *, url: str = "", **headers: Any) -> bool:
        with self._lock:
            rec = self._tasks.get(tid)
            req = self._requests.get(tid)
            if not rec or rec.status != expected or self._closed:
                return False
            if url:
                if not rec.direct or not _resource(url) or _resource(url) != _resource(rec.url):
                    raise ValueError("新地址与原文件不匹配")
                req = replace(req or rec.direct_request(), url=url, cookies_file="", cookies_browser="", **headers)
                rec.url = url
            if not req:
                return False
            self._enqueue(rec, req)
            self._order.remove(tid)
            self._order.append(tid)
        self._save_history()
        return True

    def resume(self, tid: str) -> bool:
        return self._restart(tid, "paused")

    def retry(self, tid: str) -> bool:
        return self._restart(tid, "failed")

    def refresh(self, tid: str, url: str, *, referer: str = "", user_agent: str = "",
                cookies: list[dict] | None = None, proxy: str = "") -> bool:
        if not url or any(ch.isspace() for ch in url) or any(ch in referer + user_agent for ch in "\r\n"):
            raise ValueError("需要有效的 HTTP(S) 文件地址")
        return self._restart(tid, "failed", url=url, referer=referer, user_agent=user_agent,
                             cookies=cookies or [], proxy=proxy)

    def cancel(self, tid: str) -> bool:
        with self._lock:
            rec = self._tasks.get(tid)
            if not rec or rec.status not in _ACTIVE or self._closed:
                return False
            ev = self._cancels.pop(tid, None)
            if ev:
                ev.paused = False
                ev.set()
            if rec.status == "queued":
                self._pending.remove(tid)
            if rec.direct and rec.status in ("paused", "queued"):
                self._discard(rec.output_dir, tid)
            self._requests.pop(tid, None)
            self._interrupted.discard(tid)
            rec.status = "canceled"
            rec.message = "Cancelled"
            rec.updated_at = time.time()
        self._save_history()
        return True

    def clear_finished(self, ids: set[str] | None = None, *, completed_only: bool = False) -> int:
        removed = 0
        with self._lock:
            keep_ids = []
            for tid in self._order:
                t = self._tasks.get(tid)
                if t and (t.status in _ACTIVE or (ids is not None and tid not in ids)
                          or (completed_only and t.status != "done")):
                    keep_ids.append(tid)
                else:
                    self._forget(tid)
                    removed += 1
            self._order = keep_ids
        self._save_history()
        return removed

    def shutdown(self, wait: bool = False) -> None:
        with self._lock:
            self._closed = True
            for tid, ev in self._cancels.items():
                rec = self._tasks[tid]
                if rec.direct:
                    if not ev.paused:
                        self._interrupted.add(tid)
                    ev.paused = True
                    rec.status, rec.message = "paused", "已暂停"
                else:
                    rec.status, rec.message = "canceled", "Cancelled"
                ev.set()
                rec.updated_at = time.time()
            self._cancels.clear()
            self._pending.clear()
        self._pool.shutdown(wait=wait, cancel_futures=True)
        self._save_history()
