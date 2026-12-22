import { detectPlatform, guessExtFromUrl, isHttpUrl, sanitizeFilename, upgradeImageUrl } from "./common.js";
import { pickSniffedStream } from "./streams.js";

async function fetchTweet(tweetId, signal) {
  const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const apiUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&lang=en&token=${token}`;
  const resp = await fetch(apiUrl, { signal });
  return resp.ok ? resp.json() : null;
}

function tweetMp4(item) {
  return (item.video_info?.variants || [])
    .filter(v => v.content_type === "video/mp4" && isHttpUrl(v.url))
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0]?.url;
}

// Never widen a single player drop to a whole gallery or an unrelated tab stream.
export async function resolveTweetVideo(url, index) {
  const match = detectPlatform(url) === "twitter" &&
    new URL(url).pathname.match(/\/status\/(\d+)(?:\/video\/(\d+))?(?:\/|$)/);
  if (!match || (index != null && (!Number.isSafeInteger(index) || index < 1)) ||
      (index != null && match[2] && index !== Number(match[2]))) {
    throw new Error("未能确认推文媒体位置");
  }
  if (index == null && match[2]) index = Number(match[2]);
  const data = await fetchTweet(match[1], AbortSignal.timeout(8000)).catch(() => null);
  const media = Array.isArray(data?.mediaDetails) ? data.mediaDetails : [];
  const clips = media.filter(item => ["animated_gif", "video"].includes(item.type));
  const selected = index == null ? (clips.length === 1 ? clips[0] : null) : media[index - 1];
  if (!clips.includes(selected)) throw new Error("未能定位该媒体，请先播放它，再拖动「图片」重试");
  const animated = selected.type === "animated_gif";
  const direct = tweetMp4(selected);
  if (animated && !direct) throw new Error("未找到该动图的完整地址，请先播放后重试");
  return { animated, url: direct || "" };
}

export async function extractTwitterStandalone(url, mode, sniffedStreams, context) {
  const m = url.match(/\/status\/(\d+)/);
  const tweetId = m ? m[1] : "";
  if (tweetId) {
    try {
      const data = await fetchTweet(tweetId);
      if (data) {
        const title = sanitizeFilename(
          `${data?.user?.screen_name || "x"}_${tweetId}`,
          64,
          `x_${tweetId}`
        );
        const media = Array.isArray(data?.mediaDetails) ? data.mediaDetails : [];
        if (media.length) {
          if (mode === "image") {
            const imgs = [];
            for (const item of media) {
              if (item.type === "photo" && isHttpUrl(item.media_url_https)) {
                const orig = upgradeImageUrl(item.media_url_https);
                imgs.push({ url: orig, ext: guessExtFromUrl(orig, "jpg"), kind: "image" });
              } else if (item.type === "animated_gif" || item.type === "video") {
                const mp4 = tweetMp4(item);
                if (mp4) imgs.push({ url: mp4, ext: "gif", kind: "video", convertToGif: true });
              }
            }
            if (imgs.length) return { title, platform: "twitter", items: imgs };
          } else {
            const vids = [];
            for (const item of media) {
              const mp4 = tweetMp4(item);
              if (mp4) {
                vids.push({
                  url: mp4,
                  ext: "mp4",
                  kind: "video",
                  extractAudio: mode === "audio"
                });
              }
            }
            if (vids.length) return { title, platform: "twitter", items: vids };
          }
        }
      }
    } catch {
      // Fall through to sniffed streams
    }
  }

  // Fallback: sniffed video.twimg.com streams from the active tab
  const twStreams = (sniffedStreams || []).filter(s => /^https?:\/\/video\.twimg\.com\//i.test(s.url));
  const stream = pickSniffedStream(twStreams, "video", context);
  if (stream) {
    const asGif = mode === "image";
    const hls = stream.kind === "hls";
    return {
      title: sanitizeFilename(`x_${tweetId || "video"}`, 64, "x_video"),
      platform: "twitter",
      items: [{ url: stream.url, ext: hls ? "ts" : asGif ? "gif" : "mp4", kind: stream.kind,
                extractAudio: mode === "audio", convertToGif: asGif }]
    };
  }
  throw new Error("未能在独立模式下解析该推文媒体（受保护或需登录推文请先播放 1 秒，或开启本机 udl 后台）");
}
