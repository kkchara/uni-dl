import { isHttpUrl, sanitizeFilename } from "./common.js";

// Injected in the page's MAIN world. Keep this function self-contained.
export function readBilibiliState(expectedUrl) {
  if (location.href !== expectedUrl || !window.__playinfo__) return null;
  const bvid = window.__INITIAL_STATE__?.bvid;
  if (bvid && !location.pathname.includes("/" + bvid)) return null;
  return { playinfo: JSON.parse(JSON.stringify(window.__playinfo__)) };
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
