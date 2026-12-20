"""Exercise the actual streaming transport against a deterministic local range server."""

import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from media_samples import MP4
from uni_dl.engines import direct_engine, transfer
from uni_dl.engines.base import DownloadRequest


@pytest.fixture()
def site(tmp_path, monkeypatch):
    # Small thresholds let the tests cover all connection counts on a loopback server.
    monkeypatch.setattr(transfer, "_MB", 4096)
    state = SimpleNamespace(
        data=bytes(range(251)) * 4096,
        log=[], code=200, etag='"example"', fault="", interrupt=False,
        date=False, accept=True, barrier=None, early=False,
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            range_header = self.headers.get("Range")
            state.log.append((range_header, self.headers.get("If-Range"), self.headers["Accept-Encoding"]))
            start, end = 0, len(state.data) - 1
            code = state.code
            if range_header and state.fault == "denied":
                code = 403
            elif code == 200 and range_header and state.fault != "ignore":
                start, end = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", range_header).groups())
                if self.headers["If-Range"] == state.etag or state.date or state.fault == "etag":
                    code = 206
                else:
                    start, end = 0, len(state.data) - 1
            self.send_response(code)
            if code == 206:
                self.send_header("Content-Range", f"bytes {start + (state.fault == 'offset')}-{end}/{len(state.data)}")
            if state.etag:
                self.send_header("ETag", '"different"' if code == 206 and state.fault == "etag" else state.etag)
            if state.date:
                self.send_header("Last-Modified", "Mon, 28 Jul 2025 14:27:12 GMT")
            self.send_header("Accept-Ranges", "bytes" if state.accept else "none")
            self.send_header("Content-Disposition", 'attachment; filename="../manual.exe"')
            self.send_header("Content-Length", str(end - start + 1))
            self.end_headers()
            if state.barrier and (not range_header or start == len(state.data) // 8):
                # Some transports only present response headers after the first body bytes.
                self.wfile.write(state.data[start:start + 65536])
                start += 65536
                state.barrier.wait(timeout=4)
            if state.interrupt or state.early:
                state.interrupt = False
                end = start + 163839
            try:
                self.wfile.write(state.data[start:end + 1])
            except OSError:
                pass  # intentionally closed when a ranged request is rejected

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as srv:
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .025}, daemon=True).start()
        try:
            state.req = DownloadRequest(
                f"http://127.0.0.1:{srv.server_port}/demo.pdf?token=private", str(tmp_path),
                transfer_id="123456abcdef", media_hint="file",
            )
            yield state
        finally:
            srv.shutdown()


def complete(site, tmp_path):
    result = direct_engine.run(site.req)
    assert result.ok, result.error
    target = tmp_path / "manual.pdf"
    assert result.files == [str(target)] and target.read_bytes() == site.data
    assert list(tmp_path.iterdir()) == [target]


def test_parallel_ranges_preserve_extension_and_data(site, tmp_path):
    site.barrier = threading.Barrier(2)
    complete(site, tmp_path)
    assert len(site.log) >= 4
    assert all(tag == site.etag and enc == "identity" for _, tag, enc in site.log[1:]), site.log


@pytest.mark.parametrize("fault", ["offset", "ignore", "etag", "denied"])
def test_invalid_ranges_fall_back_to_a_clean_stream(site, tmp_path, fault):
    site.fault = fault
    complete(site, tmp_path)
    assert site.log[1][0] and not site.log[-1][0]


@pytest.mark.parametrize(("etag", "enabled"), [('W/"weak"', True), ("", True), ('"valid"', False)])
def test_unsafe_ranges_use_one_stream(site, tmp_path, etag, enabled):
    site.etag, site.accept = etag, enabled
    complete(site, tmp_path)
    assert len(site.log) == 1


def test_date_validated_ranges(site, tmp_path):
    site.etag, site.date = "", True
    complete(site, tmp_path)
    assert site.log[1][1] == "Mon, 28 Jul 2025 14:27:12 GMT"


def test_interrupted_transfer_retries_from_verified_position(site, tmp_path, monkeypatch):
    monkeypatch.setattr(transfer, "_connections", lambda _: 1)
    site.interrupt = True
    complete(site, tmp_path)
    assert site.log[1][0] and not site.log[1][0].startswith("bytes=0-")


@pytest.mark.parametrize("outcome", ["cancel", "resume", "changed", "discard"])
def test_checkpoint_survives_new_request_only_with_same_validator(site, tmp_path, outcome, monkeypatch):
    event = threading.Event()
    event.paused = outcome != "cancel"
    req = site.req
    monkeypatch.setattr(transfer, "_connections", lambda _: 1)
    # Force progress events even on very fast loopback connections.
    monkeypatch.setattr(transfer, "_REPORT_INTERVAL", 0)

    def interrupt(pct, msg):
        assert "/s" in msg and "剩" in msg
        if pct > 4:
            event.set()

    result = direct_engine.run(req, on_progress=interrupt, cancel=event)
    assert not result.ok and event.is_set()
    if outcome == "cancel":
        assert not list(tmp_path.iterdir())
        return
    done, total = direct_engine.transfer_progress(tmp_path, req.transfer_id)
    assert 0 < done < total == len(site.data)
    assert all("private" not in p.read_text() for p in tmp_path.glob("*.json"))
    if outcome == "discard":
        direct_engine.discard_transfer(tmp_path, req.transfer_id)
        assert not list(tmp_path.iterdir())
        return
    site.code = 403
    assert "HTTP 403" in direct_engine.run(req).error
    assert direct_engine.transfer_progress(tmp_path, req.transfer_id) == (done, total)
    if outcome == "changed":
        site.etag = '"replaced"'
        site.data = site.data[::-1]
    site.code = 200
    req.url = req.url.split("?")[0] + "?token=new"
    site.log.clear()
    complete(site, tmp_path)
    assert site.log[0][:2] == (f"bytes={done}-{total-1}", '"example"')


def test_paused_parallel_stream_reuses_partial_ranges(site, tmp_path, monkeypatch):
    monkeypatch.setattr(transfer, "_REPORT_INTERVAL", 0)
    event = threading.Event()
    event.paused = True
    availability = []

    def pause(pct, msg):
        if pct > 30:
            event.set()

    pause.set_resumable = availability.append
    assert not direct_engine.run(site.req, on_progress=pause, cancel=event).ok
    assert availability == [True]
    done, total = direct_engine.transfer_progress(tmp_path, site.req.transfer_id)
    assert total > done >= total * .30
    site.log.clear()
    complete(site, tmp_path)
    assert all(r and tag == site.etag for r, tag, _ in site.log)
    ranges = [tuple(map(int, re.findall(r"\d+", r))) for r, _, _ in site.log]
    assert sum(end - start + 1 for start, end in ranges) == total - done


def test_truncated_nonresumable_stream_does_not_publish(site, tmp_path, monkeypatch):
    site.early, site.accept = True, False
    monkeypatch.setattr(transfer.time, "sleep", lambda _: None)
    availability = []
    def progress(pct, msg):
        pass

    progress.set_resumable = availability.append
    result = direct_engine.run(site.req, on_progress=progress)
    assert not result.ok and len(site.log) == 4 and availability == [False] * 4
    assert not list(tmp_path.iterdir())


def test_resumable_media_keeps_checkpoints_outside_naming_workspace(site, tmp_path, monkeypatch):
    event = threading.Event()
    event.paused = True
    site.req.media_hint = "video"
    site.req.url = site.req.url.replace(".pdf", ".mp4")
    site.req.filename_template = "{title}_20261220_081212_345"
    site.data = MP4 + (8 + len(site.data)).to_bytes(4, "big") + b"free" + site.data
    monkeypatch.setattr(transfer, "_REPORT_INTERVAL", 0)
    monkeypatch.setattr(transfer, "_connections", lambda _: 1)

    def pause(pct, msg):
        if pct > 5:
            event.set()

    assert not direct_engine.run(site.req, on_progress=pause, cancel=event).ok
    done, total = direct_engine.transfer_progress(tmp_path, site.req.transfer_id)
    assert 0 < done < total
    site.log.clear()
    result = direct_engine.run(site.req)
    assert result.ok, result.error
    assert site.log[0][:2] == (f"bytes={done}-{total-1}", '"example"')
    assert len(list(tmp_path.iterdir())) == 1
    target = next(tmp_path.iterdir())
    assert target.name.endswith("_20261220_081212_345.mp4") and target.read_bytes() == site.data
