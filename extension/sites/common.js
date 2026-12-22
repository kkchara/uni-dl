export const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
export const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

export function isHttpUrl(u) {
  return typeof u === "string" && /^https?:\/\//i.test(u.trim());
}

export function sanitizeFilename(name, maxLen = 72, fallback = "media") {
  let clean = String(name || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!clean) clean = fallback;
  if (clean.length > maxLen) clean = clean.slice(0, maxLen).trim();
  return clean || fallback;
}

export function guessExtFromUrl(url, fallback = "bin") {
  if (!url) return fallback;
  const m = url.match(/\.(mp4|webm|mov|m4v|mkv|ts|m3u8|mp3|m4a|aac|ogg|opus|flac|wav|jpe?g|png|apng|webp|gif|avif|svg|bmp|ico|heic|heif)(?:[?#~&!]|$)/i);
  if (m) {
    const ext = m[1].toLowerCase();
    return ext === "jpeg" ? "jpg" : ext;
  }
  const qFmt = url.match(/[?&]format=(jpg|jpeg|png|webp|gif|avif)\b/i);
  if (qFmt) {
    const ext = qFmt[1].toLowerCase();
    return ext === "jpeg" ? "jpg" : ext;
  }
  return fallback;
}

export function upgradeImageUrl(rawUrl) {
  if (!isHttpUrl(rawUrl)) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();

    // X / Twitter original quality image
    if (host === "pbs.twimg.com" && u.pathname.startsWith("/media/")) {
      u.searchParams.set("name", "orig");
      if (!u.searchParams.get("format") && !/\.(jpg|jpeg|png|webp|gif|apng|avif)$/i.test(u.pathname)) {
        u.searchParams.set("format", "jpg");
      }
      return u.href;
    }

    // Weibo thumbnail -> large original
    if (/\.sinaimg\.cn$/i.test(host)) {
      const upgraded = u.pathname.replace(/^\/(orj360|orj480|mw690|mw1024|bmiddle|thumbnail|wap360|wap720|square)\//i, "/large/");
      if (upgraded !== u.pathname) {
        u.pathname = upgraded;
        return u.href;
      }
    }

    // Bilibili CDN thumbnail resize suffix `@672w_378h_1c.webp`
    if (/\.hdslb\.com$/i.test(host) && /@\d+w/i.test(u.pathname)) {
      u.pathname = u.pathname.replace(/@[^/]+$/, "");
      return u.href;
    }

    // Xiaohongshu watermark-free original key
    if (/\.xhscdn\.com$/i.test(host) && u.pathname.includes("!")) {
      // Forced JPEG output would silently flatten an animated original.
      if (/\.(?:gif|webp|apng|avif)(?:!|$)/i.test(u.pathname) ||
          /^(?:gif|webp|apng|avif)$/i.test(u.searchParams.get("format"))) return rawUrl;
      const parts = u.pathname.split("/");
      const token = parts.slice(3).join("/").split("!")[0];
      if (token && token.length > 8) {
        return `https://sns-img-bd.xhscdn.com/${token}?imageView2/format/jpg`;
      }
    }

    // Reddit preview -> i.redd.it (keep as-is if signed query needed, otherwise return raw)
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function extractJsonAssignment(htmlText, markerRegex, fixUndefined = false) {
  const m = markerRegex.exec(htmlText);
  if (!m) return null;
  let pos = m.index + m[0].length;
  while (pos < htmlText.length && /\s/.test(htmlText[pos])) pos++;
  if (htmlText[pos] !== "{") return null;

  let depth = 0;
  let inStr = false;
  let escaped = false;
  let end = -1;
  for (let i = pos; i < htmlText.length; i++) {
    const ch = htmlText[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  let raw = htmlText.slice(pos, end);
  if (fixUndefined) {
    raw = raw
      .replace(/:\s*undefined\b/g, ":null")
      .replace(/\[\s*undefined\b/g, "[null")
      .replace(/,\s*undefined\b/g, ",null");
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function detectPlatform(url) {
  if (!isHttpUrl(url)) return "unknown";
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (/(?:^|\.)(?:ies)?douyin\.com$/.test(host)) return "douyin";
    if (/(?:^|\.)(?:xiaohongshu|rednote)\.com$|(?:^|\.)xhslink\.(?:com|cn)$/.test(host)) return "xiaohongshu";
    if (/(?:^|\.)(?:kuaishou|kuaishouapp|gifshow|chenzhongtech)\.com$/.test(host)) return "kuaishou";
    if (/(?:^|\.)(?:x|twitter)\.com$/.test(host)) return "twitter";
    if (/(?:^|\.)bilibili\.com$|(?:^|\.)b23\.tv$/.test(host)) return "bilibili";
    if (/(?:^|\.)(?:youtube\.com|youtu\.be)$/.test(host)) return "youtube";
    if (/(?:^|\.)tiktok\.com$/.test(host)) return "tiktok";
    if (/(?:^|\.)weibo\.(?:com|cn)$/.test(host)) return "weibo";
    if (/(?:^|\.)pixiv\.net$/.test(host)) return "pixiv";
    if (/(?:^|\.)instagram\.com$/.test(host)) return "instagram";
    if (/(?:^|\.)reddit\.com$/.test(host)) return "reddit";
  } catch {
    // Ignore
  }
  return "generic";
}
