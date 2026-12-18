"""End-to-end tests against a real local HTTP server (direct media + magic-byte fix + HTML sniffer)."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import threading
from pathlib import Path

from uni_dl import router
from uni_dl.engines.base import DownloadRequest

# Valid 1x1 GIF89a binary
_TINY_GIF = (
    b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!"
    b"\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
)


class _MediaHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        return

    def do_GET(self):  # noqa: N802
        if self.path == "/media/misnamed.jpg":
            # Serves a GIF under a .jpg URL -> direct engine should auto-fix extension to .gif
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(_TINY_GIF)))
            self.end_headers()
            self.wfile.write(_TINY_GIF)
            return

        if self.path == "/protected/anim.gif":
            # Requires Referer from /watch/demo
            if "/watch/demo" not in (self.headers.get("Referer") or ""):
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/gif")
            self.send_header("Content-Length", str(len(_TINY_GIF)))
            self.end_headers()
            self.wfile.write(_TINY_GIF)
            return

        if self.path == "/watch/demo":
            body = (
                b'<html><head><title>Embedded Demo</title></head>'
                b'<body><video src="/protected/anim.gif"></video></body></html>'
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()


def test_direct_and_sniff_e2e_downloads(tmp_path: Path):
    srv = HTTPServer(("127.0.0.1", 0), _MediaHandler)
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        # 1. Direct download with magic-byte extension correction (.jpg -> .gif)
        r1 = router.execute(DownloadRequest(url=f"{base}/media/misnamed.jpg", output_dir=str(tmp_path)))
        assert r1.ok, r1.error
        assert r1.engine == "direct"
        assert len(r1.files) == 1
        saved1 = Path(r1.files[0])
        assert saved1.suffix == ".gif"
        assert saved1.read_bytes() == _TINY_GIF

        # 2. Sniff engine extracts <video src> from HTML and carries Referer so 403 anti-hotlink passes
        out2 = tmp_path / "sniff_out"
        r2 = router.execute(DownloadRequest(url=f"{base}/watch/demo", output_dir=str(out2), engine="sniff"))
        assert r2.ok, r2.error
        assert r2.engine == "sniff->direct"
        assert len(r2.files) == 1
        saved2 = Path(r2.files[0])
        assert saved2.suffix == ".gif"
        assert saved2.read_bytes() == _TINY_GIF
    finally:
        srv.shutdown()
        srv.server_close()
