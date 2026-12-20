/* Pure-JS Standalone Media Parser & Resolver for uni-dl extension.
 * Enables zero-backend downloads for direct media, images and animations,
 * Douyin, Xiaohongshu, Kuaishou, X/Twitter, Bilibili audio/durl, and
 * generic sniffed streams (MP4/WebM/M4A/MP3/HLS) inside Chrome/Edge.
 */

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

const PIXIV_ROOT = "https://www.pixiv.net/";

async function pixivAjax(id, suffix, fetchTextWithHeaders) {
  const result = await fetchTextWithHeaders(PIXIV_ROOT + "ajax/illust/" + id + suffix,
    { referer: PIXIV_ROOT + "artworks/" + id });
  let json;
  try { json = JSON.parse(result.text); } catch { /* login page or network error */ }
  if (result.status !== 200 || json?.error || !json?.body || typeof json.body !== "object") {
    throw new Error("无法读取 Pixiv 作品信息，请确认已登录且有权查看该作品");
  }
  return json.body;
}

function pixivId(url) {
  if (detectPlatform(url) !== "pixiv") return "";
  return new URL(url).pathname.match(/^\/(?:[\w-]+\/)?artworks\/(\d+)\/?$/i)?.[1] || "";
}

// Resolve before saving DOM pixels or handing the URL to either transport.
// A p0 preview can represent a static artwork or an animation. Other pages
// in a multi-page illustration are always individual images.
export async function resolvePixivImage(payload, fetchTextWithHeaders) {
  const { targetKind, url, pageUrl } = payload;
  const direct = targetKind === "direct-image";
  const canvas = targetKind === "canvas";
  let id;
  if (direct || canvas) {
    if (detectPlatform(pageUrl) !== "pixiv" || !/^\d+$/.test(payload.pixivId || "")) return payload;
    id = payload.pixivId;
    if (direct && !payload.pixivUgoira && !/_p0[_.]/i.test(url)) return payload;
  } else if (targetKind === "page" || targetKind === "permalink") {
    id = pixivId(url || pageUrl);
  }
  if (!id) return payload;

  const artwork = PIXIV_ROOT + "artworks/" + id;
  if (!canvas && !payload.pixivUgoira) {
    const work = await pixivAjax(id, "", fetchTextWithHeaders);
    const type = String(work.illustType);
    if ((work.id != null && String(work.id) !== id) || !["0", "1", "2"].includes(type)) {
      throw new Error("无法确认 Pixiv 作品类型，请刷新页面后重试");
    }
    if (type !== "2") return payload;
  }
  return { mode: "image", targetKind: "ugoira", url: artwork, pageUrl: artwork, title: id + "_ugoira" };
}

export async function extractPixivUgoira(url, fetchTextWithHeaders) {
  const id = pixivId(url);
  if (!id) throw new Error("无法识别 Pixiv 作品编号");
  const meta = await pixivAjax(id, "/ugoira_meta", fetchTextWithHeaders);
  const archive = [meta.originalSrc, meta.src].find(value => {
    if (!isHttpUrl(value)) return false;
    try {
      const u = new URL(value);
      return u.protocol === "https:" && !u.username && !u.password &&
        /\.pximg\.net$/i.test(u.hostname) && /\.zip$/i.test(u.pathname);
    } catch { return false; }
  });
  if (!archive || !Array.isArray(meta.frames) || meta.frames.length < 2 || meta.frames.length > 2000) {
    throw new Error("Pixiv 动图缺少有效的帧包或帧信息");
  }
  return { kind: "ugoira", url: archive, referer: PIXIV_ROOT, frames: meta.frames };
}

function extractDouyinId(url) {
  const m =
    url.match(/\/(?:share\/)?(?:video|note|slides)\/(\d{15,22})/) ||
    url.match(/[?&](?:modal_id|aweme_id)=(\d{15,22})/);
  return m ? m[1] : "";
}

export function parseDouyinRouterData(htmlText, awemeId) {
  const data = extractJsonAssignment(htmlText, /window\._ROUTER_DATA\s*=/);
  const loader = data?.loaderData;
  if (!loader || typeof loader !== "object") return null;
  const items = [];
  for (const val of Object.values(loader)) {
    const list = val?.videoInfoRes?.item_list;
    if (Array.isArray(list)) items.push(...list);
  }
  if (awemeId) return items.find(x => x && String(x.aweme_id) === String(awemeId)) || null;
  return items.length === 1 ? items[0] : null;
}

export async function extractDouyinStandalone(url, mode, helpers) {
  let awemeId = extractDouyinId(url);
  let html = "";
  const mobileHeaders = { "user-agent": MOBILE_UA, referer: "https://www.douyin.com/" };

  if (!awemeId) {
    const res = await helpers.fetchTextWithHeaders(url, mobileHeaders);
    awemeId = extractDouyinId(res.finalUrl);
    html = res.text;
    if (!awemeId) throw new Error("未能从抖音短链解析作品 ID");
  }

  let item = html ? parseDouyinRouterData(html, awemeId) : null;
  if (!item) {
    const shareUrl = `https://www.iesdouyin.com/share/video/${awemeId}/`;
    for (let attempt = 0; attempt < 2 && !item; attempt++) {
      const res = await helpers.fetchTextWithHeaders(shareUrl, mobileHeaders);
      if (res.text.slice(0, 3000).includes("验证码中间页")) {
        throw new Error("抖音触发了人机验证，请稍后重试或启动本机 udl 后台");
      }
      item = parseDouyinRouterData(res.text, awemeId);
    }
  }
  if (!item) {
    throw new Error("抖音分享页未返回作品数据（可能为私密作品或需在详情页播放后重试）");
  }

  const title = sanitizeFilename(item.desc || `douyin_${awemeId}`, 64, `douyin_${awemeId}`);
  const images = Array.isArray(item.images) ? item.images : [];
  const musicUrls = (item.music?.play_url?.url_list || []).filter(isHttpUrl);

  // Image gallery note
  if (images.length > 0) {
    if (mode === "audio") {
      if (musicUrls.length) {
        return {
          title,
          platform: "douyin",
          items: [{ url: musicUrls[0], ext: musicUrls[0].includes(".mp3") ? "mp3" : "m4a", kind: "audio", referer: "https://www.douyin.com/" }]
        };
      }
      const liveUrl = images
        .map((img) => img?.video?.play_addr?.url_list?.[0])
        .find(isHttpUrl);
      if (liveUrl) {
        return {
          title,
          platform: "douyin",
          items: [{ url: liveUrl.replace("/playwm/", "/play/"), ext: "mp4", kind: "video", extractAudio: true, referer: "https://www.douyin.com/" }]
        };
      }
      throw new Error("该抖音图文作品没有可提取的背景音乐");
    }

    const out = [];
    for (const img of images) {
      const urls = (img?.url_list || []).filter(isHttpUrl);
      const pick = urls.filter((u) => guessExtFromUrl(u, "") === "jpg").at(-1) || urls.at(-1);
      if (pick) out.push({ url: pick, ext: guessExtFromUrl(pick, "jpg"), kind: "image", referer: "https://www.douyin.com/" });
      const live = img?.video?.play_addr?.url_list?.find(isHttpUrl);
      if (mode === "image" && live) {
        out.push({ url: live.replace("/playwm/", "/play/"), kind: "video", convertToGif: true, referer: "https://www.douyin.com/" });
      }
    }
    if (out.length) return { title, platform: "douyin", items: out };
  }

  // Video post
  const playAddr = item.video?.play_addr || {};
  const uri = playAddr.uri;
  let videoUrl = "";
  if (uri) {
    const ratio = mode === "audio" ? "540p" : "1080p";
    videoUrl = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=${ratio}&line=0`;
  } else {
    const raw = (playAddr.url_list || []).find(isHttpUrl);
    if (raw) videoUrl = raw.replace("/playwm/", "/play/");
  }

  if (mode === "image" && !videoUrl) {
    const cover = (item.video?.origin_cover?.url_list || item.video?.cover?.url_list || []).find(isHttpUrl);
    if (cover) {
      return {
        title,
        platform: "douyin",
        items: [{ url: cover, ext: guessExtFromUrl(cover, "jpg"), kind: "image", referer: "https://www.douyin.com/" }]
      };
    }
  }

  if (!videoUrl) {
    if (mode === "audio" && musicUrls.length) {
      return {
        title,
        platform: "douyin",
        items: [{ url: musicUrls[0], ext: musicUrls[0].includes(".mp3") ? "mp3" : "m4a", kind: "audio", referer: "https://www.douyin.com/" }]
      };
    }
    throw new Error("未在抖音作品中找到可用视频流");
  }

  return {
    title,
    platform: "douyin",
    items: [
      {
        url: videoUrl,
        ext: "mp4",
        kind: "video",
        extractAudio: mode === "audio",
        fallbackAudioUrl: mode === "audio" ? musicUrls[0] || "" : "",
        referer: "https://www.douyin.com/",
        userAgent: MOBILE_UA
      }
    ]
  };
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

export async function extractKuaishouStandalone(url, mode, liveState, helpers) {
  let targetUrl = url;
  if (!/\/(?:short-video|photo)\/\w+|[?&]photoId=\w+/.test(targetUrl)) {
    const r = await helpers.fetchTextWithHeaders(targetUrl, { referer: "https://www.kuaishou.com/" });
    targetUrl = r.finalUrl;
  }
  const m = targetUrl.match(/\/(?:short-video|photo)\/(\w+)|[?&]photoId=(\w+)/);
  const photoId = m ? m[1] || m[2] : "";
  if (!photoId) throw new Error("未能识别快手作品 ID");

  const checkApollo = (state) => {
    const client = state?.defaultClient;
    if (!client || typeof client !== "object") return null;
    return Object.entries(client).find(([k, v]) => k.startsWith("VisionVideoDetailPhoto:") &&
      v && typeof v === "object" && String(v.photoId || k.split(":")[1]) === photoId)?.[1] || null;
  };

  let photo = liveState ? checkApollo(liveState) : null;
  if (!photo) {
    try {
      const r = await helpers.fetchTextWithHeaders(`https://www.kuaishou.com/short-video/${photoId}`, {
        referer: "https://www.kuaishou.com/"
      });
      photo = checkApollo(extractJsonAssignment(r.text, /window\.__APOLLO_STATE__\s*=/));
    } catch {
      // Fall through to mobile
    }
  }

  if (photo && (mode !== "image" || !photo.atlas)) {
    let bestUrl = "";
    let bestScore = -1;
    const resJson = photo.videoResource?.json || {};
    for (const codec of ["h264", "hevc"]) {
      for (const adapt of resJson[codec]?.adaptationSet || []) {
        for (const rep of adapt?.representation || []) {
          if (!isHttpUrl(rep?.url)) continue;
          const score = Math.min(Number(rep.width || 0), Number(rep.height || 0)) * 1e7 + Number(rep.avgBitrate || 0);
          if (score > bestScore) {
            bestScore = score;
            bestUrl = rep.url;
          }
        }
      }
    }
    bestUrl = bestUrl || photo.photoUrl || photo.photoH265Url || "";
    if (isHttpUrl(bestUrl)) {
      return {
        title: sanitizeFilename(photo.caption || `kuaishou_${photoId}`, 64, `kuaishou_${photoId}`),
        platform: "kuaishou",
        items: [{ url: bestUrl, ext: "mp4", kind: "video", extractAudio: mode === "audio", referer: "https://www.kuaishou.com/" }]
      };
    }
  }

  // Mobile fallback (videos + atlas image galleries)
  const mob = await helpers.fetchTextWithHeaders(`https://m.gifshow.com/fw/photo/${photoId}`, {
    "user-agent": ANDROID_UA,
    referer: "https://m.gifshow.com/"
  });
  const initState = extractJsonAssignment(mob.text, /window\.INIT_STATE\s*=/);
  let mphoto = null;
  if (initState) {
    for (const val of Object.values(initState)) {
      if (String(val?.photo?.photoId) === photoId) {
        mphoto = val.photo;
        break;
      }
    }
  }
  if (!mphoto) throw new Error("快手页面未返回媒体数据");

  const title = sanitizeFilename(mphoto.caption || `kuaishou_${photoId}`, 64, `kuaishou_${photoId}`);
  const atlas = mphoto.ext_params?.atlas || mphoto.extParams?.atlas || mphoto.atlas;
  if (atlas && Array.isArray(atlas.list) && atlas.list.length) {
    const cdn = (atlas.cdn || atlas.cdnList?.[0]?.cdn || "p2.a.yximgs.com").replace(/^\/+|\/+$/g, "");
    if (mode === "audio") {
      if (typeof atlas.music === "string" && atlas.music) {
        const murl = atlas.music.startsWith("http") ? atlas.music : `https://${cdn}/${atlas.music.replace(/^\/+/, "")}`;
        return {
          title,
          platform: "kuaishou",
          items: [{ url: murl, ext: guessExtFromUrl(murl, "mp3"), kind: "audio", referer: "https://m.gifshow.com/" }]
        };
      }
      throw new Error("该快手图集没有背景音乐");
    }
    const items = atlas.list
      .filter((p) => typeof p === "string" && p)
      .map((p) => {
        const u = p.startsWith("http") ? p : `https://${cdn}/${p.replace(/^\/+/, "")}`;
        return { url: u, ext: guessExtFromUrl(u, "jpg"), kind: "image", referer: "https://m.gifshow.com/" };
      });
    if (items.length) return { title, platform: "kuaishou", items };
  }

  let bestUrl = "";
  let bestScore = -1;
  for (const adapt of mphoto.manifest?.adaptationSet || []) {
    for (const rep of adapt?.representation || []) {
      if (!isHttpUrl(rep?.url)) continue;
      const score = Math.min(Number(rep.width || 0), Number(rep.height || 0)) * 1e7 + Number(rep.avgBitrate || 0);
      if (score > bestScore) {
        bestScore = score;
        bestUrl = rep.url;
      }
    }
  }
  if (!bestUrl) bestUrl = mphoto.mainMvUrls?.[0]?.url || "";
  if (!isHttpUrl(bestUrl)) throw new Error("未在快手作品中找到可用视频或图集");
  return {
    title,
    platform: "kuaishou",
    items: [{ url: bestUrl, ext: "mp4", kind: "video", extractAudio: mode === "audio", referer: "https://m.gifshow.com/" }]
  };
}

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

export async function extractBilibiliStandalone(url, mode, liveState, titleHint) {
  const playinfo = liveState?.playinfo || null;
  const title = sanitizeFilename(titleHint || "bilibili_video", 64, "bilibili_video");
  const ref = "https://www.bilibili.com/";

  if (playinfo?.data) {
    const d = playinfo.data;
    if (mode === "audio") {
      const audios = [
        ...(d.dash?.audio || []),
        ...(d.dash?.flac?.audio ? [d.dash.flac.audio] : []),
        ...(d.dash?.dolby?.audio || [])
      ].filter((a) => isHttpUrl(a?.baseUrl || a?.base_url));
      audios.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
      if (audios.length) {
        const best = audios[0];
        const aurl = best.baseUrl || best.base_url;
        return {
          title,
          platform: "bilibili",
          items: [{ url: aurl, ext: "m4a", kind: "audio", referer: ref }]
        };
      }
    }
    if (Array.isArray(d.durl) && d.durl.length && isHttpUrl(d.durl[0]?.url)) {
      return {
        title,
        platform: "bilibili",
        items: [{ url: d.durl[0].url, ext: "mp4", kind: "video", extractAudio: mode === "audio", referer: ref }]
      };
    }
    if (Array.isArray(d.dash?.video) && d.dash.video.length) {
      throw new Error("B 站高清视频采用音画分离 DASH 流：独立模式可直接拖动「音频」下载纯音轨，完整混流视频请运行本机 udl 后台自动加速");
    }
  }

  throw new Error("独立模式暂未读取到 B 站直链流（请先打开视频详情页，或运行本机 udl 后台解锁 1080P/4K 自动混流）");
}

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
