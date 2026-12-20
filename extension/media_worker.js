/* Media actions shared by the Chrome offscreen document and Firefox background page. */
import { createGifEncoder } from "./gif_encoder.js";
import { extractAudioFromMp4 } from "./mp4_audio.js";
import { encodeUgoira } from "./ugoira.js";

const MAX_BYTES = 260 * 1024 * 1024;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const jobs = new Map(); // taskId -> AbortController
const activeUrls = new Map(); // blob URL -> bytes retained until the browser download ends
let bufferedBytes = 0;

function checkBudget(bytes) {
  if (bufferedBytes + bytes > MAX_BYTES) {
    throw new Error("浏览器媒体处理缓冲区已达到 260 MiB 上限，请稍后重试或启动本机 udl 后台");
  }
}

function reserve(job, bytes) {
  checkBudget(bytes);
  bufferedBytes += bytes;
  job.bytes += bytes;
}

// A CDN login page can arrive as video/mp4, even split across many chunks.
// Inspect just the prefix. XML declarations and comments are valid in SVG.
function checkMediaResponse(mime, chunks, size) {
  const prefix = new Uint8Array(Math.min(size, 4096));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, prefix.length - offset);
    prefix.set(slice, offset);
    offset += slice.length;
    if (offset === prefix.length) break;
  }
  let text = new TextDecoder().decode(prefix).trimStart();
  while (text.startsWith("<!--") || text.startsWith("<?xml")) {
    const end = text.startsWith("<!--") ? "-->" : "?>";
    const i = text.indexOf(end);
    if (i < 0) break;
    text = text.slice(i + end.length).trimStart();
  }
  if (/^(?:text\/html|application\/xhtml\+xml|(?:text|application)\/(?:[\w.-]+\+)?json)\s*(?:;|$)/i.test(mime) ||
      /^<(?:!doctype\s+html|html|head|body|script|meta|title|form|error)\b/i.test(text) ||
      /^(?:\{\s*["}]|\[\s*[\[{"\]])/.test(text)) {
    throw new Error("服务器返回了网页或 JSON 错误信息，请检查登录状态或刷新链接");
  }
}

// Charge bytes as the network delivers them. Concurrent HLS readers and media
// jobs share this budget, including when the server omits Content-Length.
async function readMedia(url, job, range = null, limit = Infinity) {
  const signal = job.controller.signal;
  signal.throwIfAborted();
  const headers = range ? { Range: "bytes=" + range.start + "-" + range.end } : {};
  const resp = await fetch(url, { credentials: "include", signal, headers });
  signal.throwIfAborted();
  if (!resp.ok || !resp.body) throw new Error("拉取媒体失败 (HTTP " + resp.status + ")");
  const mime = resp.headers.get("content-type") || "";
  const cr = (resp.headers.get("content-range") || "").match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
  let expected = range ? range.end - range.start + 1 : 0;
  if (range) {
    if (resp.status !== 206 || !cr || Number(cr[1]) !== range.start || Number(cr[2]) !== range.end ||
        (cr[3] !== "*" && Number(cr[3]) <= range.end)) {
      throw new Error("服务器未返回指定的 HLS 字节范围，请启动本机 udl 后台下载");
    }
  } else if (resp.status === 206) {
    if (!cr || Number(cr[1]) !== 0 || Number(cr[2]) + 1 !== Number(cr[3])) {
      throw new Error("服务器只返回了部分媒体数据，请刷新链接后重试");
    }
    expected = Number(cr[3]);
  }

  // Fetch expands gzip/br, whereas Content-Length describes the encoded body.
  const rawLength = resp.headers.get("content-length");
  const encoded = !/^(?:identity)?$/i.test(resp.headers.get("content-encoding") || "");
  const length = !encoded && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
  checkBudget(Math.max(length ?? 0, expected));
  if (Math.max(length ?? 0, expected) > limit) throw new Error("媒体播放列表过大");
  const chunks = [];
  const reader = resp.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("媒体播放列表过大");
      if (range && size > expected) throw new Error("HLS 分片超出指定字节范围");
      reserve(job, value.byteLength);
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  if (!size || (expected && size !== expected) || (length !== null && size !== length)) {
    throw new Error("媒体数据为空或下载不完整，请刷新链接后重试");
  }
  checkMediaResponse(mime, chunks, size);
  return { chunks, url: resp.url || url, mime };
}

function joinChunks(chunks) {
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(str))) attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  return attrs;
}

async function loadPlaylist(url, job) {
  const data = await readMedia(url, job, null, MAX_PLAYLIST_BYTES);
  const text = new TextDecoder().decode(joinChunks(data.chunks)).trim();
  if (!/^#EXTM3U\b/.test(text)) throw new Error("未找到有效的 M3U8 播放列表");
  for (const match of text.matchAll(/#EXT-X-(?:SESSION-)?KEY:([^\r\n]+)/gi)) {
    const method = (parseAttributes(match[1]).METHOD || "").toUpperCase();
    if (method === "NONE") continue;
    if (method.includes("SAMPLE-AES") || /widevine|fairplay|playready|urn:uuid:/i.test(text)) {
      throw new Error("检测到受 DRM 版权保护的视频流，uni-dl 不支持破解加密流");
    }
    throw new Error("该 HLS 流采用加密分片，浏览器独立模式暂不支持合并，请启动本机 udl 后台下载");
  }
  return { lines: text.split(/\r?\n/).map(s => s.trim()).filter(Boolean), url: data.url };
}

function selectVariant({ lines, url }, audioOnly) {
  let best = null;
  const tracks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const track = parseAttributes(line);
      if (track.TYPE === "AUDIO") tracks.push(track);
    }
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseAttributes(line);
    const bw = Number(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || 0);
    let j = i + 1;
    while (lines[j]?.startsWith("#") && !lines[j].startsWith("#EXT")) j++;
    if (!best || bw > best.bw) best = { bw, group: attrs.AUDIO, uri: lines[j] };
  }
  if (!best) return null;
  if (!best.uri || best.uri.startsWith("#")) throw new Error("未在主 M3U8 中找到可用清晰度分支");
  if (best.group) {
    const group = tracks.filter(t => t["GROUP-ID"] === best.group);
    if (audioOnly) {
      const track = group.find(t => t.URI && t.DEFAULT === "YES") || group.find(t => t.URI);
      if (track) return track.URI;
    } else {
      // A rendition with no URI is carried within the variant. Only refuse
      // when all declared audio is external: byte concatenation cannot mux it.
      const video = new URL(best.uri, url).href;
      if (group.length && group.every(t => t.URI && new URL(t.URI, url).href !== video)) {
        throw new Error("该 HLS 视频使用独立音轨，浏览器无法合并音视频，请启动本机 udl 后台下载");
      }
    }
  }
  return best.uri;
}

function parseRange(raw, url, previous) {
  if (raw == null) return null;
  const match = /^(\d+)(?:@(\d+))?$/.exec(raw);
  const length = Number(match?.[1]);
  const start = match?.[2] !== undefined ? Number(match[2])
    : previous?.url === url ? previous.range?.end + 1 : NaN;
  const end = start + length - 1;
  if (!(length > 0) || !Number.isSafeInteger(length) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new Error("无法确定 HLS 分片字节范围，请启动本机 udl 后台下载");
  }
  return { start, end };
}

function parseSegments(playlist) {
  let init = null;
  const segments = [];
  let pendingRange = null;
  for (const line of playlist.lines) {
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line);
      if (!attrs.URI) throw new Error("M3U8 初始化段缺少地址");
      const url = new URL(attrs.URI, playlist.url).href;
      const range = parseRange(attrs.BYTERANGE, url);
      if (init?.url === url && init.range?.start === range?.start && init.range?.end === range?.end) continue;
      if (init || segments.length) throw new Error("无法合并含多个初始化段的 HLS 流，请启动本机 udl 后台下载");
      init = { url, range };
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length).trim();
    } else if (!line.startsWith("#")) {
      const url = new URL(line, playlist.url).href;
      const range = parseRange(pendingRange, url, segments.at(-1));
      segments.push({ url, range });
      pendingRange = null;
      if (segments.length > 600) throw new Error("分片数超过 600，建议启动本机 udl 后台用 FFmpeg 高速合并");
    }
  }
  if (!segments.length || pendingRange != null) throw new Error("M3U8 列表为空或不完整");
  return { init, segments };
}

// Only accept a complete sequence of ADTS frames. Unsupported audio must never
// silently yield a transport stream with video in the user's audio folder.
function isAdts(bytes) {
  if (!bytes.length) return false;
  for (let i = 0; i < bytes.length;) {
    if (i + 7 > bytes.length || bytes[i] !== 0xff || (bytes[i + 1] & 0xf6) !== 0xf0) return false;
    if (((bytes[i + 2] >> 2) & 15) > 12) return false;
    const size = ((bytes[i + 3] & 3) << 11) | (bytes[i + 4] << 3) | (bytes[i + 5] >> 5);
    if (size <= 7 || i + size > bytes.length) return false;
    i += size;
  }
  return true;
}

// Demux the first standard AAC audio PES stream in-place. Reject unsupported
// framing, incomplete packets or discontinuities instead of returning partial audio.
function extractTsAac(bytes) {
  if (bytes.length % 188 !== 0) return null;
  let pid = -1, remaining = 0, count = 0, lastCounter = -1;
  for (let p = 0; p < bytes.length; p += 188) {
    const end = p + 188;
    if (bytes[p] !== 0x47) return null;
    const packetId = ((bytes[p + 1] & 31) << 8) | bytes[p + 2];
    if (pid !== -1 && packetId !== pid) continue;
    const flags = bytes[p + 3];
    if (!(flags & 0x10)) continue;
    let pos = p + 4;
    if (flags & 0x20) pos += 1 + bytes[pos];
    if (pos >= end) return null;
    if (bytes[p + 1] & 0x40) {
      const audioStart = pos + 9 <= end && bytes[pos] === 0 && bytes[pos + 1] === 0 &&
        bytes[pos + 2] === 1 && (bytes[pos + 3] & 0xe0) === 0xc0;
      if (!audioStart && pid === -1) continue;
      if (!audioStart || remaining !== 0) return null;
      pid = packetId;
      const headerSize = 3 + bytes[pos + 8];
      remaining = (bytes[pos + 4] << 8 | bytes[pos + 5]) - headerSize;
      pos += 6 + headerSize;
      if (remaining <= 0 || pos > end) return null;
    }
    if (pid === -1) continue;
    if ((bytes[p + 1] & 0x80) || (flags & 0xc0)) return null;
    const counter = flags & 15;
    if (lastCounter !== -1 && counter !== (lastCounter + 1) % 16) return null;
    lastCounter = counter;
    const length = Math.min(remaining, end - pos);
    bytes.copyWithin(count, pos, pos + length);
    count += length;
    remaining -= length;
  }
  const audio = bytes.subarray(0, count);
  return remaining === 0 && isAdts(audio) ? audio : null;
}

function audioFromChunks(chunks, hls = false) {
  const bytes = joinChunks(chunks);
  if (hls && (isAdts(bytes) || bytes[0] === 0x47)) {
    const audio = bytes[0] === 0x47 ? extractTsAac(bytes) : bytes;
    if (audio) return { blob: new Blob([audio], { type: "audio/aac" }), ext: "aac" };
  } else {
    const buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer : bytes.slice().buffer;
    const track = extractAudioFromMp4(buf);
    if (track) {
      const { ext, sampleRate, channels } = track;
      const blob = new Blob([track.bytes], { type: ext === "mp3" ? "audio/mpeg" : "audio/aac" });
      return { blob, ext, sampleRate, channels };
    }
  }
  throw new Error("未能从该视频流中无损分离 AAC/MP3 音轨，启动本机 udl 可自动转码 MP3");
}

async function handleMergeHls(msg, job) {
  let playlist = await loadPlaylist(msg.url, job);
  const variant = selectVariant(playlist, msg.extractAudio);
  if (variant) playlist = await loadPlaylist(new URL(variant, playlist.url).href, job);
  const { init, segments } = parseSegments(playlist);
  const parts = init ? [init, ...segments] : segments;
  const chunks = new Array(parts.length);
  let next = 0;
  async function worker() {
    while (next < parts.length) {
      const index = next++;
      const { url, range } = parts[index];
      chunks[index] = (await readMedia(url, job, range)).chunks;
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, parts.length) }, worker));
  job.controller.signal.throwIfAborted();

  const segmentCount = segments.length;
  if (msg.extractAudio) return { ...audioFromChunks(chunks.flat(), true), segmentCount };
  const isMp4 = Boolean(init) || /\.m4s(?:[?#]|$)/i.test(segments[0].url);
  const blob = new Blob(chunks.flat(), { type: isMp4 ? "video/mp4" : "video/mp2t" });
  return { blob, ext: isMp4 ? "mp4" : "ts", segmentCount };
}

function waitForVideo(video, event, signal, start) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("加载视频或定位帧超时")), 15000);
    const onReady = () => finish();
    const onError = () => finish(new Error("浏览器无法解码该视频源"));
    const onEncrypted = () => finish(new DOMException("不支持受保护的视频", "NotSupportedError"));
    const onAbort = () => finish(signal.reason);
    function finish(error) {
      clearTimeout(timer);
      video.removeEventListener(event, onReady);
      video.removeEventListener("error", onError);
      video.removeEventListener("encrypted", onEncrypted);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener(event, onReady);
    video.addEventListener("error", onError);
    video.addEventListener("encrypted", onEncrypted);
    signal.addEventListener("abort", onAbort);
    try {
      start();
    } catch (err) {
      finish(err);
    }
  });
}

// URL suffixes are optional. Keep original GIF/WebP/APNG bytes and animation
// timing instead of exporting a single composited frame or assuming JPEG.
function originalImage(source) {
  let head = "";
  for (const chunk of source.chunks) {
    head += String.fromCharCode(...chunk.subarray(0, 16 - head.length));
    if (head.length === 16) break;
  }
  let ext;
  if (/^GIF8[79]a/.test(head)) ext = "gif";
  else if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ext = "webp";
  else if (head.startsWith("\x89PNG\r\n\x1a\n")) ext = "png";
  else if (head.startsWith("\xff\xd8\xff")) ext = "jpg";
  else if (/^ftyp(?:avif|avis)/.test(head.slice(4))) ext = "avif";
  else if (head.startsWith("BM")) ext = "bmp";
  else if (/^image\/svg\+xml\b/i.test(source.mime)) ext = "svg";
  if (!ext) return null;
  const subtype = { jpg: "jpeg", svg: "svg+xml" }[ext] || ext;
  return { blob: new Blob(source.chunks, { type: "image/" + subtype }), ext };
}

async function captureFrame(msg, job) {
  const { signal } = job.controller;
  const at = msg.frameTime;
  if (!Number.isFinite(at) || at < 0 || !/^https?:\/\//i.test(msg.url)) throw new Error("视频地址或时间无效");
  let decoded = false;
  async function decode(src, crossOrigin) {
    const video = document.createElement("video");
    let canvas;
    video.muted = video.playsInline = true;
    video.preload = "metadata";
    if (crossOrigin) video.crossOrigin = "anonymous";
    try {
      await waitForVideo(video, "loadedmetadata", signal, () => { video.src = src; });
      const { videoWidth: w, videoHeight: h, duration } = video;
      if (!w || !h || !Number.isFinite(duration) || duration <= 0 || at > duration + 0.1 || video.mediaKeys) {
        throw new DOMException("无法确认该视频的当前帧", "NotSupportedError");
      }
      // Allow the media stack to request just metadata and the needed range.
      await waitForVideo(video, "seeked", signal, () => {
        video.currentTime = Math.min(at, Math.max(0, duration - 0.001));
      });
      if (video.readyState < 2 || Math.abs(video.currentTime - at) > 0.1) {
        throw new DOMException("无法定位到指定画面", "NotSupportedError");
      }
      decoded = true;
      // This canvas exists only for the synchronous draw and PNG export.
      checkBudget(w * h * 4);
      canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL("image/png");
      if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("无法导出当前帧");
      return { ok: true, dataUrl };
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
      video.removeAttribute("src");
      video.load();
    }
  }
  try {
    return await decode(msg.url, true);
  } catch (err) {
    signal.throwIfAborted();
    if (err.name === "NotSupportedError" || (decoded && err.name !== "SecurityError")) throw err;
  }
  // Some hosts reject the <video> CORS request. Use the same bounded fetch
  // as GIF conversion for a direct source; never snapshot the user's screen.
  const source = await readMedia(msg.url, job);
  const blob = new Blob(source.chunks, { type: source.mime || "video/mp4" });
  source.chunks.length = 0;
  const src = URL.createObjectURL(blob);
  try { return await decode(src, false); }
  finally { URL.revokeObjectURL(src); }
}

async function handleConvertToGif(msg, job) {
  if (typeof document === "undefined") {
    throw new Error("当前浏览器上下文不支持离线 GIF 转码，请启动本机 udl 后台");
  }
  const { signal } = job.controller;
  const source = await readMedia(msg.url, job);
  const image = originalImage(source);
  if (image) {
    if (!["gif", "webp", "avif"].includes(image.ext)) throw new Error("只找到预览图，无法保存完整动图");
    return image;
  }
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const mime = /^video\//i.test(source.mime) ? source.mime : "video/mp4";
  const src = URL.createObjectURL(new Blob(source.chunks, { type: mime }));
  source.chunks.length = 0;
  try {
    await waitForVideo(video, "loadeddata", signal, () => { video.src = src; });
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0 || !video.videoWidth || !video.videoHeight) {
      throw new Error("无法确认完整动图时长，请使用本机加速");
    }
    const scale = Math.min(1, 480 / video.videoWidth, 960 / video.videoHeight);
    const width = Math.max(16, Math.round(video.videoWidth * scale));
    const height = Math.max(16, Math.round(video.videoHeight * scale));
    const fps = duration > 8 ? 10 : 12;
    // Limit work, not playback length. Distribute rounding over the entire
    // animation to prevent a fixed per-frame delay from accumulating drift.
    const frameCount = Math.max(2, Math.min(600, Math.round(duration * fps)));
    const totalCs = Math.max(4, Math.round(duration * 100));
    if (totalCs > frameCount * 65535) throw new Error("动图时长超出编码上限，请使用本机加速");

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const encoder = createGifEncoder({ width, height });
    for (let i = 0; i < frameCount; i++) {
      signal.throwIfAborted();
      const t = i === frameCount - 1 ? Math.max(0, duration - 0.001) : i / frameCount * duration;
      if (Math.abs(video.currentTime - t) >= 0.005) {
        await waitForVideo(video, "seeked", signal, () => { video.currentTime = t; });
      }
      ctx.drawImage(video, 0, 0, width, height);
      const delayCs = Math.round((i + 1) * totalCs / frameCount) - Math.round(i * totalCs / frameCount);
      reserve(job, encoder.addFrame(ctx.getImageData(0, 0, width, height).data, delayCs));
    }
    const blob = new Blob(encoder.finish(), { type: "image/gif" });
    return { blob, ext: "gif", width, height, frameCount };
  } finally {
    URL.revokeObjectURL(src);
    video.removeAttribute("src");
    video.load();
  }
}

async function handleConvertUgoira(msg, job) {
  const { chunks } = await readMedia(msg.url, job);
  if (chunks.length > 1) checkBudget(job.bytes); // Temporary copy while joining the ZIP.
  const archive = joinChunks(chunks);
  chunks.length = 0;
  return encodeUgoira(archive, msg.frames, job.controller.signal, bytes => reserve(job, bytes));
}

async function handleCreateBlob(msg, job) {
  if (msg.text !== undefined) {
    return { blob: new Blob([msg.text], { type: msg.mime || "application/octet-stream" }) };
  }
  if (!msg.dataUrl && !msg.url) throw new Error("Invalid blob payload");
  const media = await readMedia(msg.dataUrl || msg.url, job);
  return { blob: new Blob(media.chunks, { type: msg.mime || media.mime || "application/octet-stream" }) };
}

export function revokeBlobUrl(blobUrl) {
  if (!blobUrl) return;
  bufferedBytes -= activeUrls.get(blobUrl) || 0;
  activeUrls.delete(blobUrl);
  URL.revokeObjectURL(blobUrl);
}

export async function runMediaAction(msg) {
  if (msg.action === "cancel") {
    const controller = jobs.get(msg.taskId);
    controller?.abort(new DOMException("已取消", "AbortError"));
    return { ok: true, canceled: !!controller };
  }
  const job = { controller: new AbortController(), bytes: 0 };
  if (msg.taskId) jobs.set(msg.taskId, job.controller);
  try {
    let result;
    switch (msg.action) {
      case "captureFrame": return await captureFrame(msg, job);
      case "fetchImage":
        result = originalImage(await readMedia(msg.url, job));
        if (!result) throw new Error("未识别到有效的图片格式");
        break;
      case "mergeHls": result = await handleMergeHls(msg, job); break;
      case "extractAudio": result = audioFromChunks((await readMedia(msg.url, job)).chunks); break;
      case "convertToGif": result = await handleConvertToGif(msg, job); break;
      case "convertUgoira": result = await handleConvertUgoira(msg, job); break;
      case "createBlob": result = await handleCreateBlob(msg, job); break;
      default: throw new Error("Unknown media action: " + msg.action);
    }
    job.controller.signal.throwIfAborted();
    const { blob, ...info } = result;
    if (!blob.size) throw new Error("媒体文件为空，请重新下载");
    checkBudget(blob.size - job.bytes);
    const blobUrl = URL.createObjectURL(blob);
    activeUrls.set(blobUrl, blob.size);
    bufferedBytes += blob.size; // Replace input and encoder reservations in finally.
    return { ok: true, blobUrl, size: blob.size, ...info };
  } catch (err) {
    // An error in one HLS reader must stop the other in-flight requests.
    job.controller.abort();
    throw err;
  } finally {
    bufferedBytes -= job.bytes;
    if (msg.taskId) jobs.delete(msg.taskId);
  }
}
