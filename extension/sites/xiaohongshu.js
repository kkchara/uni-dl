import { extractJsonAssignment, guessExtFromUrl, isHttpUrl, sanitizeFilename, upgradeImageUrl } from "./common.js";

// Injected in the page's MAIN world. Keep this function self-contained.
export function readXhsState(expectedUrl) {
  if (location.href !== expectedUrl || !window.__INITIAL_STATE__) return null;
  return JSON.parse(JSON.stringify(window.__INITIAL_STATE__));
}

export function parseXhsNoteFromState(state, noteId) {
  const detailMap = state?.note?.noteDetailMap;
  if (!detailMap || typeof detailMap !== "object") return null;
  const notes = Object.entries(detailMap).filter(([key, val]) => {
    const note = val?.note;
    return note && typeof note === "object" && Object.keys(note).length &&
      (!noteId || (note.noteId || key) === noteId);
  });
  return notes.length === 1 ? notes[0][1].note : null;
}

export async function extractXhsStandalone(url, mode, liveState, helpers) {
  const idMatch = url.match(/\/(?:explore|discovery\/item|user\/profile\/[\da-f]+)\/([\da-f]{24})/i);
  let noteId = idMatch ? idMatch[1] : "";
  let note = liveState ? parseXhsNoteFromState(liveState, noteId) : null;

  if (!note) {
    const res = await helpers.fetchTextWithHeaders(url, { referer: "https://www.xiaohongshu.com/" });
    if (!noteId) {
      const m2 = res.finalUrl.match(/\/(?:explore|discovery\/item|user\/profile\/[\da-f]+)\/([\da-f]{24})/i);
      if (m2) noteId = m2[1];
    }
    const state = extractJsonAssignment(res.text, /window\.__INITIAL_STATE__\s*=/, true);
    note = parseXhsNoteFromState(state, noteId);
  }
  if (!note) {
    throw new Error("未能读取小红书笔记数据（请打开笔记详情页再拖放，或确认已登录）");
  }

  const title = sanitizeFilename(note.title || note.desc || `xhs_${noteId}`, 64, `xhs_${noteId || "note"}`);

  if (note.type === "video") {
    const streams = note.video?.media?.stream || {};
    let best = null;
    let bestScore = -1;
    for (const codec of ["h264", "h265", "av1"]) {
      for (const st of streams[codec] || []) {
        if (!st?.masterUrl || !isHttpUrl(st.masterUrl)) continue;
        const score = Math.min(Number(st.width || 0), Number(st.height || 0)) * 1e7 + Number(st.avgBitrate || 0);
        if (score > bestScore) {
          bestScore = score;
          best = st;
        }
      }
    }
    if (best) {
      return {
        title,
        platform: "xiaohongshu",
        items: [
          {
            url: best.masterUrl,
            ext: "mp4",
            kind: "video",
            extractAudio: mode === "audio",
            referer: "https://www.xiaohongshu.com/"
          }
        ]
      };
    }
  }

  const items = [];
  for (const img of note.imageList || []) {
    if (!img || typeof img !== "object") continue;
    if (mode !== "audio") {
      const shown = img.urlDefault || img.url || (img.infoList || []).find((x) => x?.url)?.url;
      if (isHttpUrl(shown)) {
        const cleanUrl = upgradeImageUrl(shown);
        items.push({
          url: cleanUrl,
          ext: guessExtFromUrl(cleanUrl, "jpg"),
          kind: "image",
          referer: "https://www.xiaohongshu.com/"
        });
      }
    }
    if (img.livePhoto) {
      const st = img.stream?.h264?.[0] || img.stream?.h265?.[0];
      if (st?.masterUrl && isHttpUrl(st.masterUrl)) {
        items.push({
          url: st.masterUrl,
          ext: "mp4",
          kind: "video",
          extractAudio: mode === "audio",
          referer: "https://www.xiaohongshu.com/"
        });
      }
    }
  }
  if (!items.length) {
    throw new Error(mode === "audio" ? "该小红书图文笔记没有音频轨道" : "未在小红书笔记中找到可下载的媒体");
  }
  return { title, platform: "xiaohongshu", items };
}
