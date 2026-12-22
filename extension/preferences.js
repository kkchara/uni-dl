// Shared worker-side policy. Site overrides are scoped to the page's exact host.
export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

export function publicPage(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return "";
    const video = u.searchParams.get("v");
    u.hash = u.search = "";
    if (/(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === "/watch" && /^[\w-]{6,32}$/.test(video || "")) {
      u.searchParams.set("v", video);
    }
    return u.href;
  } catch { return ""; }
}

export function siteSettings(settings, page, mode, once = {}) {
  const host = hostOf(page);
  const rule = settings.siteRules?.[host] || {};
  const format = once.format ?? rule[mode + "Format"] ?? "";
  return {
    ...settings, host, rule,
    captureFiles: rule.captureFiles ?? settings.captureFiles,
    sendCookies: settings.sendCookies && rule.cookies !== false,
    filenameTemplate: rule.filenameTemplate || settings.filenameTemplate,
    folderTemplate: rule.folderTemplate || "",
    outputFormat: format, outputDir: once.outputDir || rule.outputDir || "",
    subdir: rule.subdir || "", saveAs: !!once.saveAs,
    quality: mode === "video" ? once.quality || rule.quality : ""
  };
}

export function validateRule(rule) {
  const clean = {};
  for (const key of ["filenameTemplate", "folderTemplate"]) {
    if (!rule[key]?.trim()) continue;
    const error = globalThis.UniDLFilename.validate(rule[key]);
    if (error) throw new Error(error);
    clean[key] = rule[key].trim();
  }
  for (const key of ["cookies", "sniff", "captureFiles"]) {
    if (typeof rule[key] === "boolean") clean[key] = rule[key];
  }
  for (const key of ["subdir", "outputDir", "quality", "audioFormat", "videoFormat", "imageFormat"]) {
    if (typeof rule[key] === "string" && rule[key].trim()) clean[key] = rule[key].trim();
  }
  if (clean.subdir && /(^|[\\/])\.{1,2}([\\/]|$)|^[\\/]|[<>:"|?*]/.test(clean.subdir)) {
    throw new Error("浏览器目录请填写下载文件夹下的相对路径");
  }
  if (clean.outputDir && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(clean.outputDir)) {
    throw new Error("本机目录请使用绝对路径");
  }
  return clean;
}

// Canonicalize public post IDs. Preserve opaque queries on unrelated CDNs,
// where different search parameters may denote completely different media.
function identity(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    const host = u.hostname.replace(/^(www|m)\./, "");
    const p = u.pathname;
    let m;
    if (/^(x|twitter)\.com$/.test(host) && (m = p.match(/\/status\/(\d+)(\/(?:video|photo)\/\d+)?/))) return "x" + m[0];
    if (host === "youtube.com" || host === "youtu.be") {
      const id = u.searchParams.get("v") || p.match(/^\/(?:shorts\/|embed\/)?([\w-]{11})$/)?.[1];
      if (id) return "yt/" + id;
    }
    if (host === "bilibili.com" && (m = p.match(/\/video\/(\w+)/))) return m[1] + "/" + (u.searchParams.get("p") || 1);
    if (["douyin.com", "pixiv.net", "xiaohongshu.com"].includes(host) &&
        (m = p.match(/\/(?:video|artworks|explore|item)\/([\w-]+)/))) return host + m[0];
    if (host === "pbs.twimg.com" && p.startsWith("/media/")) return host + p;
    return u.href;
  } catch { return ""; }
}

export function describeMedia(payload) {
  const url = payload.url || payload.pageUrl || "";
  const id = identity(url);
  const metadata = {};
  const author = url.match(/(?:twitter|x)\.com\/([\w]+)\/status\//i)?.[1];
  if (author) metadata.author = metadata.author_id = author;
  const post = id.match(/\/(?:status|artworks|video|explore|item)\/([\w-]+)/)?.[1]
    || id.match(/^yt\/([\w-]+)/)?.[1] || id.match(/^BV\w+/)?.[0];
  if (post) metadata.post_id = post;
  for (const [key, value] of Object.entries(payload.metadata || {})) {
    if (value && !String(value).includes("://")) metadata[key] = String(value).slice(0, 100);
  }
  return metadata;
}

export async function mediaKey(payload, settings) {
  const { targetKind, url, mediaContext: ctx } = payload;
  const canonical = identity(url);
  const knownPost = canonical && !canonical.includes("://");
  if (!/^https?:\/\//i.test(url) || payload.regionCount || payload.videoFrame ||
      ["canvas", "data-url", "svg", "video-frame", "gallery-urls"].includes(targetKind) ||
      (targetKind === "page" && !knownPost && !ctx?.mediaId && (!ctx?.player || ctx.otherPlayers))) return "";
  const tuple = [canonical, payload.mode || "video", ctx?.mediaId || "", payload.mediaIndex || "",
    settings.outputFormat, settings.quality || payload.quality || "", settings.outputDir, settings.subdir];
  const bytes = new TextEncoder().encode(JSON.stringify(tuple));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
}

// Each worker owns a small cache. Coalesce explicit reads too, but only
// automatic UI polls may reuse a completed result.
export function sharedRead(read, ttl = 650) {
  const entries = new Map();
  return (key, passive, ...args) => {
    const prior = entries.get(key);
    if (prior && (prior.pending || (passive && prior.until > Date.now()))) return prior.promise;
    if (entries.size > 8) entries.clear();
    const item = { pending: true };
    item.promise = read(...args).then(value => {
      item.until = Date.now() + ttl;
      item.pending = false;
      return value;
    }, error => { entries.delete(key); throw error; });
    entries.set(key, item);
    return item.promise;
  };
}
