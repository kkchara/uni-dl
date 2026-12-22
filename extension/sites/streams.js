export function streamSelectionError(context) {
  const hint = context?.playing ? "" : "请先播放目标媒体，或";
  const error = new Error("无法确认对应媒体，" + hint + "展开工具条，在「本页已嗅探流」中手动选择");
  error.name = "StreamSelectionError";
  return error;
}

function matchesMediaId(stream, id) {
  try {
    const url = new URL(stream.url);
    return url.pathname.split(/[/.]/).includes(id) ||
      ["id", "v", "video_id", "videoId", "media_id", "aweme_id"].some(k => url.searchParams.get(k) === id);
  } catch { return false; }
}

// A tab is not a player. Scope before ranking: audio extraction from a video
// must select exactly the same clip as a video drop, not the first music track.
export function pickSniffedStream(sniffedStreams, mode, context = {}) {
  const list = Array.isArray(sniffedStreams) ? sniffedStreams : [];
  let pool = list.filter(s => {
    if (context.topUrl && s.topUrl && context.topUrl !== s.topUrl) return false;
    if (context.frame) {
      if (!s.frameId || (context.frameId ? s.frameId !== context.frameId : s.documentUrl !== context.documentUrl)) return false;
    } else if (s.frameId || (context.documentUrl && s.documentUrl && s.documentUrl !== context.documentUrl)) return false;
    if (context.started && (s.started || s.ts) < context.started) return false;
    if (mode === "image") return s.kind === "gif" || s.kind === "image";
    if (/\.(?:m4s|ts|mpd)(?:[?#]|$)/i.test(s.url)) return false;
    if (s.kind === "audio") return mode === "audio" && context.player !== "video";
    return s.kind === "hls" || (s.kind === "video" && context.player !== "audio");
  });
  if (!pool.length) return null;

  const exact = context.sourceHint && pool.find(s => s.url === context.sourceHint);
  if (exact) pool = [exact];
  else if (context.mediaId) {
    pool = pool.filter(s => matchesMediaId(s, context.mediaId));
    // Multiple qualities are comparable only within a proven media identity.
    if (pool.length > 1 && pool.every(s => s.kind === "video")) {
      pool.sort((a, b) => b.size - a.size || b.ts - a.ts);
      pool.length = 1;
    }
  } else if (context.otherPlayers || context.sourceHint) {
    throw streamSelectionError(context);
  }
  if (pool.length !== 1) throw streamSelectionError(context);
  const source = pool[0];
  return mode === "audio" && source.kind !== "audio" ? { ...source, extractAudio: true } : source;
}
