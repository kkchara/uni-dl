import { MOBILE_UA, extractJsonAssignment, guessExtFromUrl, isHttpUrl, sanitizeFilename } from "./common.js";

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
