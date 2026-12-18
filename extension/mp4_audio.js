/* Pure-JS ISO BMFF (MP4 / fMP4) lossless audio extractor.
 * Extracts AAC-LC/HE-AAC (wrapped with ADTS headers -> .aac) or MP3 (.mp3)
 * directly from an MP4 ArrayBuffer in milliseconds with zero WASM overhead.
 */

function readStr(view, offset, len) {
  let s = "";
  for (let i = 0; i < len; i++) {
    s += String.fromCharCode(view.getUint8(offset + i));
  }
  return s;
}

function readUint64(view, offset) {
  const hi = view.getUint32(offset);
  const lo = view.getUint32(offset + 4);
  return hi * 4294967296 + lo;
}

function iterBoxes(view, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = readStr(view, pos + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUint64(view, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({
      type,
      start: pos,
      dataStart: pos + headerSize,
      end: pos + size
    });
    pos += size;
  }
  return boxes;
}

function findBox(view, start, end, type) {
  for (const b of iterBoxes(view, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

function readDescrLength(view, pos, end) {
  let len = 0;
  let count = 0;
  while (pos < end && count < 4) {
    const b = view.getUint8(pos++);
    len = (len << 7) | (b & 0x7f);
    count++;
    if ((b & 0x80) === 0) break;
  }
  return { len, nextPos: pos };
}

function parseEsds(view, dataStart, end) {
  // FullBox: 4 bytes version/flags
  let pos = dataStart + 4;
  let objectTypeIndication = 0;
  let audioObjectType = 2; // AAC-LC default
  let samplingFrequencyIndex = 4; // 44100 Hz default
  let channelConfiguration = 2; // stereo default
  let foundAsc = false;

  function walkDescriptors(start, limit) {
    let p = start;
    while (p + 2 <= limit) {
      const tag = view.getUint8(p++);
      const { len, nextPos } = readDescrLength(view, p, limit);
      p = nextPos;
      const dEnd = Math.min(limit, p + len);

      if (tag === 0x03) {
        // ES_Descriptor: ES_ID(2) + flags(1)
        if (p + 3 > dEnd) break;
        const flags = view.getUint8(p + 2);
        let sub = p + 3;
        if (flags & 0x80) sub += 2; // streamDependenceFlag
        if (flags & 0x40 && sub < dEnd) sub += 1 + view.getUint8(sub); // URL_Flag
        if (flags & 0x20) sub += 2; // OCRstreamFlag
        walkDescriptors(sub, dEnd);
      } else if (tag === 0x04) {
        // DecoderConfigDescriptor: objectTypeIndication(1) + streamType(1) + bufferSizeDB(3) + maxBitrate(4) + avgBitrate(4)
        if (p + 13 <= dEnd) {
          objectTypeIndication = view.getUint8(p);
          walkDescriptors(p + 13, dEnd);
        }
      } else if (tag === 0x05) {
        // DecoderSpecificInfo -> AudioSpecificConfig
        if (p + 2 <= dEnd) {
          const b0 = view.getUint8(p);
          const b1 = view.getUint8(p + 1);
          let aot = (b0 >> 3) & 0x1f;
          let freqIdx = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
          let chanCfg = (b1 >> 3) & 0x0f;
          if (aot === 31 && p + 3 <= dEnd) {
            const b2 = view.getUint8(p + 2);
            aot = 32 + (((b0 & 0x07) << 3) | ((b1 >> 5) & 0x07));
            freqIdx = (b1 >> 1) & 0x0f;
            chanCfg = ((b1 & 0x01) << 3) | ((b2 >> 5) & 0x07);
          }
          // ADTS profile is 2 bits (0=Main, 1=LC, 2=SSR, 3=LTP).
          // For HE-AAC (SBR=5, PS=29), ADTS header uses AAC-LC (2) base core.
          audioObjectType = aot === 5 || aot === 29 ? 2 : aot;
          samplingFrequencyIndex = freqIdx;
          channelConfiguration = chanCfg || 2;
          foundAsc = true;
        }
      }
      p = dEnd;
    }
  }

  walkDescriptors(pos, end);
  return { objectTypeIndication, audioObjectType, samplingFrequencyIndex, channelConfiguration, foundAsc };
}

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350
];

function freqIndexFromSampleRate(rate) {
  const idx = SAMPLE_RATES.indexOf(rate);
  return idx >= 0 ? idx : 4;
}

function parseAudioStsd(view, stsdBox) {
  // FullBox(4) + entry_count(4)
  if (stsdBox.dataStart + 8 > stsdBox.end) return null;
  const entries = iterBoxes(view, stsdBox.dataStart + 8, stsdBox.end);
  for (const entry of entries) {
    if (entry.type === "mp4a" || entry.type === ".mp3") {
      // AudioSampleEntry: reserved(6) + data_ref_idx(2) + reserved(8) + channelcount(2) + samplesize(2) + pre_defined(2) + reserved(2) + samplerate(4, 16.16 fixed) = 28 bytes
      if (entry.dataStart + 28 > entry.end) continue;
      const channels = view.getUint16(entry.dataStart + 16) || 2;
      const sampleRate = view.getUint16(entry.dataStart + 24) || 44100;
      const esds = findBox(view, entry.dataStart + 28, entry.end, "esds");
      if (entry.type === ".mp3") {
        return { codec: "mp3", sampleRate, channels };
      }
      if (esds) {
        const info = parseEsds(view, esds.dataStart, esds.end);
        if (info.objectTypeIndication === 0x6b || info.objectTypeIndication === 0x69) {
          return { codec: "mp3", sampleRate, channels };
        }
        return {
          codec: "aac",
          profile: Math.max(0, Math.min(3, (info.audioObjectType || 2) - 1)),
          freqIdx: info.foundAsc ? info.samplingFrequencyIndex : freqIndexFromSampleRate(sampleRate),
          channels: info.foundAsc ? info.channelConfiguration : channels,
          sampleRate: SAMPLE_RATES[info.samplingFrequencyIndex] || sampleRate
        };
      }
      return {
        codec: "aac",
        profile: 1, // AAC-LC
        freqIdx: freqIndexFromSampleRate(sampleRate),
        channels,
        sampleRate
      };
    }
  }
  return null;
}

function parseClassicTrackSamples(view, stblBox) {
  const stsz = findBox(view, stblBox.dataStart, stblBox.end, "stsz");
  const stsc = findBox(view, stblBox.dataStart, stblBox.end, "stsc");
  const stco = findBox(view, stblBox.dataStart, stblBox.end, "stco");
  const co64 = findBox(view, stblBox.dataStart, stblBox.end, "co64");
  if (!stsz || !stsc || (!stco && !co64)) return [];

  const uniformSize = view.getUint32(stsz.dataStart + 4);
  const sampleCount = view.getUint32(stsz.dataStart + 8);
  if (sampleCount === 0) return [];

  const sampleSizes = new Uint32Array(sampleCount);
  if (uniformSize > 0) {
    sampleSizes.fill(uniformSize);
  } else {
    let p = stsz.dataStart + 12;
    for (let i = 0; i < sampleCount && p + 4 <= stsz.end; i++, p += 4) {
      sampleSizes[i] = view.getUint32(p);
    }
  }

  const chunkOffsets = [];
  if (stco) {
    const count = view.getUint32(stco.dataStart + 4);
    let p = stco.dataStart + 8;
    for (let i = 0; i < count && p + 4 <= stco.end; i++, p += 4) {
      chunkOffsets.push(view.getUint32(p));
    }
  } else if (co64) {
    const count = view.getUint32(co64.dataStart + 4);
    let p = co64.dataStart + 8;
    for (let i = 0; i < count && p + 8 <= co64.end; i++, p += 8) {
      chunkOffsets.push(readUint64(view, p));
    }
  }

  const stscCount = view.getUint32(stsc.dataStart + 4);
  const stscEntries = [];
  let p = stsc.dataStart + 8;
  for (let i = 0; i < stscCount && p + 12 <= stsc.end; i++, p += 12) {
    stscEntries.push({
      firstChunk: view.getUint32(p),
      samplesPerChunk: view.getUint32(p + 4)
    });
  }
  if (!stscEntries.length || !chunkOffsets.length) return [];

  const samples = [];
  let sampleIdx = 0;
  for (let entryIdx = 0; entryIdx < stscEntries.length && sampleIdx < sampleCount; entryIdx++) {
    const firstChunk = stscEntries[entryIdx].firstChunk;
    const spc = stscEntries[entryIdx].samplesPerChunk;
    const nextFirstChunk =
      entryIdx + 1 < stscEntries.length ? stscEntries[entryIdx + 1].firstChunk : chunkOffsets.length + 1;

    for (let chunkNum = firstChunk; chunkNum < nextFirstChunk && chunkNum <= chunkOffsets.length; chunkNum++) {
      let offset = chunkOffsets[chunkNum - 1];
      for (let s = 0; s < spc && sampleIdx < sampleCount; s++) {
        const sz = sampleSizes[sampleIdx++];
        if (sz > 0 && offset + sz <= view.byteLength) {
          samples.push({ offset, size: sz });
        }
        offset += sz;
      }
    }
  }
  return samples;
}

function parseFragmentedSamples(view, topBoxes, trackId, defaultSampleSize) {
  const samples = [];
  for (const box of topBoxes) {
    if (box.type !== "moof") continue;
    for (const child of iterBoxes(view, box.dataStart, box.end)) {
      if (child.type !== "traf") continue;
      const tfhd = findBox(view, child.dataStart, child.end, "tfhd");
      if (!tfhd || tfhd.dataStart + 8 > tfhd.end) continue;
      const tfFlags =
        (view.getUint8(tfhd.dataStart + 1) << 16) |
        (view.getUint8(tfhd.dataStart + 2) << 8) |
        view.getUint8(tfhd.dataStart + 3);
      const tid = view.getUint32(tfhd.dataStart + 4);
      if (tid !== trackId) continue;

      let tfPos = tfhd.dataStart + 8;
      let baseDataOffset = box.start;
      if (tfFlags & 0x000001) {
        baseDataOffset = readUint64(view, tfPos);
        tfPos += 8;
      }
      if (tfFlags & 0x000002) tfPos += 4; // sample_description_index
      if (tfFlags & 0x000008) tfPos += 4; // default_sample_duration
      let fragDefaultSize = defaultSampleSize;
      if (tfFlags & 0x000010) {
        fragDefaultSize = view.getUint32(tfPos);
        tfPos += 4;
      }

      for (const trun of iterBoxes(view, child.dataStart, child.end)) {
        if (trun.type !== "trun" || trun.dataStart + 8 > trun.end) continue;
        const trFlags =
          (view.getUint8(trun.dataStart + 1) << 16) |
          (view.getUint8(trun.dataStart + 2) << 8) |
          view.getUint8(trun.dataStart + 3);
        const count = view.getUint32(trun.dataStart + 4);
        let p = trun.dataStart + 8;
        let offset = baseDataOffset;
        if (trFlags & 0x000001) {
          offset = baseDataOffset + view.getInt32(p);
          p += 4;
        }
        if (trFlags & 0x000004) p += 4; // first_sample_flags

        for (let i = 0; i < count; i++) {
          if (trFlags & 0x000100) p += 4; // sample_duration
          let sz = fragDefaultSize;
          if (trFlags & 0x000200) {
            sz = view.getUint32(p);
            p += 4;
          }
          if (trFlags & 0x000400) p += 4; // sample_flags
          if (trFlags & 0x000800) p += 4; // sample_composition_time_offset
          if (sz > 0 && offset >= 0 && offset + sz <= view.byteLength) {
            samples.push({ offset, size: sz });
          }
          offset += sz;
        }
      }
    }
  }
  return samples;
}

function writeAdtsHeader(out, pos, profile, freqIdx, chanCfg, aacFrameLen) {
  const frameLen = aacFrameLen + 7;
  out[pos] = 0xff;
  out[pos + 1] = 0xf1; // MPEG-4, layer 0, no CRC
  out[pos + 2] = ((profile & 0x03) << 6) | ((freqIdx & 0x0f) << 2) | ((chanCfg >> 2) & 0x01);
  out[pos + 3] = ((chanCfg & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  out[pos + 4] = (frameLen >> 3) & 0xff;
  out[pos + 5] = ((frameLen & 0x07) << 5) | 0x1f;
  out[pos + 6] = 0xfc;
}

/**
 * Extract pure audio bytes (.aac with ADTS headers, or .mp3) from an MP4 ArrayBuffer.
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{ bytes: Uint8Array, ext: string, sampleRate: number, channels: number, sampleCount: number } | null}
 */
export function extractAudioFromMp4(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 32) return null;
  const view = new DataView(arrayBuffer);
  const src = new Uint8Array(arrayBuffer);
  const topBoxes = iterBoxes(view, 0, view.byteLength);
  const moov = topBoxes.find((b) => b.type === "moov");
  if (!moov) return null;

  // Check mvex/trex default sample sizes for fragmented MP4s
  const trexDefaults = new Map();
  const mvex = findBox(view, moov.dataStart, moov.end, "mvex");
  if (mvex) {
    for (const trex of iterBoxes(view, mvex.dataStart, mvex.end)) {
      if (trex.type === "trex" && trex.dataStart + 20 <= trex.end) {
        const tid = view.getUint32(trex.dataStart + 4);
        const defSize = view.getUint32(trex.dataStart + 16);
        trexDefaults.set(tid, defSize);
      }
    }
  }

  for (const trak of iterBoxes(view, moov.dataStart, moov.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = findBox(view, trak.dataStart, trak.end, "tkhd");
    const mdia = findBox(view, trak.dataStart, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findBox(view, mdia.dataStart, mdia.end, "hdlr");
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handlerType = readStr(view, hdlr.dataStart + 8, 4);
    if (handlerType !== "soun") continue;

    let trackId = 1;
    if (tkhd && tkhd.dataStart + 24 <= tkhd.end) {
      const version = view.getUint8(tkhd.dataStart);
      trackId = version === 1 ? view.getUint32(tkhd.dataStart + 20) : view.getUint32(tkhd.dataStart + 12);
    }

    const minf = findBox(view, mdia.dataStart, mdia.end, "minf");
    if (!minf) continue;
    const stbl = findBox(view, minf.dataStart, minf.end, "stbl");
    if (!stbl) continue;
    const stsd = findBox(view, stbl.dataStart, stbl.end, "stsd");
    if (!stsd) continue;

    const codecInfo = parseAudioStsd(view, stsd);
    if (!codecInfo) continue;

    let samples = parseClassicTrackSamples(view, stbl);
    if (!samples.length) {
      samples = parseFragmentedSamples(view, topBoxes, trackId, trexDefaults.get(trackId) || 0);
    }
    if (!samples.length) continue;

    const headerPerSample = codecInfo.codec === "aac" ? 7 : 0;
    let totalBytes = 0;
    for (const s of samples) {
      totalBytes += headerPerSample + s.size;
    }
    if (totalBytes === 0) continue;

    const out = new Uint8Array(totalBytes);
    let writePos = 0;
    for (const s of samples) {
      if (codecInfo.codec === "aac") {
        writeAdtsHeader(out, writePos, codecInfo.profile, codecInfo.freqIdx, codecInfo.channels, s.size);
        writePos += 7;
      }
      out.set(src.subarray(s.offset, s.offset + s.size), writePos);
      writePos += s.size;
    }

    return {
      bytes: out,
      ext: codecInfo.codec === "mp3" ? "mp3" : "aac",
      sampleRate: codecInfo.sampleRate,
      channels: codecInfo.channels,
      sampleCount: samples.length
    };
  }
  return null;
}
