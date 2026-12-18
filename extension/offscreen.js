/* On-demand MV3 offscreen document for Blob URL creation, MP4->AAC audio extraction,
 * and unencrypted HLS (.m3u8) segment merging. Created only when needed and closed
 * automatically after idle timeout so resident memory stays 0 MB.
 */
import { encodeGif } from "./gif_encoder.js";
import { extractAudioFromMp4 } from "./mp4_audio.js";

const MAX_BYTES = 260 * 1024 * 1024; // 260 MiB safety cap in browser RAM
const activeUrls = new Set();

function resolveUrl(ref, base) {
  try {
    return new URL(ref, base).href;
  } catch {
    return ref;
  }
}

function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(str))) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

async function fetchBuffer(url) {
  const resp = await fetch(url, { credentials: "include" });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} while fetching stream`);
  }
  const len = Number(resp.headers.get("content-length") || 0);
  if (len > MAX_BYTES) {
    throw new Error("媒体体积超过浏览器独立模式上限（260MB），建议启动本机 udl 后台加速下载");
  }
  return resp.arrayBuffer();
}

async function handleExtractAudio(msg) {
  const buf = await fetchBuffer(msg.url);
  const extracted = extractAudioFromMp4(buf);
  if (!extracted) {
    throw new Error("未能从该视频流中无损分离 AAC/MP3 音轨（可能为 WebM/Opus 或加密流），启动本机 udl 可自动转码 MP3");
  }
  const mime = extracted.ext === "mp3" ? "audio/mpeg" : "audio/aac";
  const blobUrl = URL.createObjectURL(new Blob([extracted.bytes], { type: mime }));
  activeUrls.add(blobUrl);
  return {
    ok: true,
    blobUrl,
    ext: extracted.ext,
    size: extracted.bytes.byteLength,
    sampleRate: extracted.sampleRate,
    channels: extracted.channels
  };
}

async function handleMergeHls(msg) {
  let playlistUrl = msg.url;
  let resp = await fetch(playlistUrl, { credentials: "include" });
  if (!resp.ok) throw new Error(`拉取 M3U8 失败 (HTTP ${resp.status})`);
  let text = await resp.text();

  // Master playlist -> pick highest bandwidth non-DRM variant
  if (text.includes("#EXT-X-STREAM-INF")) {
    const lines = text.split(/\r?\n/);
    let bestUrl = "";
    let bestBw = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const bw = Number(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || 0);
      let j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
      if (j < lines.length) {
        const cand = resolveUrl(lines[j].trim(), playlistUrl);
        if (bw >= bestBw) {
          bestBw = bw;
          bestUrl = cand;
        }
      }
    }
    if (!bestUrl) throw new Error("未在主 M3U8 中找到可用清晰度分支");
    playlistUrl = bestUrl;
    resp = await fetch(playlistUrl, { credentials: "include" });
    if (!resp.ok) throw new Error(`拉取分片列表失败 (HTTP ${resp.status})`);
    text = await resp.text();
  }

  // Detect encrypted / DRM playlists cleanly without bypassing
  const keyMatch = text.match(/#EXT-X-KEY:([^\r\n]+)/i);
  if (keyMatch) {
    const attrs = parseAttributes(keyMatch[1]);
    const method = (attrs.METHOD || "").toUpperCase();
    if (method && method !== "NONE") {
      if (method.includes("SAMPLE-AES") || /widevine|fairplay|playready|urn:uuid:/i.test(text)) {
        throw new Error("检测到受 DRM 版权保护的视频流，uni-dl 不支持破解加密流");
      }
      throw new Error("该 HLS 流采用加密分片，浏览器独立模式暂不支持合并，请启动本机 udl 后台下载");
    }
  }

  let initMapUrl = "";
  const mapMatch = text.match(/#EXT-X-MAP:([^\r\n]+)/i);
  if (mapMatch) {
    const attrs = parseAttributes(mapMatch[1]);
    if (attrs.URI) initMapUrl = resolveUrl(attrs.URI, playlistUrl);
  }

  const segUrls = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    segUrls.push(resolveUrl(line, playlistUrl));
  }
  if (!segUrls.length) throw new Error("M3U8 列表中未包含媒体分片");
  if (segUrls.length > 600) {
    throw new Error(`分片数过多（${segUrls.length} 片），建议启动本机 udl 后台用 FFmpeg 高速合并`);
  }

  const allUrls = initMapUrl ? [initMapUrl, ...segUrls] : segUrls;
  const chunks = new Array(allUrls.length);
  let totalBytes = 0;
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= allUrls.length) return;
      const r = await fetch(allUrls[idx], { credentials: "include" });
      if (!r.ok) throw new Error(`分片 #${idx + 1} 下载失败 (HTTP ${r.status})`);
      const ab = await r.arrayBuffer();
      totalBytes += ab.byteLength;
      if (totalBytes > MAX_BYTES) {
        throw new Error("合并体积超过浏览器独立模式上限（260MB），建议启动本机 udl 后台下载");
      }
      chunks[idx] = new Uint8Array(ab);
    }
  }

  const concurrency = Math.min(5, allUrls.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const isMp4 = Boolean(initMapUrl) || /\.m4s(?:[?#]|$)/i.test(segUrls[0]);
  const ext = isMp4 ? "mp4" : "ts";
  const mime = isMp4 ? "video/mp4" : "video/mp2t";
  const blobUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
  activeUrls.add(blobUrl);

  return {
    ok: true,
    blobUrl,
    ext,
    size: totalBytes,
    segmentCount: segUrls.length
  };
}

async function handleConvertToGif(msg) {
  const buf = await fetchBuffer(msg.url);
  const srcBlobUrl = URL.createObjectURL(new Blob([buf], { type: "video/mp4" }));
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = srcBlobUrl;

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("加载动图视频超时")), 15000);
      video.onloadeddata = () => {
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("浏览器无法解码该视频流为 GIF"));
      };
    });

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(video.duration, 18) : 3;
    const maxW = Math.min(480, video.videoWidth || 480);
    const scale = video.videoWidth > 0 ? maxW / video.videoWidth : 1;
    const width = Math.max(16, Math.round((video.videoWidth || 320) * scale));
    const height = Math.max(16, Math.round((video.videoHeight || 240) * scale));

    const fps = duration > 8 ? 10 : 12;
    const frameCount = Math.max(2, Math.min(160, Math.round(duration * fps)));
    const delayCs = Math.round(100 / fps);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const frames = [];

    for (let i = 0; i < frameCount; i++) {
      const t = Math.min(Math.max(0, duration - 0.03), (i / frameCount) * duration);
      await new Promise((resolve) => {
        const done = () => {
          video.onseeked = null;
          resolve();
        };
        if (Math.abs(video.currentTime - t) < 0.005) {
          resolve();
          return;
        }
        video.onseeked = done;
        video.currentTime = t;
      });
      ctx.drawImage(video, 0, 0, width, height);
      frames.push(ctx.getImageData(0, 0, width, height).data);
    }

    const gifBytes = encodeGif({ width, height, frames, delayCs });
    const blobUrl = URL.createObjectURL(new Blob([gifBytes], { type: "image/gif" }));
    activeUrls.add(blobUrl);
    return {
      ok: true,
      blobUrl,
      ext: "gif",
      size: gifBytes.byteLength,
      width,
      height,
      frameCount: frames.length
    };
  } finally {
    video.src = "";
    URL.revokeObjectURL(srcBlobUrl);
  }
}

async function handleCreateBlob(msg) {
  if (msg.dataUrl) {
    const r = await fetch(msg.dataUrl);
    const blob = await r.blob();
    const blobUrl = URL.createObjectURL(blob);
    activeUrls.add(blobUrl);
    return { ok: true, blobUrl, size: blob.size };
  }
  if (msg.text !== undefined) {
    const blob = new Blob([msg.text], { type: msg.mime || "application/octet-stream" });
    const blobUrl = URL.createObjectURL(blob);
    activeUrls.add(blobUrl);
    return { ok: true, blobUrl, size: blob.size };
  }
  if (msg.url) {
    const ab = await fetchBuffer(msg.url);
    const blob = new Blob([ab], { type: msg.mime || "application/octet-stream" });
    const blobUrl = URL.createObjectURL(blob);
    activeUrls.add(blobUrl);
    return { ok: true, blobUrl, size: blob.size };
  }
  throw new Error("Invalid blob payload");
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "unidl-offscreen") return false;

  if (msg.action === "revoke" && msg.blobUrl) {
    try {
      URL.revokeObjectURL(msg.blobUrl);
      activeUrls.delete(msg.blobUrl);
    } catch {
      // Ignore
    }
    sendResponse({ ok: true });
    return false;
  }

  const run = async () => {
    if (msg.action === "extractAudio") return handleExtractAudio(msg);
    if (msg.action === "convertToGif") return handleConvertToGif(msg);
    if (msg.action === "mergeHls") return handleMergeHls(msg);
    if (msg.action === "createBlob") return handleCreateBlob(msg);
    throw new Error(`Unknown offscreen action: ${msg.action}`);
  };

  run()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
