"""Local HTTP daemon (`udl serve`) for browser extension & userscript integration."""

from __future__ import annotations

import hmac
import json
import os
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from . import APP_NAME, __version__, router
from .config import Config
from .engines.base import DownloadRequest
from .queue_mgr import QueueManager
from .router import VALID_ENGINES
from .urls import extract_urls

_EXTENSION_ORIGIN_PREFIXES = (
    "chrome-extension://",
    "moz-extension://",
    "extension://",
)
_ALLOWED_ORIGIN_PREFIXES = _EXTENSION_ORIGIN_PREFIXES + (
    "http://127.0.0.1",
    "http://localhost",
)
_EXTENSION_CLIENT_HEADER = "uni-dl-extension"
_MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB (plenty for batch URLs + cookies)


def _is_extension_origin(origin: str) -> bool:
    return bool(origin) and any(origin.startswith(prefix) for prefix in _EXTENSION_ORIGIN_PREFIXES)


def _is_allowed_origin(origin: str) -> bool:
    return bool(origin) and any(origin.startswith(prefix) for prefix in _ALLOWED_ORIGIN_PREFIXES)


def _open_directory(path: str) -> None:
    p = Path(path)
    p.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(str(p))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p)])


class UniDLHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], config: Config, queue_mgr: QueueManager) -> None:
        self.config = config
        self.queue_mgr = queue_mgr
        self.started_at = time.time()
        super().__init__(server_address, UniDLRequestHandler)


class UniDLRequestHandler(BaseHTTPRequestHandler):
    server: UniDLHTTPServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep daemon console output concise
        return

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin") or ""
        if _is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Authorization, Content-Type, X-UniDL-Token, X-UniDL-Client",
            )
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_auth(self) -> bool:
        expected = self.server.config.token
        if not expected:
            return True
        auth = (self.headers.get("Authorization") or "").strip()
        provided = ""
        if auth.lower().startswith("bearer "):
            provided = auth[7:].strip()
        if not provided:
            provided = (self.headers.get("X-UniDL-Token") or "").strip()
        if provided and hmac.compare_digest(provided, expected):
            return True
        # Zero-friction auto-connect for local browser extensions:
        # Web pages cannot forge the forbidden `Origin: chrome-extension://...` header
        # and custom headers trigger CORS preflight blocked for non-extension origins.
        if self.server.config.allow_extension_origin:
            origin = (self.headers.get("Origin") or "").strip()
            client = (self.headers.get("X-UniDL-Client") or "").strip()
            if _is_extension_origin(origin) and client == _EXTENSION_CLIENT_HEADER:
                return True
        self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "Unauthorized: invalid or missing token"})
        return False

    def _read_json_body(self) -> dict[str, Any] | None:
        length_raw = self.headers.get("Content-Length") or "0"
        try:
            length = int(length_raw)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid Content-Length"})
            return None
        if length < 0 or length > _MAX_BODY_BYTES:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": "Payload too large"})
            return None
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid JSON body"})
            return None
        if not isinstance(data, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "JSON body must be an object"})
            return None
        return data

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        if path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "app": APP_NAME,
                    "version": __version__,
                    "auth_required": bool(self.server.config.token),
                    "extension_auto_auth": bool(self.server.config.allow_extension_origin),
                    "pid": os.getpid(),
                    "uptime_sec": round(max(0.0, time.time() - self.server.started_at), 1),
                },
            )
            return

        if not self._check_auth():
            return

        if path == "/api/tasks":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "tasks": self.server.queue_mgr.list_tasks(limit=50),
                    "active_count": self.server.queue_mgr.active_count(),
                    "download_dir": self.server.config.download_dir,
                },
            )
            return

        if path.startswith("/api/tasks/"):
            tid = path[len("/api/tasks/"):].strip("/")
            rec = self.server.queue_mgr.get(tid)
            if not rec:
                self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Task not found"})
                return
            self._send_json(HTTPStatus.OK, {"ok": True, "task": rec.to_dict()})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown endpoint: {path}"})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        if not self._check_auth():
            return

        if path == "/api/download":
            body = self._read_json_body()
            if body is None:
                return
            self._handle_download(body)
            return

        if path == "/api/probe":
            body = self._read_json_body()
            if body is None:
                return
            url = str(body.get("url") or "").strip()
            if not url:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing url"})
                return
            req = DownloadRequest(
                url=url,
                output_dir=self.server.config.download_dir,
                quality=str(body.get("quality") or "best"),
                audio_only=bool(body.get("audio_only", False)),
                as_gif=bool(body.get("as_gif", False)),
                media_hint=str(body.get("media_hint") or ""),
            )
            plan = router.plan_route(req)
            self._send_json(HTTPStatus.OK, {"ok": True, "url": url, "engine_plan": plan})
            return

        if path == "/api/shutdown":
            self._send_json(HTTPStatus.OK, {"ok": True, "message": "Shutting down"})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return

        if path == "/api/tasks/clear":
            removed = self.server.queue_mgr.clear_finished()
            self._send_json(HTTPStatus.OK, {"ok": True, "removed": removed})
            return

        if path.startswith("/api/tasks/") and path.endswith("/cancel"):
            tid = path[len("/api/tasks/") : -len("/cancel")].strip("/")
            ok = self.server.queue_mgr.cancel(tid)
            self._send_json(HTTPStatus.OK if ok else HTTPStatus.NOT_FOUND, {"ok": ok, "id": tid})
            return

        if path == "/api/open-dir":
            try:
                _open_directory(self.server.config.download_dir)
                self._send_json(HTTPStatus.OK, {"ok": True, "path": self.server.config.download_dir})
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown endpoint: {path}"})

    def _handle_download(self, body: dict[str, Any]) -> None:
        cfg = self.server.config
        raw_urls: list[str] = []
        if isinstance(body.get("urls"), list):
            for u in body["urls"]:
                if isinstance(u, str):
                    raw_urls.extend(extract_urls(u))
        if isinstance(body.get("url"), str) and body["url"].strip():
            raw_urls.extend(extract_urls(body["url"]))
        if isinstance(body.get("text"), str) and body["text"].strip():
            raw_urls.extend(extract_urls(body["text"]))

        # Deduplicate while preserving order
        urls = list(dict.fromkeys(raw_urls))
        if not urls:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "No valid HTTP(S) URLs found in request"})
            return

        engine = str(body.get("engine") or "auto").strip().lower()
        if engine not in VALID_ENGINES:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": f"Invalid engine '{engine}'"})
            return

        output_dir = str(body.get("output_dir") or cfg.download_dir).strip() or cfg.download_dir
        quality = str(body.get("quality") or cfg.quality).strip()
        audio_only = bool(body.get("audio_only", False))
        as_gif = bool(body.get("as_gif", False))
        referer = str(body.get("referer") or "").strip()
        user_agent = str(body.get("user_agent") or "").strip()
        title_hint = str(body.get("title_hint") or "").strip()
        media_hint = str(body.get("media_hint") or "").strip().lower()
        cookies = body.get("cookies") if isinstance(body.get("cookies"), list) else []
        proxy = cfg.effective_proxy(str(body.get("proxy") or ""))

        created = []
        for u in urls:
            req = DownloadRequest(
                url=u,
                output_dir=output_dir,
                engine=engine,
                quality=quality,
                audio_only=audio_only,
                as_gif=as_gif,
                prefer_mp4=cfg.prefer_mp4,
                embed_metadata=cfg.embed_metadata,
                embed_thumbnail=cfg.embed_thumbnail,
                gif_fps=cfg.gif_fps,
                gif_width=cfg.gif_width,
                proxy=proxy,
                cookies_file=cfg.cookies_file if not cookies else "",
                cookies_browser=cfg.cookies_browser if not cookies else "",
                cookies=cookies,
                referer=referer,
                user_agent=user_agent,
                title_hint=title_hint if len(urls) == 1 else "",
                media_hint=media_hint if len(urls) == 1 else "",
                extra_ytdlp_args=list(cfg.extra_ytdlp_args),
                extra_gallery_args=list(cfg.extra_gallery_args),
            )
            rec = self.server.queue_mgr.submit(req)
            created.append(rec.to_dict())

        self._send_json(HTTPStatus.ACCEPTED, {"ok": True, "count": len(created), "tasks": created})


def create_server(config: Config, queue_mgr: QueueManager | None = None) -> UniDLHTTPServer:
    config.ensure_dirs()
    qm = queue_mgr or QueueManager(max_workers=config.jobs)
    return UniDLHTTPServer((config.host, config.port), config, qm)
