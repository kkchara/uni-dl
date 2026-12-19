/* Pure-JS zero-dependency GIF89a encoder (LZW + 256-color palette + 2x2 Bayer dither).
 * Used in Standalone browser mode to turn short MP4 animations (e.g. Twitter/X GIFs)
 * into genuine animated .gif files without bundling heavy WASM binaries.
 */

// Build deterministic 256-color palette: 6x6x6 RGB cube (0..215) + 40 fine grayscale steps (216..255)
const PALETTE = new Uint8Array(256 * 3);
const CUBE_LEVELS = [0, 51, 102, 153, 204, 255];
{
  let p = 0;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        PALETTE[p++] = CUBE_LEVELS[r];
        PALETTE[p++] = CUBE_LEVELS[g];
        PALETTE[p++] = CUBE_LEVELS[b];
      }
    }
  }
  for (let i = 0; i < 40; i++) {
    const v = Math.round(((i + 1) * 255) / 41);
    PALETTE[p++] = v;
    PALETTE[p++] = v;
    PALETTE[p++] = v;
  }
}

const BAYER2X2 = [
  [-12, 12],
  [4, -4]
];

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Quantize RGBA Uint8ClampedArray into 8-bit palette indices with light ordered dithering.
 */
export function quantizeRgbaFrame(rgba, width, height, transparent = false) {
  const out = new Uint8Array(width * height);
  let idx = 0;
  for (let y = 0; y < height; y++) {
    const bRow = BAYER2X2[y & 1];
    for (let x = 0; x < width; x++) {
      const off = idx * 4;
      if (transparent && rgba[off + 3] < 128) {
        out[idx++] = 255; // Reserve the last grayscale entry for GIF's binary alpha.
        continue;
      }
      const d = bRow[x & 1];
      const r = clamp255(rgba[off] + d);
      const g = clamp255(rgba[off + 1] + d);
      const b = clamp255(rgba[off + 2] + d);

      // Use fine grayscale ramp when pixel is near-neutral
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (maxC - minC <= 10 && maxC > 12 && maxC < 243) {
        const lum = (r * 77 + g * 150 + b * 29) >> 8;
        const gIdx = Math.max(0, Math.min(transparent ? 38 : 39, Math.round((lum * 41) / 255) - 1));
        out[idx++] = 216 + gIdx;
      } else {
        const ri = (r * 5 + 127) / 255 | 0;
        const gi = (g * 5 + 127) / 255 | 0;
        const bi = (b * 5 + 127) / 255 | 0;
        out[idx++] = ri * 36 + gi * 6 + bi;
      }
    }
  }
  return out;
}

/**
 * Standard GIF LZW compression for minCodeSize = 8.
 */
function lzwEncode(indices) {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize; // 256
  const eoiCode = clearCode + 1; // 257

  // Fast open-addressed hash table for (prefix << 8 | suffix) -> code
  const TABLE_SIZE = 8192;
  const keys = new Int32Array(TABLE_SIZE);
  const vals = new Int16Array(TABLE_SIZE);
  keys.fill(-1);

  const bytes = [];
  let bitBuf = 0;
  let bitCount = 0;

  let codeSize = minCodeSize + 1; // 9
  let nextCode = eoiCode + 1; // 258

  function emit(code) {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
    }
  }

  function resetDict() {
    keys.fill(-1);
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  }

  emit(clearCode);
  if (!indices.length) {
    emit(eoiCode);
    if (bitCount > 0) bytes.push(bitBuf & 0xff);
    return bytes;
  }

  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const suffix = indices[i];
    const key = (prefix << 8) | suffix;
    let slot = ((key * 2654435761) >>> 19) & (TABLE_SIZE - 1);
    let found = -1;
    while (keys[slot] !== -1) {
      if (keys[slot] === key) {
        found = vals[slot];
        break;
      }
      slot = (slot + 1) & (TABLE_SIZE - 1);
    }

    if (found !== -1) {
      prefix = found;
    } else {
      emit(prefix);
      if (nextCode < 4096) {
        keys[slot] = key;
        vals[slot] = nextCode;
        if (nextCode === (1 << codeSize) && codeSize < 12) {
          codeSize++;
        }
        nextCode++;
      } else {
        emit(clearCode);
        resetDict();
      }
      prefix = suffix;
    }
  }

  emit(prefix);
  emit(eoiCode);
  if (bitCount > 0) bytes.push(bitBuf & 0xff);
  return bytes;
}

function pushU16(out, v) {
  out.push(v & 0xff, (v >> 8) & 0xff);
}

// Encode each frame immediately. The browser can form a Blob directly from the
// compressed chunks without retaining the RGBA frames or copying the entire GIF.
export function createGifEncoder({ width, height, delayCs = 8, transparent = false }) {
  if (!width || !height) throw new Error("Invalid GIF dimensions");
  const chunks = [];
  const header = [];
  // Signature "GIF89a"
  header.push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
  // Logical Screen Descriptor
  pushU16(header, width);
  pushU16(header, height);
  header.push(0xf7, transparent ? 255 : 0, 0x00); // Global color table, background index, aspect
  chunks.push(new Uint8Array(header));
  chunks.push(PALETTE);

  // Netscape 2.0 Application Extension (infinite loop)
  chunks.push(
    new Uint8Array([
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00
    ])
  );

  const safeDelay = Math.max(2, Math.min(65535, Math.round(delayCs)));
  const headerCount = chunks.length;

  function addFrame(rgba, frameDelayCs = safeDelay) {
    if (rgba.length !== width * height * 4) throw new Error("Invalid RGBA frame size");
    const indexed = quantizeRgbaFrame(rgba, width, height, transparent);
    const lzw = lzwEncode(indexed);

    // Graphic Control Extension + Image Descriptor + LZW min code size
    const frameHead = [];
    // Fully replace transparent frames (disposal 2) so previous pixels don't bleed through.
    frameHead.push(0x21, 0xf9, 0x04, transparent ? 0x09 : 0x04);
    pushU16(frameHead, frameDelayCs);
    frameHead.push(transparent ? 255 : 0, 0x00);

    frameHead.push(0x2c);
    pushU16(frameHead, 0);
    pushU16(frameHead, 0);
    pushU16(frameHead, width);
    pushU16(frameHead, height);
    frameHead.push(0x00); // No local color table
    frameHead.push(0x08); // LZW minimum code size = 8
    chunks.push(new Uint8Array(frameHead));

    // Split LZW data into <=255-byte sub-blocks + block terminator 0x00
    const subBlockCount = Math.ceil(lzw.length / 255);
    const blockBuf = new Uint8Array(lzw.length + subBlockCount + 1);
    let p = 0;
    for (let i = 0; i < lzw.length; i += 255) {
      const len = Math.min(255, lzw.length - i);
      blockBuf[p++] = len;
      for (let j = 0; j < len; j++) {
        blockBuf[p++] = lzw[i + j];
      }
    }
    blockBuf[p] = 0x00;
    chunks.push(blockBuf);
    return frameHead.length + blockBuf.byteLength;
  }

  function finish() {
    if (chunks.length === headerCount) throw new Error("No frames to encode as GIF");
    return [...chunks, new Uint8Array([0x3b])];
  }

  return { addFrame, finish };
}

/** Encode a list of RGBA frames into one GIF89a Uint8Array. */
export function encodeGif({ width, height, frames, delayCs = 8 }) {
  const encoder = createGifEncoder({ width, height, delayCs });
  for (const rgba of frames) encoder.addFrame(rgba);
  const chunks = encoder.finish();
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
