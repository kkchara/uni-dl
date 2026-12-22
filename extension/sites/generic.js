import { detectPlatform, guessExtFromUrl, isHttpUrl, sanitizeFilename, upgradeImageUrl } from "./common.js";
import { pickSniffedStream, streamSelectionError } from "./streams.js";

export async function extractGenericStandalone(url, mode, sniffedStreams, pageTitle, context) {
  const title = sanitizeFilename(pageTitle || "media", 64, "media");

  // 1. Direct media URL check
  if (/\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url)) {
    const asGif = mode === "image";
    return {
      title,
      platform: "direct",
      items: [{ url, ext: asGif ? "gif" : guessExtFromUrl(url, "mp4"), kind: "video", extractAudio: mode === "audio", convertToGif: asGif }]
    };
  }
  if (/\.(mp3|m4a|aac|ogg|opus|flac|wav)(?:[?#]|$)/i.test(url)) {
    return {
      title,
      platform: "direct",
      items: [{ url, ext: guessExtFromUrl(url, "mp3"), kind: "audio" }]
    };
  }
  if (/\.m3u8(?:[?#]|$)/i.test(url)) {
    return {
      title,
      platform: "hls",
      items: [{ url, ext: "ts", kind: "hls", extractAudio: mode === "audio" }]
    };
  }
  if (mode === "image" && /\.(jpe?g|png|webp|gif|avif|svg|bmp)(?:[?#]|$)/i.test(url)) {
    const orig = upgradeImageUrl(url);
    return {
      title,
      platform: "direct",
      items: [{ url: orig, ext: guessExtFromUrl(orig, "jpg"), kind: "image" }]
    };
  }

  // 2. Check passive webRequest sniffed streams on current tab
  const sniffed = pickSniffedStream(sniffedStreams, mode, context);
  if (sniffed) {
    return {
      title,
      platform: "sniff",
      items: [
        {
          url: sniffed.url,
          ext: sniffed.ext || guessExtFromUrl(sniffed.url, sniffed.kind === "hls" ? "ts" : "mp4"),
          kind: sniffed.kind,
          extractAudio: Boolean(sniffed.extractAudio || (mode === "audio" && sniffed.kind === "video")),
          referer: sniffed.referer || url
        }
      ]
    };
  }

  // 3. Static HTML inspection for <meta og:video>, <video src>, .m3u8/.mp4 URLs
  try {
    const resp = await fetch(url, { credentials: "include" });
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("mpegurl")) {
      return { title, platform: "hls", items: [{ url, kind: "hls", extractAudio: mode === "audio" }] };
    }
    if (ct.startsWith("video/")) {
      return {
        title,
        platform: "direct",
        items: [{ url, ext: ct.includes("webm") ? "webm" : "mp4", kind: "video", extractAudio: mode === "audio" }]
      };
    }
    if (ct.startsWith("audio/")) {
      return {
        title,
        platform: "direct",
        items: [{ url, ext: ct.includes("mpeg") ? "mp3" : "m4a", kind: "audio" }]
      };
    }
    if (ct.startsWith("image/")) {
      const ext = ct.split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg").replace("svg+xml", "svg") || "jpg";
      return { title, platform: "direct", items: [{ url, ext, kind: "image" }] };
    }
    if (ct.includes("html")) {
      const html = (await resp.text()).slice(0, 500000);
      if (mode === "image") {
        const ogImg = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i);
        if (ogImg && isHttpUrl(ogImg[1])) {
          const orig = upgradeImageUrl(ogImg[1]);
          return { title, platform: "sniff", items: [{ url: orig, ext: guessExtFromUrl(orig, "jpg"), kind: "image", referer: url }] };
        }
      } else {
        const ogVid = html.match(/<meta[^>]+(?:property|name)=["'](?:og:video(?::secure_url|:url)?|twitter:player:stream)["'][^>]+content=["']([^"']+)["']/i);
        if (ogVid && isHttpUrl(ogVid[1])) {
          const vurl = ogVid[1].replace(/&amp;/g, "&");
          const isHls = /\.m3u8(?:[?#]|$)/i.test(vurl);
          return {
            title,
            platform: "sniff",
            items: [{ url: vurl, ext: isHls ? "ts" : "mp4", kind: isHls ? "hls" : "video", extractAudio: mode === "audio", referer: url }]
          };
        }
        const mediaRe = /https?:\/\/[^"'\\\s<>]+\.(?:mp4|m3u8|webm|mp3|m4a)(?:\?[^"'\\\s<>]*)?/ig;
        const hits = [...new Set(html.match(mediaRe) || [])];
        const candidates = hits.filter(u => mode === "audio" || !/\.(?:mp3|m4a)(?:[?#]|$)/i.test(u));
        if (candidates.length > 1) throw streamSelectionError(context);
        const pick = candidates[0];
        if (pick) {
          const isHls = /\.m3u8(?:[?#]|$)/i.test(pick);
          const isAud = /\.(?:mp3|m4a)(?:[?#]|$)/i.test(pick);
          return {
            title,
            platform: "sniff",
            items: [
              {
                url: pick,
                ext: isHls ? "ts" : guessExtFromUrl(pick, isAud ? "mp3" : "mp4"),
                kind: isHls ? "hls" : isAud ? "audio" : "video",
                extractAudio: mode === "audio" && !isAud,
                referer: url
              }
            ]
          };
        }
      }
    }
  } catch (error) {
    if (error.name === "StreamSelectionError") throw error;
    // Ignore HTML probe errors
  }

  const platform = detectPlatform(url);
  if (["youtube", "tiktok", "instagram", "reddit", "pixiv"].includes(platform)) {
    throw new Error(`该站点（${platform}）需签名/混流解析：可运行本机 udl 后台实现零配置自动加速下载`);
  }
  throw new Error("独立模式未在此位置嗅探到可下载的媒体流（可先点击播放 1 秒后再拖放，或启动本机 udl 后台）");
}
