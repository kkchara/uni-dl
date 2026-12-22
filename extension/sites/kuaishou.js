import { ANDROID_UA, extractJsonAssignment, guessExtFromUrl, isHttpUrl, sanitizeFilename } from "./common.js";

// Injected in the page's MAIN world. Keep this function self-contained.
export function readKuaishouState(expectedUrl) {
  if (location.href !== expectedUrl || !window.__APOLLO_STATE__) return null;
  return JSON.parse(JSON.stringify(window.__APOLLO_STATE__));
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
