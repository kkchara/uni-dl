"""Verification tests for the Chrome/Edge extension manifest and pure-JS standalone modules."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from dock_scripts import DOCK_FILES, dock_source
from uni_dl import __version__

EXT_DIR = Path(__file__).resolve().parent.parent / "extension"


def test_extension_manifest_and_files():
    manifest_path = EXT_DIR / "manifest.json"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert data["manifest_version"] == 3
    assert data["version"] == __version__
    groups = data["content_scripts"]
    assert all(group["all_frames"] is False for group in groups)
    dock = next(group["js"] for group in groups if "dock.js" in group["js"])
    assert dock[-1] == "dock.js" and "file_links.js" not in dock
    assert any("file_links.js" in group["js"] for group in groups)
    assert all((EXT_DIR / path).is_file() for group in groups for path in group["js"])
    assert "contextMenus" not in data.get("permissions", [])
    assert "downloads" in data["permissions"]
    assert "webRequest" in data["permissions"]
    assert "alarms" in data["permissions"]
    assert "offscreen" in data["permissions"]
    assert "alarms" in data["permissions"]
    assert "default_popup" not in data.get("action", {})
    for rel in (
        "background.js",
        "dock.js",
        "file_links.js",
        "filename.js",
        "standalone.js",
        "mp4_audio.js",
        "gif_encoder.js",
        "ugoira.js",
        "media_worker.js",
        "offscreen.html",
        "offscreen.js",
        "background_firefox.html",
        "panel.html",
        "panel.css",
        "panel.js",
    ):
        assert (EXT_DIR / rel).is_file(), f"Missing extension file: {rel}"


@pytest.mark.skipif(not shutil.which("node"), reason="Node.js not installed")
def test_standalone_js_parsers_and_upgraders():
    standalone_url = (EXT_DIR / "standalone.js").resolve().as_uri()
    script = f"""
import assert from 'node:assert/strict';
import {{
  upgradeImageUrl,
  extractJsonAssignment,
  parseDouyinRouterData,
  parseXhsNoteFromState,
  pickSniffedStream
}} from {json.dumps(standalone_url)};

// Image URL upgrades
assert.equal(
  upgradeImageUrl('https://pbs.twimg.com/media/ABC123?format=jpg&name=small'),
  'https://pbs.twimg.com/media/ABC123?format=jpg&name=orig'
);
assert.equal(
  upgradeImageUrl('https://wx1.sinaimg.cn/orj360/006demo.jpg'),
  'https://wx1.sinaimg.cn/large/006demo.jpg'
);
assert.equal(
  upgradeImageUrl('https://i0.hdslb.com/bfs/archive/demo.jpg@672w_378h_1c.webp'),
  'https://i0.hdslb.com/bfs/archive/demo.jpg'
);
assert.equal(
  upgradeImageUrl('https://sns-webpic-qc.xhscdn.com/20250101/abc/1040g00831234567890!nd_dft_wlteh_webp_3'),
  'https://sns-img-bd.xhscdn.com/1040g00831234567890?imageView2/format/jpg'
);

// Balanced JSON assignment with nested strings and undefined values
const html = '<script>window.__INITIAL_STATE__={{"note":{{"noteDetailMap":{{"abc123":{{"note":{{"title":"a }} b","type":"normal","extra":undefined}}}}}}}}}};</script>';
const st = extractJsonAssignment(html, /window\\.__INITIAL_STATE__\\s*=/, true);
assert.equal(parseXhsNoteFromState(st, 'abc123').title, 'a }} b');
assert.equal(parseXhsNoteFromState(st, 'other'), null);

// Douyin router data
const dyHtml = '<script>window._ROUTER_DATA={{"loaderData":{{"video_(id)/page":{{"videoInfoRes":{{"item_list":[{{"aweme_id":"73001","desc":"hello"}}]}}}}}}}};</script>';
assert.equal(parseDouyinRouterData(dyHtml, '73001').desc, 'hello');
assert.equal(parseDouyinRouterData(dyHtml, '73002'), null);

// Sniffed stream picker
const streams = [
  {{ url: 'https://cdn.test/a.m3u8', kind: 'hls', size: 0, ts: 2 }},
  {{ url: 'https://cdn.test/small.mp4', kind: 'video', size: 100000, ts: 3 }},
  {{ url: 'https://cdn.test/hd.mp4', kind: 'video', size: 5000000, ts: 1 }}
];
assert.throws(() => pickSniffedStream(streams, 'video'), /手动选择/);
assert.throws(() => pickSniffedStream(streams, 'audio'), /手动选择/);
const context = {{ player: 'video', otherPlayers: true, sourceHint: streams[1].url }};
assert.equal(pickSniffedStream(streams, 'video', context).url, streams[1].url);
const audPick = pickSniffedStream(streams, 'audio', context);
assert.equal(audPick.url, 'https://cdn.test/small.mp4');
assert.equal(audPick.extractAudio, true);
assert.throws(() => pickSniffedStream([streams[0]], 'video', {{ otherPlayers: true }}), /手动选择/);
assert.equal(pickSniffedStream(streams, 'video', {{ started: 3 }}).url, streams[1].url);
assert.equal(pickSniffedStream(streams, 'video', {{ started: 4 }}), null);
const frame = {{ ...streams[0], frameId: 3, documentUrl: 'https://frame.test/player' }};
assert.equal(pickSniffedStream([frame], 'video'), null);
assert.equal(pickSniffedStream([frame, ...streams], 'video',
  {{ frame: true, documentUrl: frame.documentUrl }}).url, frame.url);
assert.equal(pickSniffedStream([frame], 'video', {{ frame: true, documentUrl: 'https://frame.test/other' }}), null);
console.log('STANDALONE_JS_TESTS_OK');
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"Node test failed:\n{proc.stderr}\n{proc.stdout}"
    assert "STANDALONE_JS_TESTS_OK" in proc.stdout


@pytest.mark.skipif(
    not (shutil.which("node") and shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="Node.js + FFmpeg/FFprobe required",
)
def test_pure_js_mp4_to_aac_extraction_classic_and_fragmented(tmp_path: Path):
    classic_mp4 = tmp_path / "classic.mp4"
    frag_mp4 = tmp_path / "frag.mp4"
    classic_aac = tmp_path / "classic.aac"
    frag_aac = tmp_path / "frag.aac"

    # Generate real 1s video + 44.1kHz stereo AAC audio in both classic MP4 and fragmented fMP4
    base_cmd = [
        "ffmpeg",
        "-y",
        "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ac", "2", "-ar", "44100", "-b:a", "128k",
        "-shortest",
    ]
    subprocess.run([*base_cmd, str(classic_mp4)], check=True, capture_output=True)
    subprocess.run(
        [*base_cmd, "-movflags", "frag_keyframe+empty_moov", str(frag_mp4)],
        check=True,
        capture_output=True,
    )

    mp4_audio_url = (EXT_DIR / "mp4_audio.js").resolve().as_uri()
    script = f"""
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {{ extractAudioFromMp4 }} from {json.dumps(mp4_audio_url)};

for (const [inp, outp] of [
  [{json.dumps(str(classic_mp4))}, {json.dumps(str(classic_aac))}],
  [{json.dumps(str(frag_mp4))}, {json.dumps(str(frag_aac))}]
]) {{
  const buf = fs.readFileSync(inp);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const res = extractAudioFromMp4(ab);
  assert.ok(res && res.bytes && res.bytes.byteLength > 1000, 'Extraction returned empty for ' + inp);
  assert.equal(res.ext, 'aac');
  assert.equal(res.sampleRate, 44100);
  assert.equal(res.channels, 2);
  fs.writeFileSync(outp, res.bytes);
}}
console.log('MP4_AUDIO_EXTRACT_OK');
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"MP4->AAC JS test failed:\n{proc.stderr}\n{proc.stdout}"
    assert "MP4_AUDIO_EXTRACT_OK" in proc.stdout

    # Verify both extracted .aac files are genuinely valid, decodable AAC streams via ffprobe
    for aac_file in (classic_aac, frag_aac):
        probe = subprocess.run(
            [
                "ffprobe",
                "-v", "error",
                "-show_entries", "stream=codec_name,sample_rate,channels",
                "-of", "json",
                str(aac_file),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        info = json.loads(probe.stdout)
        streams = info.get("streams") or []
        assert len(streams) == 1
        assert streams[0]["codec_name"] == "aac"
        assert str(streams[0]["sample_rate"]) == "44100"
        assert int(streams[0]["channels"]) == 2


@pytest.mark.skipif(
    not (shutil.which("node") and shutil.which("ffprobe")),
    reason="Node.js + FFprobe required",
)
def test_pure_js_gif89a_encoder_produces_valid_animated_gif(tmp_path: Path):
    out_gif = tmp_path / "anim.gif"
    gif_enc_url = (EXT_DIR / "gif_encoder.js").resolve().as_uri()
    script = f"""
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {{ encodeGif }} from {json.dumps(gif_enc_url)};

const w = 48, h = 32;
const frames = [];
for (let f = 0; f < 4; f++) {{
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {{
    for (let x = 0; x < w; x++) {{
      const i = (y * w + x) * 4;
      rgba[i] = (x * 5 + f * 40) & 255;
      rgba[i + 1] = (y * 7 + f * 20) & 255;
      rgba[i + 2] = 180;
      rgba[i + 3] = 255;
    }}
  }}
  frames.push(rgba);
}}
const bytes = encodeGif({{ width: w, height: h, frames, delayCs: 10 }});
assert.equal(Buffer.from(bytes.subarray(0, 6)).toString('ascii'), 'GIF89a');
assert.equal(bytes[bytes.length - 1], 0x3b);
fs.writeFileSync({json.dumps(str(out_gif))}, bytes);
console.log('GIF89A_OK', bytes.length);
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"GIF encoder test failed:\n{proc.stderr}\n{proc.stdout}"
    assert "GIF89A_OK" in proc.stdout

    probe = subprocess.run(
        [
            "ffprobe",
            "-v", "error",
            "-count_frames",
            "-show_entries", "stream=codec_name,width,height,nb_read_frames",
            "-of", "json",
            str(out_gif),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    info = json.loads(probe.stdout)
    streams = info.get("streams") or []
    assert len(streams) == 1
    assert streams[0]["codec_name"] == "gif"
    assert int(streams[0]["width"]) == 48
    assert int(streams[0]["height"]) == 32
    assert int(streams[0]["nb_read_frames"]) == 4


def test_dark_mode_and_reveal_fallback_contracts():
    dock_src = dock_source()
    panel_css = (EXT_DIR / "panel.css").read_text(encoding="utf-8")
    panel_html = (EXT_DIR / "panel.html").read_text(encoding="utf-8")
    panel_js = (EXT_DIR / "panel.js").read_text(encoding="utf-8")
    bg_src = (EXT_DIR / "background.js").read_text(encoding="utf-8")

    # Zero innerHTML assignments/reads in dock.js for Trusted Types CSP safety
    code_lines = [ln for ln in dock_src.splitlines() if not ln.lstrip().startswith("//")]
    assert not any(".innerHTML" in ln for ln in code_lines)
    assert 'id: "btn-theme"' in dock_src
    assert "chrome.storage?.onChanged" in dock_src
    assert "color-scheme: dark" in dock_src
    assert "syncDrawerWidth" in dock_src
    assert "ResizeObserver" in dock_src

    # Panel dark mode parity & zero FOUC system preference fallback
    assert "@media (prefers-color-scheme: dark)" in panel_css
    assert "color-scheme: dark" in panel_css
    assert 'id="theme-group"' in panel_html
    assert "renderThemeIcon" in panel_js
    assert "chrome.storage?.onChanged" in panel_js

    # Reveal-file gracefully falls back for older daemons (< v0.4.3) and verifies standalone downloads exist
    assert "Unknown endpoint" in bg_src
    assert "chrome.downloads.search({ id: downloadId })" in bg_src
    assert "UNIDL_DOWNLOAD_SNIFFED" in bg_src
    assert "UNIDL_CLEAR_SNIFFED" in bg_src
    assert "buildVersionMismatch" in bg_src
    assert "HAS_OFFSCREEN_API" in bg_src
    assert "setUiOptions" in bg_src
    assert "UNIDL_TASK_FINISHED" in bg_src
    assert "UNIDL_TASK_FINISHED" in dock_src
    assert "dockPos" in dock_src
    assert 'id: "sniff-section"' in dock_src
    assert 'id: "ver-alert"' in dock_src
    assert 'id="version-banner"' in panel_html
    assert 'id="sniff-card"' in panel_html
    assert 'id="input-silent-dl"' in panel_html


def test_build_extensions_creates_valid_chrome_and_firefox_packages(tmp_path: Path):
    import importlib.util
    import zipfile

    script_path = Path(__file__).resolve().parent.parent / "scripts" / "build_extensions.py"
    spec = importlib.util.spec_from_file_location("build_extensions", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    built = mod.build_packages(tmp_path)
    chrome_zip = built["chrome"]
    firefox_zip = built["firefox"]
    assert chrome_zip.is_file()
    assert firefox_zip.is_file()

    shared = set(DOCK_FILES) | {"toolbar.js", "header_rules.js", "standalone.js"}
    shared.update(path.relative_to(EXT_DIR).as_posix() for path in (EXT_DIR / "sites").glob("*.js"))
    for package in (chrome_zip, firefox_zip):
        with zipfile.ZipFile(package) as archive:
            assert shared <= set(archive.namelist())
            manifest = json.loads(archive.read("manifest.json"))
            group = next(g for g in manifest["content_scripts"] if "dock.js" in g["js"])
            assert group["js"] == DOCK_FILES and group["all_frames"] is False

    with zipfile.ZipFile(chrome_zip, "r") as cz:
        cnames = set(cz.namelist())
        assert "offscreen.html" in cnames
        assert "media_worker.js" in cnames
        assert "file_links.js" in cnames
        assert "filename.js" in cnames
        assert "ugoira.js" in cnames
        assert "background_firefox.html" not in cnames
        c_manifest = json.loads(cz.read("manifest.json").decode("utf-8"))
        assert c_manifest["version"] == __version__
        assert "offscreen" in c_manifest["permissions"]
        assert "alarms" in c_manifest["permissions"]
        assert "downloads.ui" in c_manifest["permissions"]
        assert "alarms" in c_manifest["permissions"]
        assert c_manifest["background"]["service_worker"] == "background.js"

    with zipfile.ZipFile(firefox_zip, "r") as fz:
        fnames = set(fz.namelist())
        assert "background_firefox.html" in fnames
        assert "media_worker.js" in fnames
        assert "file_links.js" in fnames
        assert "filename.js" in fnames
        assert "ugoira.js" in fnames
        assert "offscreen.html" not in fnames
        assert "offscreen.js" not in fnames
        f_manifest = json.loads(fz.read("manifest.json").decode("utf-8"))
        assert f_manifest["version"] == __version__
        assert "offscreen" not in f_manifest["permissions"]
        assert "alarms" in f_manifest["permissions"]
        assert "downloads.ui" not in f_manifest["permissions"]
        assert "alarms" in f_manifest["permissions"]
        assert f_manifest["background"] == {"page": "background_firefox.html"}
        gecko = f_manifest["browser_specific_settings"]["gecko"]
        assert gecko["id"] == "uni-dl@kkchara.github.io"
        assert gecko["strict_min_version"] == "140.0"
        assert gecko["data_collection_permissions"] == {"required": ["none"]}
