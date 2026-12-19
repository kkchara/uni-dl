"""Offline Ugoira ZIP-to-GIF checks for the shared browser worker."""

import io
import json
import os
import shutil
import struct
import subprocess
import threading
import zipfile
import zlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pytest

from test_drop_targets import _chromium
from test_media_worker import EXT_DIR, run_js


def _png(rgba, width=2):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    header = struct.pack(">IIBBBBB", width, 1, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(b"\x00" + bytes(rgba))) + chunk(b"IEND", b""))


def _archive(deflate=True, width=2):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.comment = b"Ugoira fixture"
        archive.writestr("000002.png", _png([0, 0, 255, 255] * 2))
        archive.writestr("000001.png", _png([0, 0, 0, 0, 0, 255, 0, 255]),
                         compress_type=zipfile.ZIP_DEFLATED if deflate else zipfile.ZIP_STORED)
        archive.writestr("000000.png", _png([255, 0, 0, 255] * 2, width))
    return buf.getvalue()


@pytest.mark.skipif(not shutil.which("node"), reason="Node.js required")
def test_ugoira_rejects_incomplete_or_corrupt_frames_and_cancels(tmp_path):
    path = tmp_path / "sample.zip"
    path.write_bytes(_archive(deflate=False))
    oversized = tmp_path / "oversized.zip"
    oversized.write_bytes(_archive(width=100_000_000))
    run_js(r"""
        const data = fs.readFileSync(args[0]);
        const frames = [0, 1, 2].map(i => ({ file: "00000" + i + ".png", delay: 100 }));
        const taskId = "ugoira";
        const convert = (bytes, override = frames) => {
          globalThis.fetch = async () => new Response(bytes);
          return run({ action: "convertUgoira", url, frames: override, taskId });
        };
        await assert.rejects(convert(data.subarray(0, -1)), /ZIP/);
        await assert.rejects(convert(data, frames.slice(1)), /ZIP/);
        await assert.rejects(convert(data, [frames[0], frames[0], frames[2]]), /帧列表/);
        await assert.rejects(convert(data, [{...frames[0], delay: 0}, ...frames.slice(1)]), /时长/);
        const corrupt = Buffer.from(data);
        corrupt[corrupt.lastIndexOf("IDAT") + 4] ^= 1;
        await assert.rejects(convert(corrupt), /ZIP/);
        let closed = 0;
        globalThis.createImageBitmap = async () => {
          await run({ action: "cancel", taskId });
          return { close() { closed++; } };
        };
        await assert.rejects(convert(data), { name: "AbortError" });
        assert.equal(closed, 1);
        assert.equal((await run({ action: "cancel", taskId })).canceled, false);
        await assert.rejects(convert(fs.readFileSync(args[1])), /260 MiB/);
        assert.equal(closed, 1); // Reject oversized dimensions before invoking the decoder.
    """, path, oversized)


@pytest.mark.skipif(not (shutil.which("node") and shutil.which("ffmpeg")), reason="Node.js + FFmpeg required")
def test_ugoira_jpeg_scaling_and_long_sequence(tmp_path):
    jpeg = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=red:s=1280x720",
         "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"],
        capture_output=True, check=True, timeout=10,
    ).stdout
    path = tmp_path / "jpeg.zip"
    with zipfile.ZipFile(path, "w") as archive:
        for i in range(161):  # The MP4 sampling limit must not truncate Ugoira.
            archive.writestr(f"{i:06}.jpg", jpeg)
    run_js(r"""
        globalThis.fetch = async () => new Response(fs.readFileSync(args[0]));
        let decoded = 0;
        globalThis.createImageBitmap = async blob => {
          assert.equal(blob.type, "image/jpeg");
          decoded++;
          return {width: 1280, height: 720, close() {}};
        };
        globalThis.OffscreenCanvas = class {
          getContext() {
            const data = new Uint8Array(720 * 405 * 4);
            return {clearRect() {}, drawImage() {}, getImageData: () => ({ data })};
          }
        };
        const frames = Array.from({length: 161}, (_, i) => ({file: String(i).padStart(6, "0") + ".jpg", delay: 120}));
        const result = await run({action: "convertUgoira", url, frames});
        assert.deepEqual([result.width, result.height, result.frameCount, decoded], [720, 405, 161, 161]);
        assert.equal(await resolveObjectURL(result.blobUrl).slice(0, 6).text(), "GIF89a");
        revoke(result.blobUrl);
    """, path)


def test_ugoira_in_chromium_plays_all_frames_with_original_timing_and_transparency(tmp_path):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    page = """
    <img hidden src="/hold">
    <script type="module">
    import { runMediaAction, revokeBlobUrl } from "./media_worker.js";
    const report = data => fetch("/done", {method: "POST", body: JSON.stringify(data)});
    try {
      const frames = [45, 75, 130].map((delay, i) => ({ file: "00000" + i + ".png", delay }));
      const result = await runMediaAction({ action: "convertUgoira", url: "/frames.zip", frames });
      const blob = await (await fetch(result.blobUrl)).blob();
      revokeBlobUrl(result.blobUrl);
      const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type });
      await decoder.tracks.ready;
      const track = decoder.tracks.selectedTrack;
      const canvas = new OffscreenCanvas(result.width, result.height);
      const ctx = canvas.getContext("2d", {willReadFrequently: true});
      const decoded = [];
      for (let i = 0; i < track.frameCount; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        ctx.clearRect(0, 0, 2, 1);
        ctx.drawImage(image, 0, 0);
        decoded.push([image.duration / 1000, ...ctx.getImageData(0, 0, 2, 1).data]);
        image.close();
      }
      await report({type: blob.type, ext: result.ext, count: result.frameCount, decoded});
    } catch (e) { await report({error: e.stack}); }
    </script>
    """
    done = threading.Event()
    result = {}

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=EXT_DIR, **kwargs)

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/hold":
                done.wait(timeout=8)
                self.send_response(204)
                self.end_headers()
            elif self.path in {"/", "/frames.zip"}:
                self.send_response(200)
                self.send_header("Content-Type", "text/html" if self.path == "/" else "application/zip")
                self.end_headers()
                self.wfile.write(page.encode() if self.path == "/" else _archive())
            else:
                super().do_GET()

        def do_POST(self):
            result.update(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(204)
            self.end_headers()
            done.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        try:
            subprocess.run(
                [chrome, "--headless", "--dump-dom", f"--user-data-dir={tmp_path / 'profile'}",
                 "--no-first-run", "--disable-extensions", "--disable-background-networking",
                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", f"http://127.0.0.1:{server.server_port}/"],
                capture_output=True, check=True, timeout=20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        finally:
            done.set()
            server.shutdown()

    assert result and "error" not in result, result
    assert (result["type"], result["ext"], result["count"]) == ("image/gif", "gif", 3)
    assert result["decoded"] == [
        [50, 255, 0, 0, 255, 255, 0, 0, 255],
        [70, 0, 0, 0, 0, 0, 255, 0, 255],
        [130, 0, 0, 255, 255, 0, 0, 255, 255],
    ]
