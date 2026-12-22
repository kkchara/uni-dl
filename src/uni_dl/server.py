"""Local HTTP daemon (`udl serve`) for browser extension & userscript integration."""

from __future__ import annotations

import base64
import html
import hmac
import ipaddress
import json
import os
import re
import tempfile
import threading
import time
from dataclasses import replace
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from . import APP_NAME, __version__, desktop, library, router
from .config import CONFIG_FILE, Config, update_config
from .engines.base import DownloadRequest, convert_output, output_format, publish_file, sanitize_filename, write_unique_bytes
from .engines.direct_engine import FILE_EXTS
from .filenames import bind_template, clean_title, prepare_template, render_stem
from .queue_mgr import QueueManager
from .router import VALID_ENGINES
from .urls import extract_urls

_EXTENSION_ORIGIN = re.compile(r"(?:chrome-extension|moz-extension|extension)://[a-zA-Z0-9-]+")
_EXTENSION_CLIENT_HEADER = "uni-dl-extension"
_MAX_BODY_BYTES = 16 * 1024 * 1024  # 16 MiB (supports batch URLs + cookies + canvas exports)


def _is_extension_origin(origin: str) -> bool:
    return bool(_EXTENSION_ORIGIN.fullmatch(origin))


def _is_allowed_origin(origin: str) -> bool:
    return _is_extension_origin(origin) or bool(
        re.fullmatch(r"http://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?", origin)
    )


class UniDLHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        config: Config,
        queue_mgr: QueueManager,
        config_path: Path | None = CONFIG_FILE,
    ) -> None:
        self.config = config
        self.queue_mgr = queue_mgr
        self.config_path = config_path
        self.config_lock = threading.Lock()
        self.picker = desktop.DirectoryPicker()
        # The monitor takes this lock when it verifies that the queue is idle.
        # A submission must be either fully accepted or clearly rejected before restart.
        self.update_lock = threading.Lock()
        self.updating = False
        self.install_guard = os.environ.pop("UNIDL_INSTALL_GUARD", "")
        self.update_status: dict[str, Any] = {}
        self.started_at = time.time()
        super().__init__(server_address, UniDLRequestHandler)

    def service_actions(self) -> None:
        super().service_actions()
        self.picker.close(expired_only=True)

    def server_close(self) -> None:
        self.picker.close()
        super().server_close()

    @property
    def admission_closed(self) -> bool:
        # New services can answer health probes before the external worker
        # commits the installation. Do not accept a job during that window.
        if self.install_guard and not Path(self.install_guard).exists():
            self.install_guard = ""
        return self.updating or bool(self.install_guard)

    @property
    def extension_auto_auth(self) -> bool:
        return self.config.allow_extension_origin and ipaddress.ip_address(self.server_address[0]).is_loopback


def _selection_index(body: dict[str, Any]) -> int:
    """One-based position of a separately submitted item in a selection."""
    value = body.get("filename_index", 0)
    return value if type(value) is int and 0 < value < 2**31 else 0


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
        if self._extension_auto_auth():
            origin = (self.headers.get("Origin") or "").strip()
            client = (self.headers.get("X-UniDL-Client") or "").strip()
            if _is_extension_origin(origin) and client == _EXTENSION_CLIENT_HEADER:
                return True
        self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "Unauthorized: invalid or missing token"})
        # Closing with unread request bytes can reset the connection on Windows
        # before the caller receives the 401. Never parse an unauthenticated body
        # or wait for an unbounded upload.
        if self.command == "POST":
            self.close_connection = True
            previous = self.connection.gettimeout()
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if 0 < size <= 65536:
                    self.connection.settimeout(0.25)
                    self.rfile.read1(size)
            except (OSError, ValueError):
                pass
            finally:
                self.connection.settimeout(previous)
        return False

    def _extension_auto_auth(self) -> bool:
        return (
            self.server.extension_auto_auth
            and ipaddress.ip_address(self.client_address[0]).is_loopback
        )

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
        if path == "/setup" or path.startswith("/setup/"):
            self._serve_setup(path)
            return
        if path == "/api/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "app": APP_NAME,
                    "version": __version__,
                    "task_controls": True,
                    "download_options": True,
                    "directory_picker": True,
                    "auth_required": bool(self.server.config.token),
                    "extension_auto_auth": self._extension_auto_auth(),
                    "auto_update_on_start": bool(self.server.config.auto_update_on_start),
                    "update_status": self.server.update_status,
                    "updating": self.server.admission_closed,
                    "pid": os.getpid(),
                    "uptime_sec": round(max(0.0, time.time() - self.server.started_at), 1),
                },
            )
            return

        if not self._check_auth():
            return

        if path == "/api/config":
            cfg = self.server.config
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "download_dir": cfg.download_dir,
                    "video_dir": cfg.video_dir,
                    "audio_dir": cfg.audio_dir,
                    "image_dir": cfg.image_dir,
                    "quality": cfg.quality,
                    "jobs": cfg.jobs,
                    "allow_extension_origin": self._extension_auto_auth(),
                },
            )
            return

        if path == "/api/tasks":
            cfg = self.server.config
            watch = []
            if self.command == "POST":
                body = self._read_json_body()
                if body is None:
                    return
                watch = body.get("watch", [])
                if not isinstance(watch, list) or not all(
                    isinstance(t, str) and re.fullmatch(r"[a-f0-9]{12}", t) for t in watch
                ):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid task IDs"})
                    return
            tasks = self.server.queue_mgr.list_tasks(limit=50, watch=set(watch))
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "tasks": tasks,
                    "missing": sorted(set(watch).difference(task["id"] for task in tasks)),
                    "active_count": self.server.queue_mgr.active_count(),
                    "download_dir": cfg.download_dir,
                    "video_dir": cfg.video_dir,
                    "audio_dir": cfg.audio_dir,
                    "image_dir": cfg.image_dir,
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

    def _serve_setup(self, path: str) -> None:
        """Serve only bundled guide assets, directly on the loopback origin."""
        port = self.server.server_address[1]
        host = self.headers.get("Host", "")
        if (host not in {f"127.0.0.1:{port}", f"localhost:{port}"}
                or not ipaddress.ip_address(self.server.server_address[0]).is_loopback
                or not ipaddress.ip_address(self.client_address[0]).is_loopback
                or self.headers.get("Origin", f"http://{host}") != f"http://{host}"):
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        assets = {
            "/setup": ("index.html", "text/html"),
            "/setup/install.js": ("install.js", "text/javascript"),
            "/setup/guide.js": ("guide.js", "text/javascript"),
            "/setup/guide.css": ("guide.css", "text/css"),
            "/setup/mark.webp": ("mark.webp", "image/webp"),
        }
        if path not in assets:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        name, mime = assets[path]
        body = (Path(__file__).parent / "setup" / name).read_bytes()
        if path == "/setup":
            from . import updater

            folder = updater.extension_dir_hint(self.server.config.extension_dir)
            if updater.is_firefox_extension_dir(folder):
                folder = updater.find_bundled_extension_dir() or folder
            directory = str(folder) if (folder / "manifest.json").is_file() else ""
            body = (body.decode().replace("{{version}}", __version__)
                    .replace("{{directory}}", html.escape(directory)).encode())
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime if mime.startswith("image/") else mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; "
                         "base-uri 'none'; object-src 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        # Extension GETs may omit Origin. Read-only POST uses the exact same
        # authentication and response as GET, without trusting a bare client header.
        if re.fullmatch(r"/api/tasks(?:/[a-f0-9]{12})?", path):
            return self.do_GET()
        if not self._check_auth():
            return

        if path == "/api/setup-check":
            self._send_json(HTTPStatus.OK, {"ok": True, "app": APP_NAME})
            return

        if path in ("/api/parse", "/api/history", "/api/preview", "/api/receipt", "/api/formats"):
            body = self._read_json_body()
            if body is None:
                return
            queue = self.server.queue_mgr
            try:
                if path == "/api/parse":
                    result = {"ok": True, "urls": list(dict.fromkeys(extract_urls(str(body.get("text") or ""))))}
                elif path == "/api/history":
                    result = library.history(queue, body)
                elif path == "/api/preview":
                    result = {"ok": True, "preview": library.preview(queue, str(body.get("task_id")))}
                elif path == "/api/receipt":
                    with self.server.update_lock:
                        result = {"ok": True, "tasks": queue.receipt(str(body.get("request_id") or ""))}
                else:
                    req = DownloadRequest(str(body.get("url") or ""), "", referer=str(body.get("referer") or ""),
                                          user_agent=str(body.get("user_agent") or ""),
                                          proxy=self.server.config.effective_proxy(""),
                                          cookies=body.get("cookies") if isinstance(body.get("cookies"), list) else [])
                    result = {"ok": True, "formats": library.formats(req)}
                self._send_json(HTTPStatus.OK, result)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        control = re.fullmatch(r"/api/tasks/([a-f0-9]{12})/(pause|resume|retry|refresh|promote)", path)
        if path in ("/api/download", "/api/save-data") or control:
            body = self._read_json_body()
            if body is None:
                return
            with self.server.update_lock:
                if self.server.admission_closed:
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE,
                                    {"ok": False, "error": "本机服务正在更新，请稍后重试"})
                    return
                try:
                    if not control:
                        for key in ("request_id", "media_key"):
                            if not re.fullmatch(r"[A-Za-z0-9_-]{0,96}", str(body.get(key) or "")):
                                raise ValueError("无效的任务标识")
                        accepted = self.server.queue_mgr.receipt(str(body.get("request_id") or ""))
                        if accepted:
                            self._send_json(HTTPStatus.OK, {"ok": True, "tasks": accepted, "count": len(accepted),
                                                            "task": accepted[0], "duplicate": True})
                            return
                    if control:
                        self._handle_task_control(*control.groups(), body)
                    elif path == "/api/download":
                        self._handle_download(body)
                    else:
                        self._handle_save_data(body)
                except (OSError, ValueError, RuntimeError) as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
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
            # A job may have arrived while an upgrade was being prepared.
            # Reject the handoff or close admission under the same queue lock.
            if (expected := self.headers.get("X-UniDL-Update-Pid")) is not None:
                with self.server.update_lock:
                    queue = self.server.queue_mgr
                    if (expected != str(os.getpid()) or self.server.updating
                            or queue.active_count() or queue.has_paused()):
                        self._send_json(HTTPStatus.CONFLICT, {"ok": False, "error": "服务已切换或队列未空闲"})
                        return
                    self.server.updating = True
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

        if path == "/api/config":
            body = self._read_json_body()
            if body is None:
                return
            changes = {}
            for key in ("download_dir", "video_dir", "audio_dir", "image_dir", "quality"):
                if key in body and isinstance(body[key], str):
                    val = body[key].strip()
                    if key in ("download_dir", "quality") and not val:
                        continue
                    changes[key] = val
            try:
                with self.server.config_lock:
                    current = self.server.config
                    cfg = replace(current, **changes)
                    for key, value in changes.items():
                        if key.endswith("_dir") and value:
                            Path(value).mkdir(parents=True, exist_ok=True)
                    if self.server.config_path is not None:
                        # Keep CLI launch overrides in memory only.
                        saved = update_config(changes, self.server.config_path, defaults=current)
                        cfg = replace(saved, host=current.host, port=current.port, jobs=current.jobs,
                                      download_dir=cfg.download_dir)
                    self.server.config = cfg
            except (OSError, ValueError, TypeError) as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
                return
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "download_dir": cfg.download_dir,
                    "video_dir": cfg.video_dir,
                    "audio_dir": cfg.audio_dir,
                    "image_dir": cfg.image_dir,
                    "quality": cfg.quality,
                },
            )
            return

        if path == "/api/pick-dir":
            body = self._read_json_body()
            if body is None:
                return
            category = str(body.get("category") or "").strip().lower()
            label = {"video": "视频", "audio": "音频", "image": "图片/动图"}.get(category, "")
            initial = self.server.config.resolve_output_dir(category)
            action = body.get("action", "")
            try:
                if action == "start":
                    initial = str(body.get("initial") or initial)
                    picker_id = self.server.picker.start(initial, f"选择{label}保存目录")
                    self._send_json(HTTPStatus.OK, {"ok": True, "id": picker_id, "initial": initial})
                    return
                if action in ("poll", "cancel"):
                    chosen = self.server.picker.poll(str(body.get("id")), cancel=action == "cancel")
                    if chosen is None:
                        self._send_json(HTTPStatus.OK, {"ok": True, "pending": True})
                        return
                elif action == "":
                    chosen = desktop.pick_directory(initial=initial, title=f"选择{label}默认下载目录")
                else:
                    raise ValueError("不支持的目录选择操作")
                self._send_json(HTTPStatus.OK, {"ok": True, "path": chosen, "canceled": not bool(chosen)})
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return

        if path == "/api/open-dir":
            body = self._read_json_body()
            if body is None:
                return
            category = str(body.get("category") or "").strip().lower()
            target_dir = self.server.config.resolve_output_dir(category)
            try:
                desktop.open_directory(target_dir)
                self._send_json(HTTPStatus.OK, {"ok": True, "path": target_dir})
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})
            return

        if path == "/api/reveal-file":
            body = self._read_json_body()
            if body is None:
                return
            self._handle_reveal_file(body)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown endpoint: {path}"})

    def _is_path_allowed(self, target: str) -> bool:
        if not target:
            return False
        try:
            resolved = Path(target).expanduser().resolve()
        except OSError:
            return False
        cfg = self.server.config
        roots = [cfg.download_dir, cfg.video_dir, cfg.audio_dir, cfg.image_dir]
        for r in roots:
            if not r:
                continue
            try:
                resolved.relative_to(Path(r).expanduser().resolve())
                return True
            except ValueError:
                continue
        return False

    def _handle_reveal_file(self, body: dict[str, Any]) -> None:
        task_id = str(body.get("task_id") or "").strip()
        raw_path = str(body.get("path") or "").strip()
        target_file = ""
        fallback_dir = ""

        if task_id:
            rec = self.server.queue_mgr.get(task_id)
            if rec:
                if rec.files:
                    target_file = rec.files[0]
                fallback_dir = rec.output_dir or self.server.config.download_dir

        if not target_file and raw_path:
            if not self._is_path_allowed(raw_path):
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "仅允许打开 uni-dl 下载目录内的文件"})
                return
            target_file = raw_path
            fallback_dir = str(Path(raw_path).parent)

        if not target_file and not fallback_dir:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "未找到对应的下载文件记录"})
            return

        try:
            opened = desktop.reveal_in_file_manager(target_file, fallback_dir)
            self._send_json(HTTPStatus.OK, {"ok": True, "path": opened})
        except FileNotFoundError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": str(exc)})
        except Exception as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(exc)})

    def _handle_save_data(self, body: dict[str, Any]) -> None:
        cfg = self.server.config
        category = str(body.get("category") or "image").strip().lower()
        out_dir = Path(cfg.resolve_output_dir(category, str(body.get("output_dir") or "")))
        out_dir.mkdir(parents=True, exist_ok=True)
        title = str(body.get("filename") or body.get("title") or "capture")
        page = str(body.get("page_url") or "")
        template = prepare_template(body.get("filename_template", ""), body.get("filename_timestamp", ""))
        if template:
            title = re.sub(r"\.(?:jpe?g|png|webp|gif|avif|svg|bmp|ico|heic)$", "", clean_title(title), flags=re.I)
        stem = sanitize_filename(title, max_len=64, fallback="capture")
        meta = library.metadata(body)
        stem = render_stem(bind_template(template, "", page, _selection_index(body), gallery=True), stem, metadata=meta)
        folder = prepare_template(body.get("folder_template", ""), body.get("filename_timestamp", ""))
        if folder:
            subdir = out_dir / render_stem(bind_template(folder, "", page), stem, metadata=meta)
            if not subdir.resolve().is_relative_to(out_dir.resolve()):
                raise ValueError("子目录超出保存范围")
            out_dir = subdir
            out_dir.mkdir(parents=True, exist_ok=True)

        svg_text = body.get("svg_text")
        data_url = body.get("data_url")
        raw_bytes: bytes | None = None
        ext = "png"

        if isinstance(svg_text, str) and svg_text.strip():
            raw_bytes = svg_text.encode("utf-8")
            ext = "svg"
        elif isinstance(data_url, str) and data_url.startswith("data:"):
            m = re.match(r"^data:image/([a-z0-9+.-]+);base64,(.+)$", data_url, re.I | re.S)
            if not m:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Unsupported data URL payload"})
                return
            raw_ext = m.group(1).lower()
            ext = "jpg" if raw_ext == "jpeg" else "svg" if raw_ext == "svg+xml" else raw_ext
            if ext not in {"png", "jpg", "webp", "gif", "avif", "svg", "bmp", "ico", "heic"}:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Unsupported image format"})
                return
            try:
                raw_bytes = base64.b64decode("".join(m.group(2).split()), validate=True)
            except Exception:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid base64 payload"})
                return
        else:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Missing svg_text or data_url"})
            return

        fmt = output_format(str(body.get("output_format") or ""), "image")
        if fmt and fmt != ext:
            with tempfile.TemporaryDirectory(dir=out_dir, prefix=".udl-") as tmp:
                source = write_unique_bytes(Path(tmp) / f"image.{ext}", raw_bytes)
                dest = publish_file(convert_output(source, fmt), out_dir / f"{stem}.{fmt}")
        else:
            dest = write_unique_bytes(out_dir / f"{stem}.{ext}", raw_bytes)
        rec = self.server.queue_mgr.record_instant_file(
            title=dest.name,
            output_dir=str(out_dir),
            file_path=str(dest),
            url=page, request_id=str(body.get("request_id") or ""), media_key=str(body.get("media_key") or ""),
            source_page=library.source_page(page),
            engine="dom-svg" if ext == "svg" else "dom-image",
            message="已保存到图片目录",
        )
        self._send_json(HTTPStatus.OK, {"ok": True, "path": str(dest), "filename": dest.name, "task": rec.to_dict()})

    def _handle_task_control(self, tid: str, action: str, body: dict[str, Any]) -> None:
        qm = self.server.queue_mgr
        rec = qm.get(tid)
        if rec is None:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "找不到下载任务"})
            return
        if action == "refresh":
            ok = qm.refresh(
                tid, str(body.get("url") or "").strip(), referer=str(body.get("referer") or ""),
                user_agent=str(body.get("user_agent") or ""),
                cookies=body.get("cookies") if isinstance(body.get("cookies"), list) else [],
                proxy=self.server.config.effective_proxy(),
            )
        else:
            ok = {"pause": qm.pause, "resume": qm.resume, "retry": qm.retry, "promote": qm.promote}[action](tid)
        if not ok:
            self._send_json(HTTPStatus.CONFLICT, {"ok": False, "error": "当前状态无法执行该操作"})
            return
        self._send_json(HTTPStatus.OK, {"ok": True, "task": rec.to_dict(), "active_count": qm.active_count()})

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

        quality = str(body.get("quality") or cfg.quality).strip()
        audio_only = bool(body.get("audio_only", False))
        as_gif = bool(body.get("as_gif", False))
        referer = str(body.get("referer") or "").strip()
        user_agent = str(body.get("user_agent") or "").strip()
        title_hint = str(body.get("title_hint") or "").strip()
        media_hint = str(body.get("media_hint") or "").strip().lower()
        category = str(body.get("category") or "").strip().lower()
        if media_hint == "file":
            # Browser takeover supplies exactly one file URL, never share text.
            file_url = str(body.get("url") or "").strip()
            parsed = urlparse(file_url)
            if (parsed.scheme not in ("http", "https") or not parsed.hostname or "@" in parsed.netloc
                    or any(ch.isspace() for ch in file_url) or audio_only or as_gif
                    or parsed.params or Path(unquote(parsed.path)).suffix.lower() not in FILE_EXTS):
                raise ValueError("不支持的文件接管链接")
            urls = [file_url]
            engine, category = "direct", "file"
        if not category:
            if audio_only or media_hint == "audio":
                category = "audio"
            elif as_gif or media_hint == "image":
                category = "image"
            else:
                category = "video"
        output_dir = cfg.resolve_output_dir(category, str(body.get("output_dir") or ""))
        cookies = body.get("cookies") if isinstance(body.get("cookies"), list) else []
        proxy = cfg.effective_proxy(str(body.get("proxy") or ""))

        template = ""
        if media_hint != "file":
            template = prepare_template(body.get("filename_template", ""), body.get("filename_timestamp", ""))
            if template:
                title_hint = clean_title(title_hint)
        selection = _selection_index(body) if len(urls) == 1 else 0
        gallery = isinstance(body.get("urls"), list) or bool(selection)
        fmt = output_format(str(body.get("output_format") or ""), "audio" if audio_only else category)
        if fmt and (as_gif or media_hint == "file"):
            raise ValueError("此媒体不支持转换格式")
        folder = prepare_template(body.get("folder_template", ""), body.get("filename_timestamp", ""))
        allow_cookies = body.get("allow_cookies") is not False
        created = []
        for index, u in enumerate(urls, 1):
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
                cookies_file=cfg.cookies_file if allow_cookies and not cookies else "",
                cookies_browser=cfg.cookies_browser if allow_cookies and not cookies else "",
                cookies=cookies if allow_cookies else [],
                referer=referer,
                user_agent=user_agent,
                title_hint=title_hint if len(urls) == 1 else "",
                media_hint=media_hint,
                request_id=str(body.get("request_id") or ""), media_key=str(body.get("media_key") or ""),
                output_format=fmt, metadata=library.metadata(body),
                source_page=library.source_page(str(body.get("source_page") or referer or u)),
                folder_template=bind_template(folder, referer if not body.get("text") else "", u),
                filename_template=bind_template(template, referer if not body.get("text") else "", u,
                                                index if len(urls) > 1 else selection, gallery),
                extra_ytdlp_args=list(cfg.extra_ytdlp_args),
                extra_gallery_args=list(cfg.extra_gallery_args),
            )
            rec = self.server.queue_mgr.submit(req)
            created.append(rec.to_dict())

        self._send_json(HTTPStatus.ACCEPTED, {"ok": True, "count": len(created), "tasks": created})


def create_server(
    config: Config,
    queue_mgr: QueueManager | None = None,
    config_path: Path | None = CONFIG_FILE,
) -> UniDLHTTPServer:
    config.ensure_dirs()
    qm = queue_mgr or QueueManager(max_workers=config.jobs)
    server = UniDLHTTPServer((config.host, config.port), config, qm, config_path=config_path)
    qm.recover(config.effective_proxy())
    return server
