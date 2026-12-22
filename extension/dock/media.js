// Manifest content scripts share one isolated world. Use one re-declarable
// namespace so an already open tab can also be initialized by executeScript.
var UniDLDock = {};

UniDLDock.media = (() => {
  function isHttpUrl(u) {
    return typeof u === "string" && /^https?:\/\//i.test(u.trim());
  }

  function toAbsHttp(raw, baseHref = location.href) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^(?:blob:|data:|javascript:|about:|mailto:)/i.test(trimmed)) return "";
    try {
      const abs = new URL(trimmed, baseHref).href;
      return isHttpUrl(abs) ? abs : "";
    } catch {
      return "";
    }
  }

  function bestFromSrcset(srcset, baseHref = location.href, activeUrl = "") {
    if (!srcset || typeof srcset !== "string") return "";
    let bestUrl = "";
    let bestScore = -1;
    let active = !activeUrl;
    // Commas inside CDN transforms and data URLs are part of the URL.
    const candidates = /([^\s,]\S*)/g;
    let match;
    while ((match = candidates.exec(srcset))) {
      const raw = match[1];
      let score = 1;
      if (!raw.endsWith(",")) {
        const comma = srcset.indexOf(",", candidates.lastIndex);
        const end = comma < 0 ? srcset.length : comma;
        const descriptor = srcset.slice(candidates.lastIndex, end).trim();
        candidates.lastIndex = end + 1;
        if (descriptor && !/^\d*\.?\d+(?:w|x)$/i.test(descriptor)) continue;
        if (descriptor) score = parseFloat(descriptor);
      }
      const u = toAbsHttp(raw.replace(/,+$/, ""), baseHref);
      if (!u) continue;
      if (u === activeUrl) active = true;
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = u;
      }
    }
    return active ? bestUrl : "";
  }

  function extractBgImageUrl(el, baseHref = location.href) {
    if (!el || el.nodeType !== 1) return "";
    try {
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\(["']?([^"')]+)["']?\)/i);
      if (!m) return "";
      if (/^data:image\//i.test(m[1])) return m[1];
      return toAbsHttp(m[1], baseHref);
    } catch {
      return "";
    }
  }

  function getRectWithOffset(el, ox = 0, oy = 0) {
    const r = el.getBoundingClientRect();
    return {
      left: r.left + ox,
      top: r.top + oy,
      width: r.width,
      height: r.height,
      right: r.right + ox,
      bottom: r.bottom + oy
    };
  }

  function findFirstHref(root, selectors, pattern, baseHref = location.href) {
    if (!root || !root.querySelectorAll) return "";
    for (const sel of selectors) {
      for (const a of root.querySelectorAll(sel)) {
        const u = toAbsHttp(a.getAttribute("href") || a.href, baseHref);
        if (u && (!pattern || pattern.test(u))) return u;
      }
    }
    return "";
  }

  function isSinglePostPage(url) {
    return (
      /\/(?:watch\?v=|shorts\/|video\/|note\/|slides\/|status\/|explore\/[\da-f]{24}|discovery\/item\/|short-video\/|p\/[\w-]+|reel\/[\w-]+|artworks\/\d+|bangumi\/play\/|comments\/)/i.test(
        url
      ) || /[?&](?:modal_id|aweme_id)=\d+/i.test(url)
    );
  }

  function directMediaSrc(el, baseHref = location.href) {
    if (!el || el.nodeType !== 1) return "";
    const direct = toAbsHttp(el.currentSrc, baseHref) || toAbsHttp(el.src, baseHref) || toAbsHttp(el.getAttribute("src"), baseHref);
    if (direct) return direct;
    for (const s of el.querySelectorAll("source[src]")) {
      const u = toAbsHttp(s.src, baseHref) || toAbsHttp(s.getAttribute("src"), baseHref);
      if (u) return u;
    }
    return "";
  }

  function pointInRect(r, x, y, pad = 4) {
    return r && r.width > 0 && r.height > 0 && x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  }

  function isGifUrl(url) {
    return /(?:\.gif|[?&]format=gif)(?:[?#&]|$)/i.test(url);
  }

  // Autoplay, loop and muted are common on ordinary videos as well. Require
  // an animation source or a semantic marker on this specific player.
  function isAnimationSource(url) {
    return isGifUrl(url) || /^https?:\/\/(?:video\.twimg\.com\/tweet_video\/|(?:media\d*|i)\.giphy\.com\/media\/|media\d*\.tenor\.com\/)/i.test(url) ||
      /\.gifv(?:[?#]|$)/i.test(url);
  }

  const ANIMATION_MARKER = '[data-testid="gifPlayer"], [data-media-type="animated_gif"], [data-type="gif" i], ' +
    '[aria-label~="GIF" i], [aria-label="动图"], [class~="gif" i], .gif-player, .giphy-gif, .gifv';

  function frameResult(video, rect, pageUrl) {
    return {
      rect, elRef: video, lazyCapture: "video-frame", badge: "视频画面",
      payload: { mode: "image", targetKind: "canvas", pageUrl, title: document.title }
    };
  }

  function singleGifResult(rect, url, pageUrl, elRef) {
    if (isGifUrl(url)) {
      return { rect, elRef, badge: "单个动图",
        payload: { mode: "image", targetKind: "direct-image", streamExt: "gif", url, pageUrl, title: document.title } };
    }
    return {
      rect, elRef, badge: "单个动图",
      payload: { mode: "image", targetKind: "gif-video", isGifHint: true, isSingleDirect: true,
                 url, pageUrl, title: document.title }
    };
  }

  function groupLabel(images, gifs) {
    const parts = [];
    if (images) parts.push(`${images} 张图`);
    if (gifs) parts.push(`${gifs} 个 GIF`);
    return parts.length ? "整组 · " + parts.join(" + ") : "";
  }

  return {
    isHttpUrl, toAbsHttp, bestFromSrcset, extractBgImageUrl, getRectWithOffset, findFirstHref,
    isSinglePostPage, directMediaSrc, pointInRect, isGifUrl, isAnimationSource, ANIMATION_MARKER,
    frameResult, singleGifResult, groupLabel
  };
})();
