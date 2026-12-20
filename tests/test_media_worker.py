"""Offline checks for the media worker used in Chrome and Firefox."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest


EXT_DIR = Path(__file__).resolve().parents[1] / "extension"
pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="Node.js required")


def run_js(script, *args):
    imports = """
        import assert from 'node:assert/strict';
        import { resolveObjectURL } from 'node:buffer';
        import fs from 'node:fs';
        import { runMediaAction as run, revokeBlobUrl as revoke } from './media_worker.js';
        const url = 'https://media.test/start.m3u8';
        const merge = (extra = {}) => run({action: 'mergeHls', url, ...extra});
        const args = process.argv.slice(1);
    """
    subprocess.run(
        ["node", "--input-type=module", "-e", imports + script, *map(str, args)],
        cwd=EXT_DIR, check=True, timeout=20,
    )


def test_hls_byte_ranges_init_segment_and_implicit_offset():
    run_js(r"""
        const data = "ABCDEF";
        const manifest = '#EXTM3U\n#EXT-X-MAP:URI="f.mp4",BYTERANGE="2@0"\n' +
            '#EXT-X-BYTERANGE:2@2\nf.mp4\n#EXT-X-BYTERANGE:2\nf.mp4\n#EXT-X-ENDLIST';
        const seen = [];
        globalThis.fetch = async (u, {headers}) => {
          if (u === url) return new Response(manifest);
          assert.equal(u, "https://media.test/f.mp4");
          const range = new Headers(headers).get('Range');
          seen.push(range);
          const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range);
          return new Response(data.slice(+a, +b + 1), {
            status: 206, headers: {"Content-Range": "bytes " + a + "-" + b + "/6"}
          });
        };
        const res = await merge();
        assert.equal(await resolveObjectURL(res.blobUrl).text(), data);
        assert.deepEqual(seen, ['bytes=0-1', 'bytes=2-3', 'bytes=4-5']);
        assert.equal(res.segmentCount, 2);
        assert.equal(res.ext, "mp4");
        revoke(res.blobUrl);

        // A server which ignores Range must never result in duplicate bytes.
        globalThis.fetch = async u => new Response(u === url ? manifest : data);
        await assert.rejects(merge(), /字节范围/);
        globalThis.fetch = async u => new Response("#EXTM3U\n#EXT-X-BYTERANGE:2\nf.ts");
        await assert.rejects(merge(), /字节范围/);
    """)


def test_hls_rejects_unsupported_audio_and_late_encryption():
    run_js(r"""
        let manifest = "#EXTM3U\none.ts\n#EXT-X-ENDLIST";
        globalThis.fetch = async u => new Response(u === url ? manifest : "not audio");
        await assert.rejects(merge({extractAudio: true}), /udl/);
        manifest = "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\none.ts\n#EXT-X-KEY:METHOD=AES-128\ntwo.ts";
        await assert.rejects(merge(), /加密/);
    """)


def test_hls_master_uses_default_audio_track_and_final_playlist_url():
    run_js(r"""
        const media = "https://cdn.test/path/";
        const master = [
          "#EXTM3U",
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=NO,URI="unused.m3u8"',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="a"',
          "video.m3u8"
        ].join("\n");
        const frame = new Uint8Array([0xff, 0xf1, 0x50, 0x40, 0x01, 0x1f, 0xfc, 0]);
        globalThis.fetch = async u => {
          if (u === url) {
            const response = new Response(master);
            Object.defineProperty(response, "url", {value: media + "final.m3u8"});
            return response;
          }
          if (u === media + "audio.m3u8") return new Response("#EXTM3U\na.aac");
          assert.equal(u, media + "a.aac");
          return new Response(frame);
        };
        const result = await merge({extractAudio: true});
        assert.equal(result.ext, "aac");
        assert.deepEqual(new Uint8Array(await resolveObjectURL(result.blobUrl).arrayBuffer()), frame);
        revoke(result.blobUrl);
    """)


def test_hls_cancel_stops_all_fetches_and_detaches_task():
    run_js(r"""
        let started, aborted = 0;
        const ready = new Promise(done => { started = done; });
        globalThis.fetch = async (u, {signal}) => {
          if (u === url) return new Response("#EXTM3U\none.ts\ntwo.ts");
          started();
          return new Promise((_, reject) => signal.addEventListener("abort", () => {
            aborted++;
            reject(signal.reason);
          }, {once: true}));
        };
        const taskId = "test";
        const pending = merge({taskId});
        await ready;
        assert.ok((await run({action: "cancel", taskId})).canceled);
        await assert.rejects(pending, { name: "AbortError" });
        assert.equal(aborted, 2);
        assert.equal((await run({action: "cancel", taskId})).canceled, false);
    """)


def test_streamed_budget_aborts_siblings_and_recovers():
    run_js(r"""
        // Reuse one buffer to simulate a large, unknown-length response cheaply.
        const block = new Uint8Array(1024 * 1024);
        let siblingStopped = false;
        globalThis.fetch = async (u, {signal}) => {
          if (u === url) return new Response("#EXTM3U\nlarge.ts\nwaiting.ts");
          if (u.endsWith("waiting.ts")) {
            return new Promise((_, reject) => signal.addEventListener("abort", () => {
              siblingStopped = true;
              reject(signal.reason);
            }));
          }
          return new Response(new ReadableStream({ pull(c) { c.enqueue(block); } }));
        };
        await assert.rejects(merge(), /260 MiB/);
        assert.ok(siblingStopped);
        const result = await run({action: "createBlob", text: "ok"});
        assert.equal(await resolveObjectURL(result.blobUrl).text(), "ok");
        revoke(result.blobUrl);
        assert.equal(resolveObjectURL(result.blobUrl), undefined);
    """)


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="FFmpeg required")
@pytest.mark.parametrize("container", ["mpegts", "fmp4"])
def test_hls_audio_output_has_no_video(tmp_path, container):
    audio = tmp_path / "track.aac"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=3",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3",
        "-c:v", "libx264", "-g", "25", "-c:a", "aac", "-f", "hls",
        "-hls_time", "1", "-hls_segment_type", container, "start.m3u8",
    ], cwd=tmp_path, check=True, timeout=20)
    run_js(r"""
        import path from 'node:path';
        globalThis.fetch = async u => {
          const file = path.join(args[0], path.basename(new URL(u).pathname));
          return new Response(fs.readFileSync(file));
        };
        const result = await merge({extractAudio: true});
        assert.equal(result.ext, "aac");
        assert.equal(result.segmentCount, 3);
        fs.writeFileSync(args[1], new Uint8Array(await resolveObjectURL(result.blobUrl).arrayBuffer()));
        revoke(result.blobUrl);
    """, tmp_path, audio)
    probe = subprocess.run([
        "ffprobe", "-v", "error", "-count_frames", "-of", "json",
        "-show_entries", "stream=codec_name,nb_read_frames", str(audio),
    ], check=True, capture_output=True, timeout=10)
    streams = json.loads(probe.stdout)["streams"]
    assert len(streams) == 1 and streams[0]["codec_name"] == "aac"
    assert 129 <= int(streams[0]["nb_read_frames"]) <= 132  # 3 s at 44100 Hz, 1024 samples/frame + padding


def test_gif_cancellation_during_seek_releases_source_and_allows_retry():
    run_js(r"""
        let started;
        const seeking = new Promise(resolve => { started = resolve; });
        class Video extends EventTarget {
          set src(url) { this.source = url; this.dispatchEvent(new Event("loadeddata")); }
          get currentTime() { return 0; }
          set currentTime(t) {
            if (this.retry) this.dispatchEvent(new Event("seeked"));
            else started();
          }
          removeAttribute() {}
          load() {}
        }
        const video = Object.assign(new Video(), { videoWidth: 16, videoHeight: 16, duration: 1 });
        const context = { drawImage() {}, getImageData: () => ({data: new Uint8Array(16 * 16 * 4)}) };
        globalThis.document = { createElement: tag => tag === "video" ? video : {getContext: () => context} };
        globalThis.fetch = async () => new Response("video");
        const pending = run({action: "convertToGif", taskId: "gif", url});
        await seeking;
        await run({action: "cancel", taskId: "gif"});
        await assert.rejects(pending, {name: "AbortError"});
        assert.equal(resolveObjectURL(video.source), undefined);
        video.retry = true;
        const result = await run({action: "convertToGif", taskId: "gif", url});
        assert.equal(result.frameCount, 12);
        assert.equal(await resolveObjectURL(result.blobUrl).slice(0, 6).text(), "GIF89a");
        assert.equal(resolveObjectURL(video.source), undefined);
        revoke(result.blobUrl);
    """)


def test_long_animation_keeps_last_frame_and_full_timing():
    run_js(r"""
        let last = 0;
        class Video extends EventTarget {
          set src(value) { this.dispatchEvent(new Event("loadeddata")); }
          get currentTime() { return last; }
          set currentTime(value) { last = value; this.dispatchEvent(new Event("seeked")); }
          removeAttribute() {}
          load() {}
        }
        const video = Object.assign(new Video(), {videoWidth:16, videoHeight:16, duration:20.53});
        const context = { drawImage() {}, getImageData: () => ({data: new Uint8Array(16*16*4)}) };
        globalThis.document = { createElement: tag => tag === "video" ? video : {getContext: () => context} };
        globalThis.fetch = async () => new Response("video");
        const result = await run({action:"convertToGif", url});
        assert.ok(last > 20.5 && last < 20.53);
        const data = Buffer.from(await resolveObjectURL(result.blobUrl).arrayBuffer());
        const gce = Buffer.from([0x21, 0xf9, 4, 4]);
        let pos = 0, frames = 0, duration = 0;
        while ((pos = data.indexOf(gce, pos)) >= 0) {
          frames++;
          duration += data.readUInt16LE(pos + 4);
          pos += 8;
        }
        assert.equal(frames, 205);
        assert.equal(duration, 2053);
        revoke(result.blobUrl);
        video.duration = Infinity;
        await assert.rejects(run({action:"convertToGif", url}), /时长/);
    """)


def test_extensionless_animation_bytes_are_not_flattened():
    run_js(r"""
        for (const [format, sample] of [["gif","GIF89a"], ["webp","RIFF0000WEBP"]]) {
          const data = Buffer.from(sample + "\x00\xff", "binary");
          globalThis.fetch = async () => new Response(new ReadableStream({ start(c) {
            c.enqueue(data.slice(0, 2)); c.enqueue(data.slice(2)); c.close();
          }}));
          const result = await run({action:"fetchImage", url});
          assert.equal(result.ext, format);
          assert.deepEqual(Buffer.from(await resolveObjectURL(result.blobUrl).arrayBuffer()), data);
          revoke(result.blobUrl);
        }
        globalThis.fetch = async () => new Response("<html>error</html>");
        await assert.rejects(run({action:"fetchImage", url}), /图片格式/);
    """)


def test_still_frame_uses_requested_time_and_only_refetches_failed_direct_sources():
    run_js(r"""
        let fetches = 0, fail = false, drawn;
        class Video extends EventTarget {
          set src(value) {
            this.dispatchEvent(new Event(fail && value === url ? "error" : "loadedmetadata"));
          }
          get currentTime() { return this.time; }
          set currentTime(t) { this.time = t; this.dispatchEvent(new Event("seeked")); }
          removeAttribute() {}
          load() {}
        }
        const canvas = {
          getContext: () => ({drawImage(v, x, y, w, h) {drawn = [v.currentTime, w, h];}}),
          toDataURL: type => "data:" + type + ";base64,iVBORw0KGgo="
        };
        globalThis.document = {createElement: tag => tag === "video" ?
          Object.assign(new Video(), {videoWidth:64, videoHeight:32, readyState:2, duration:40}) : canvas};
        globalThis.fetch = async () => { fetches++; return new Response("video"); };
        for (fail of [false, true]) {
          const frameTime = fail ? 36.7 : 1.25;
          const result = await run({action:"captureFrame", url, frameTime});
          assert.match(result.dataUrl, /^data:image\/png;base64,/);
          assert.deepEqual(drawn, [frameTime, 64, 32]);
          assert.deepEqual([canvas.width, canvas.height], [0, 0]);
          assert.equal(fetches, Number(fail));
        }
        fail = false;
        await assert.rejects(run({action:"captureFrame", url, frameTime:88}), /当前帧/);
        assert.equal(fetches, 1);
    """)
