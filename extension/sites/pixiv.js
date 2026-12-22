import { detectPlatform, isHttpUrl } from "./common.js";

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
