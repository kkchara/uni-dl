"""Bounded HTTP byte ranges and validated checkpoints for a single transfer."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

from ..config import write_json_atomic
from .base import is_html_bytes

_MB = 1024 * 1024
_ETAG = re.compile(r'"[!#-~]{1,512}"')
_REPORT_INTERVAL = .25


class _Restart(Exception):
    """A server ignored ranges or the representation changed."""


def _validator(headers: dict[str, str]) -> str:
    etag = headers.get("etag")
    if etag:
        return etag if _ETAG.fullmatch(etag) else ""
    # HTTP permits a Last-Modified validator for If-Range only when strong.
    date, mod = headers.get("date"), headers.get("last-modified")
    if date and mod and re.fullmatch(r"[ -~]{1,64}", mod):
        try:
            if (parsedate_to_datetime(date) - parsedate_to_datetime(mod)).total_seconds() >= 60:
                return mod
        except (ValueError, TypeError, OverflowError):
            pass
    return ""


def _resource(url: str, token: str) -> str:
    # A refreshed signed URL may have a new query. Only tolerate that for
    # the same origin and path with a strong entity tag, never for timestamps.
    if _ETAG.fullmatch(token):
        url = urlsplit(url)._replace(query="", fragment="").geturl()
    return hashlib.sha256(url.encode()).hexdigest()


def _connections(total: int) -> int:
    return 8 if total >= 1024 * _MB else 4 if total >= 100 * _MB else 2 if total >= 10 * _MB else 1


def _size(n: float) -> str:
    return f"{n / _MB:.1f} MB" if n >= _MB else f"{n / 1024:.0f} KB"


@dataclass
class _Plan:
    total: int
    token: str
    resource: str
    target: str
    offsets: list[int]  # next unwritten byte per range, including partial ranges

    def boundary(self, index: int) -> int:
        return self.total * index // len(self.offsets)

    @property
    def done(self) -> int:
        return sum(pos - self.boundary(i) for i, pos in enumerate(self.offsets))


def _part(folder: str | Path, tid: str) -> Path:
    if not re.fullmatch(r"[a-f0-9]{12}", tid):
        raise ValueError("Invalid transfer id")
    return Path(folder) / f".udl-{tid}.part"


def _load(part: Path) -> _Plan | None:
    state = part.with_suffix(".json")
    try:
        if part.is_symlink() or state.is_symlink() or state.stat().st_size > 4096:
            return None
        plan = _Plan(**json.loads(state.read_text(encoding="utf-8")))
        stat = part.stat()
        if (type(plan.total) is not int or not 0 < stat.st_size <= plan.total or stat.st_nlink != 1
                or not re.fullmatch(r"[ -~]{1,514}", plan.token)
                or not isinstance(plan.offsets, list) or not 1 <= len(plan.offsets) <= 16):
            return None
        for i, pos in enumerate(plan.offsets):
            start, end = plan.boundary(i), plan.boundary(i + 1)
            if type(pos) is not int or not start <= pos <= end or (pos > start and pos > stat.st_size):
                return None
        return plan
    except (OSError, ValueError, TypeError):
        pass
    return None


def transfer_progress(output_dir: str | Path, transfer_id: str) -> tuple[int, int] | None:
    if transfer_id and (plan := _load(_part(output_dir, transfer_id))):
        return plan.done, plan.total
    return None


def discard_transfer(output_dir: str | Path, transfer_id: str) -> None:
    if transfer_id:
        part = _part(output_dir, transfer_id)
        part.unlink(missing_ok=True)
        part.with_suffix(".json").unlink(missing_ok=True)


def _headers(resp, ranged):
    status = resp.status_code
    if status in (408, 429, 500, 502, 503, 504):
        raise ConnectionError(f"HTTP {status}")
    if ranged and status in (200, 400, 403, 416):
        raise _Restart()
    info = {k.lower(): v.strip() for k, v in resp.headers.items()}
    # Some media servers send a full representation as 206 even without Range.
    if not ranged and status == 206:
        total = int(info.get("content-length", "0"))
        if total and info.get("content-range", "").lower() == f"bytes 0-{total - 1}/{total}":
            status = 200
    if status != (206 if ranged else 200):
        raise ValueError(f"HTTP {status}")
    if info.get("content-type", "").split(";")[0].strip().lower() in ("text/html", "application/json"):
        raise ValueError("Server returned a page instead of a downloadable file")
    return info


class _Transfer:
    def __init__(self, fetch, url, fp, state, progress, cancel):
        self.fetch, self.url, self.fp, self.state = fetch, url, fp, state
        self.progress, self.cancel = progress, cancel
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.saved = self.last = time.monotonic()
        self.speed = 0
        self.received = 0
        self.plan = self.info = None

    def checkpoint(self):
        if self.state and self.plan and self.plan.token and self.plan.done:
            self.fp.flush()
            os.fsync(self.fp.fileno())
            write_json_atomic(self.state, asdict(self.plan))
            self.saved = time.monotonic()

    def _write(self, index, chunk):
        plan = self.plan
        with self.lock:
            if self.fp.tell() != plan.offsets[index]:
                self.fp.seek(plan.offsets[index])
            self.fp.write(chunk)
            plan.offsets[index] += len(chunk)
            self.received += len(chunk)
            now = time.monotonic()
            if now - self.saved >= 2:
                self.checkpoint()
            if not self.progress or (now - self.last < _REPORT_INTERVAL and plan.done != plan.total):
                return
            rate = self.received / max(.01, now - self.last)
            self.speed = .65 * self.speed + .35 * rate if self.speed else rate
            self.received = 0
            self.last = now
            done = plan.done
            msg = _size(done) + (f" / {_size(plan.total)}" if plan.total else "")
            msg += f" · {_size(self.speed)}/s"
            if plan.total > done:
                msg += f" · 剩 {math.ceil((plan.total - done) / self.speed)} 秒"
            self.progress(done * 100 / plan.total if plan.total else None, msg)

    def _read(self, resp, index, initial=False):
        plan = self.plan
        end = plan.boundary(index + 1)
        split = initial and len(plan.offsets) > 1
        for chunk in resp.iter_content(chunk_size=None if hasattr(resp, "curl") else 128 * 1024):
            if self.stop.is_set():
                return
            if self.cancel and self.cancel.is_set():
                raise InterruptedError("Download cancelled")
            if not chunk:
                continue
            if end and plan.offsets[index] + len(chunk) > end:
                if not split:
                    raise _Restart()
                chunk = chunk[:end - plan.offsets[index]]
            self._write(index, chunk)
            if split and plan.offsets[index] == end:
                return
        if end and plan.offsets[index] != end:
            raise ConnectionError("Incomplete download")

    def _range(self, index):
        if self.stop.is_set() or self.cancel and self.cancel.is_set():
            return
        plan = self.plan
        start, end = plan.offsets[index], plan.boundary(index + 1)
        if start == end:
            return
        headers = {"Range": f"bytes={start}-{end - 1}", "If-Range": plan.token}
        with self.fetch(self.url, headers) as resp:
            h = _headers(resp, True)
            target = str(getattr(resp, "url", "") or self.url)
            if (h.get("content-range", "").lower() != f"bytes {start}-{end - 1}/{plan.total}"
                    or h.get("content-length", str(end - start)) != str(end - start)
                    or h.get("content-encoding", "identity").lower() != "identity"
                    or _validator(h) != plan.token or _resource(target, plan.token) != plan.target):
                raise _Restart()
            if not self.info:
                self.info, self.final_url = h, target
            self._read(resp, index)

    def _parts(self, limit, initial=None):
        plan = self.plan
        count = min(_connections(plan.total), limit, len(plan.offsets))
        # Reuse the initial response for the first range. Each free worker then
        # claims another range, including the worker that made the first request.
        pending = iter(range(int(initial is not None), len(plan.offsets)))

        def worker(first=None):
            try:
                if first is not None:
                    self._read(first, 0, True)
                    if count > 1:
                        first.close()
                for index in pending:
                    self._range(index)
            except BaseException:
                self.stop.set()
                raise

        if count == 1:
            return worker(initial)
        with ThreadPoolExecutor(max_workers=count - 1) as pool:
            workers = [pool.submit(worker) for _ in range(count - 1)]
            worker(initial)
            for job in workers:
                job.result()

    def _start(self, limit, allow_ranges):
        with self.fetch(self.url, {}) as resp:
            h = self.info = _headers(resp, False)
            self.final_url = str(getattr(resp, "url", "") or self.url)
            total = int(h.get("content-length", "0"))
            if h.get("content-encoding", "identity").lower() != "identity":
                total = 0  # Encoded length differs from bytes returned by iter_content.
            ranges = h.get("accept-ranges", "").lower()
            token = _validator(h) if allow_ranges and total > 0 and ranges == "bytes" else ""
            if set_resumable := getattr(self.progress, "set_resumable", None):
                set_resumable(bool(token))
            workers = min(limit, _connections(total)) if token else 1
            n = workers * 2 if workers > 1 else 1
            if self.state:
                self.state.unlink(missing_ok=True)
            self.fp.truncate(0)
            self.plan = _Plan(total, token, _resource(self.url, token), _resource(self.final_url, token),
                              [i * total // n for i in range(n)])
            self._parts(limit, resp)

    def run(self, resume):
        self.plan = resume
        limit, restarted = 8, False
        for attempt in range(4):
            if self.cancel and self.cancel.is_set():
                raise InterruptedError("Download cancelled")
            self.stop.clear()
            try:
                if not restarted and self.plan and self.plan.token and self.plan.done < self.plan.total:
                    self._parts(limit)
                else:
                    self._start(limit, not restarted)
                if self.cancel and self.cancel.is_set():
                    raise InterruptedError("Download cancelled")
                if not self.plan.done or self.plan.total and self.plan.total != self.plan.done:
                    raise ValueError("Empty or incomplete download")
                return
            except InterruptedError:
                raise
            except _Restart:
                if restarted or attempt == 3:
                    raise ValueError("Invalid HTTP range or file length")
                # Keep a checkpoint until a fresh GET is accepted. A 403 can
                # be a server refusing ranges or an expired signed URL.
                limit, restarted = 1, True
            except OSError as exc:
                if (exc.errno and not isinstance(exc, (ConnectionError, TimeoutError))) or attempt == 3:
                    raise
                if self.plan:
                    limit = min(limit, _connections(self.plan.total))
                limit = max(1, limit // 2)
                delay = .25 * (2 ** attempt)
                if self.cancel:
                    self.cancel.wait(delay)
                else:
                    time.sleep(delay)


@contextmanager
def receive(fetch, url, folder, tid, progress, cancel):
    """Yield a validated private file to publish, preserving recoverable queue work."""
    if tid:
        part = _part(folder, tid)
        state = part.with_suffix(".json")
        resume = _load(part)
        if resume and resume.resource != _resource(url, resume.token):
            resume = None
        if not resume:
            discard_transfer(folder, tid)
        if resume:
            fp = part.open("r+b")
        else:
            fp = os.fdopen(os.open(part, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600), "w+b")
    else:
        fp = tempfile.NamedTemporaryFile(prefix=".udl-", suffix=".part", dir=folder, delete=False)
        part, state, resume = Path(fp.name), None, None
    keep = False
    try:
        with fp:
            task = _Transfer(fetch, url, fp, state, progress, cancel)
            try:
                task.run(resume)
            except Exception:
                if state and (not cancel or not cancel.is_set() or getattr(cancel, "paused", False)):
                    task.checkpoint()
                    keep = bool(task.plan and task.plan.token and task.plan.done)
                raise
            fp.seek(0)
            head = fp.read(64)
            if is_html_bytes(head):
                raise ValueError("Server returned an HTML page instead of media")
        yield part, task.final_url, task.info, head
    finally:
        if not keep:
            part.unlink(missing_ok=True)
            if state:
                state.unlink(missing_ok=True)
