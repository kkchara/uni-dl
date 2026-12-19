/* Pixiv Ugoira archives contain still images. Playback order and timings come
 * from ugoira_meta, not from ZIP entry order or the artwork's preview image. */
import { createGifEncoder } from "./gif_encoder.js";

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

const CRC32 = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

function checkZip(ok) {
  if (!ok) throw new Error("Pixiv 动图 ZIP 损坏、缺帧或格式不受支持");
}

// Read only classic, single-disk ZIP archives. Central directory sizes also
// work for streamed ZIP files whose local headers defer sizes to a descriptor.
function indexFrames(bytes, frames) {
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > 2000) {
    throw new Error("Pixiv 动图帧数超出支持范围（2 至 2000 帧）");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = p => view.getUint16(p, true);
  const u32 = p => view.getUint32(p, true);
  const first = Math.max(0, bytes.length - 22 - 65535);
  let end = bytes.length - 22;
  while (end >= first && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  checkZip(end >= first && u32(end + 4) === 0 &&
    u16(end + 8) === frames.length && u16(end + 10) === frames.length);
  const directory = u32(end + 16);
  checkZip(directory + u32(end + 12) === end);
  const decoder = new TextDecoder();
  const entries = new Map();
  let p = directory, total = 0;
  for (let i = 0; i < frames.length; i++) {
    checkZip(p + 46 <= end && u32(p) === 0x02014b50);
    const flags = u16(p + 8), method = u16(p + 10), crc = u32(p + 16);
    const packed = u32(p + 20), size = u32(p + 24), nameLen = u16(p + 28);
    const local = u32(p + 42);
    checkZip(!(flags & 1) && (method === 0 || method === 8) && u16(p + 34) === 0 &&
      packed && size && (method !== 0 || packed === size) && nameLen <= 255);
    total += size;
    if (size > MAX_FRAME_BYTES || packed > MAX_FRAME_BYTES || total > MAX_TOTAL_BYTES) {
      throw new Error("Pixiv 动图帧数据过大");
    }
    const file = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    checkZip(/^[\w-]+\.(?:jpe?g|png)$/i.test(file) && !entries.has(file));
    checkZip(local + 30 <= directory && u32(local) === 0x04034b50 &&
      u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === nameLen);
    const start = local + 30 + nameLen + u16(local + 28);
    checkZip(start + packed <= directory && decoder.decode(bytes.subarray(local + 30, local + 30 + nameLen)) === file);
    entries.set(file, { bytes: bytes.subarray(start, start + packed), size, method, crc });
    p += 46 + nameLen + u16(p + 30) + u16(p + 32);
  }
  checkZip(p === end);

  // GIF stores centiseconds. Carry the rounding remainder across frames so
  // 24/30 fps animations don't drift by seconds over a long sequence.
  let elapsedMs = 0;
  return frames.map(frame => {
    const { file, delay } = frame || {};
    const entry = entries.get(file);
    if (!entry || !Number.isInteger(delay) || delay < 1 || delay > 655350) {
      throw new Error("Pixiv 动图帧列表或时长无效");
    }
    entries.delete(file);
    const beforeCs = Math.round(elapsedMs / 10);
    elapsedMs += Math.max(10, delay);
    const delayCs = Math.round(elapsedMs / 10) - beforeCs;
    return { ...entry, file, delayCs };
  });
}

async function inflate(entry, signal) {
  let stream;
  try {
    stream = new DecompressionStream("deflate-raw");
  } catch {
    throw new Error("浏览器不支持解压 Pixiv 动图，请启动本机 udl 后台");
  }
  const reader = new Blob([entry.bytes]).stream().pipeThrough(stream, { signal }).getReader();
  const output = new Uint8Array(entry.size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      checkZip(offset + value.length <= output.length);
      output.set(value, offset);
      offset += value.length;
    }
    checkZip(offset === output.length);
    return output;
  } catch (err) {
    reader.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new Error("无法解压 Pixiv 动图帧 " + entry.file, { cause: err });
  } finally {
    reader.releaseLock();
  }
}

// Check the unscaled bitmap against the shared budget *before* asking the
// browser to decode it. A small PNG/JPEG can expand to a very large canvas.
function framePixels(bytes, png) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (png) {
    checkZip(bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452);
    return view.getUint32(16) * view.getUint32(20);
  }
  checkZip(bytes.length >= 2 && view.getUint16(0) === 0xffd8);
  let p = 2;
  while (bytes[p] === 0xff) {
    while (bytes[p] === 0xff) p++;
    const marker = bytes[p++];
    checkZip(p + 2 <= bytes.length);
    const length = view.getUint16(p);
    checkZip(length >= 2 && p + length <= bytes.length);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      checkZip(length >= 8); // JPEG Start Of Frame
      return view.getUint16(p + 3) * view.getUint16(p + 5);
    }
    p += length;
  }
  throw new Error("无法读取 Pixiv 动图帧尺寸");
}

async function decodeFrame(entry, signal, reserve) {
  const bytes = entry.method === 8 ? await inflate(entry, signal) : entry.bytes;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC32[(crc ^ bytes[i]) & 255];
  checkZip((~crc >>> 0) === entry.crc);
  const png = /\.png$/i.test(entry.file);
  const bitmapBytes = framePixels(bytes, png) * 4;
  checkZip(bitmapBytes > 0);
  reserve(bitmapBytes);
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: png ? "image/png" : "image/jpeg" }));
    return { bitmap, bitmapBytes };
  } catch (err) {
    signal.throwIfAborted();
    throw new Error("无法解码 Pixiv 动图帧 " + entry.file, { cause: err });
  }
}

export async function encodeUgoira(bytes, frames, signal, reserve) {
  const entries = indexFrames(bytes, frames);
  let sourceWidth, sourceHeight, width, height, encoder, ctx;
  for (const entry of entries) {
    signal.throwIfAborted();
    const scratch = entry.size + (entry.method === 8 ? entry.bytes.length + entry.size : 0);
    reserve(scratch);
    const { bitmap, bitmapBytes } = await decodeFrame(entry, signal, reserve);
    try {
      signal.throwIfAborted();
      if (!encoder) {
        sourceWidth = bitmap.width;
        sourceHeight = bitmap.height;
        const scale = Math.min(1, 720 / sourceWidth, 960 / sourceHeight);
        width = Math.max(1, Math.round(sourceWidth * scale));
        height = Math.max(1, Math.round(sourceHeight * scale));
        reserve(width * height * 9); // Canvas, RGBA readback and indexed pixels.
        const canvas = new OffscreenCanvas(width, height);
        ctx = canvas.getContext("2d", { willReadFrequently: true });
        encoder = createGifEncoder({ width, height, transparent: true });
      }
      if (bitmap.width !== sourceWidth || bitmap.height !== sourceHeight) throw new Error("Pixiv 动图帧尺寸不一致");
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0, width, height);
      reserve(encoder.addFrame(ctx.getImageData(0, 0, width, height).data, entry.delayCs));
    } finally {
      bitmap.close();
      reserve(-scratch - bitmapBytes);
    }
  }
  const blob = new Blob(encoder.finish(), { type: "image/gif" });
  return { blob, ext: "gif", width, height, frameCount: entries.length };
}
