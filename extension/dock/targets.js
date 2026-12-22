// Hit testing and capture are shared by single drops and region selection.
// Only prepareDrop may read pixels or consult the background worker.
UniDLDock.createTargets = function (getHost, sendMsg) {
  const { twitter, pixiv } = UniDLDock;
  const {
    resolveSocialCard, isPostLink, isVideoCard, overlayImage, PLAYER_SELECTOR, GALLERY_SELECTOR, VIDEO_SLOT, PHOTO_SLOT
  } = UniDLDock.cards;
  const {
    isHttpUrl, toAbsHttp, bestFromSrcset, extractBgImageUrl, getRectWithOffset, isSinglePostPage,
    directMediaSrc, pointInRect, isGifUrl, isAnimationSource, ANIMATION_MARKER,
    frameResult, singleGifResult, groupLabel
  } = UniDLDock.media;

  function serializeSvg(svgEl) {
    const clone = svgEl.cloneNode(true);
    if (!clone.getAttribute("xmlns")) {
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    if (!clone.getAttribute("viewBox")) {
      const rect = svgEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        clone.setAttribute("width", String(Math.round(rect.width)));
        clone.setAttribute("height", String(Math.round(rect.height)));
      }
    }
    return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
  }

  // Reading original bytes preserves animated GIF / WebP / APNG frames. Do
  // not draw an <img> to canvas: browsers would silently flatten it to PNG.
  async function blobImageDataUrl(src) {
    if (!/^blob:/i.test(src)) throw new Error("图片源已切换，请重新拖动");
    const response = await fetch(src);
    if (!response.ok) throw new Error("该 Blob 图片已失效，请刷新页面后重试");
    const blob = await response.blob();
    let type = blob.type.split(";")[0].trim();
    // Object URLs made from a plain ArrayBuffer often omit the MIME type.
    if (!type || type === "application/octet-stream") {
      const head = String.fromCharCode(...new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
      if (/^GIF8[79]a/.test(head)) type = "image/gif";
      else if (head.startsWith("\x89PNG\r\n\x1a\n")) type = "image/png";
      else if (head.startsWith("\xff\xd8\xff")) type = "image/jpeg";
      else if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") type = "image/webp";
    }
    if (!/^image\/(?:png|apng|jpe?g|webp|gif|avif|svg\+xml|bmp)$/i.test(type)) {
      throw new Error("无法确认图片原始格式，请打开原图后重试");
    }
    const original = blob.slice(0, blob.size, type === "image/apng" ? "image/png" : type);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("未能读取 Blob 图片"));
      reader.readAsDataURL(original);
    });
  }

  function captureVideoFrame(video) {
    if (!video || video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) {
      throw new Error("当前画面还没加载，请播放视频后再截取");
    }
    if (video.mediaKeys) throw new Error("该视频受保护，无法截取画面");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("当前页面无法创建画布");
      ctx.drawImage(video, 0, 0);
      // Preserve SecurityError so that only a tainted canvas triggers the
      // cross-origin frame decoder, never an unrelated page or sniffed stream.
      const png = canvas.toDataURL("image/png");
      if (!png.startsWith("data:image/png;base64,")) throw new Error("未能导出当前画面");
      return png;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  const ACTION_NAME = /(?:^|[-_ ])(?:unlike|likes?|liked|dislike|digg|replies|reply|comments?|repost|retweet|share|bookmark|favorite|favourite|collect|follow|unfollow|subscribe|vote|upvote|downvote|donate|report|more-actions)(?:$| |[-_](?:btn|button|icon|action|count|control|trigger)(?:$|[-_ ]))/i;
  const ACTION_LABEL = /^(?:赞|点赞|取消赞|取消点赞|点踩|评论|回复|转发|分享|收藏|关注|投币|举报|like|unlike|share|reply|follow|repost|comment|bookmark)(?:按钮)?(?:\s*[\d.,万k]+)?$/i;

  // Inspect the topmost target before looking through a transparent media shield.
  // A like icon may be inside a tweet AND directly over the playing video.
  function isUnrelatedControl(start, gifRect) {
    if (start.closest(
      'input, textarea, select, option, label, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="slider"], [role="switch"], [role="checkbox"], [role="menuitem"], [role="tab"], [role="toolbar"]'
    )) return true;
    const control = start.closest('button, [role="button"], [aria-pressed]');
    // Plain divs can be action buttons. Match local control names, not arbitrary
    // words in a post title or a distant ancestor such as ".follow-feed".
    let depth = 0;
    for (let el = start; el && !el.matches("article, [role=article], main, body, html"); el = el.parentElement) {
      if (depth++ >= 4 && !control) break;
      const hint = ["id", "class", "data-testid", "data-e2e"]
        .map((key) => el.getAttribute(key) || "").join(" ").replace(/([a-z])([A-Z])/g, "$1-$2");
      const label = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
      if (ACTION_NAME.test(hint)) return true;
      if (el.matches("video, audio, picture, canvas, img")) continue;
      if (ACTION_LABEL.test(label)) return true;
      if (el === start && !el.childElementCount && ACTION_LABEL.test(el.textContent.trim())) return true;
      if (el === control) {
        // Some players put a transparent role=button layer over a GIF, often without
        // a play label or a video descendant. Only exempt the media surface.
        if (gifRect) {
          const bounds = el.getBoundingClientRect();
          if (/(?:\bgif\b|\bplay\b|\bpause\b|播放|暂停)/i.test(hint + " " + label) ||
              (bounds.width >= gifRect.width * 0.8 && bounds.height >= gifRect.height * 0.8)) {
            continue;
          }
        }
        // A thumbnail wrapped in a button or a player's central play overlay
        // still refers to the media. Other buttons are never drop targets.
        const play = /(?:^|[^a-z])play(?:[^a-z]|$)|播放/i.test(hint + " " + label) && el.closest(PLAYER_SELECTOR);
        const media = el.querySelector("video, audio, img, canvas")?.getBoundingClientRect();
        return !play && !(media?.width >= 48 && media.height >= 36);
      }
      if (el.matches(PLAYER_SELECTOR)) break;
    }
    return false;
  }

  function dropLink(anchor, baseHref, mode, ox, oy) {
    const raw = anchor.getAttribute("href")?.trim();
    if (!raw || raw.startsWith("#")) return null;
    const href = toAbsHttp(raw, baseHref);
    if (!href) return null;
    const url = new URL(href);
    const { hostname, pathname, searchParams } = url;
    const type = (anchor.getAttribute("type") || "").toLowerCase();
    const image = /\.(?:jpe?g|png|gif|webp|avif|bmp|heic|svg)$/i.test(pathname) || type.startsWith("image/")
      || /^(?:jpe?g|png|gif|webp|avif)$/i.test(searchParams.get("format"));
    const video = /\.(?:mp4|webm|m4v|mov|flv|mkv|avi|m3u8|mpd|gifv)$/i.test(pathname) || type.startsWith("video/");
    const audio = /\.(?:aac|mp3|m4a|opus|ogg|wav|flac)$/i.test(pathname) || type.startsWith("audio/");
    const post = isPostLink(url);
    if ((image && mode !== "image") || (audio && mode !== "audio") || !(image || video || audio || post)) return null;
    if (mode === "image" && video && !image) {
      // A bare video link has no displayed frame. Links around real players
      // are resolved from the player itself by inspectImageTarget.
      return isAnimationSource(href) ? singleGifResult(getRectWithOffset(anchor, ox, oy), href, baseHref) : null;
    }
    const targetKind = image ? "direct-image" : video || audio ? "media-url" : "permalink";
    return {
      rect: getRectWithOffset(anchor, ox, oy),
      badge: "媒体链接 · " + hostname,
      audioLink: audio,
      payload: { mode, targetKind, url: href, pageUrl: baseHref, title: anchor.textContent?.trim() || document.title }
    };
  }

  function frameDocument(frame) {
    try { return frame.contentDocument; }
    catch { return null; }
  }

  function collectHitStack(x, y) {
    const host = getHost();
    let doc = document, ox = 0, oy = 0;
    let stack = [];
    // Hit-test in each frame's viewport, including its border at every level.
    while (true) {
      try {
        stack = doc.elementsFromPoint(x - ox, y - oy).filter(el => el !== host && !host?.contains(el));
      } catch {
        stack = [];
      }
      const top = stack[0];
      if (top?.tagName !== "IFRAME") break;
      const inner = frameDocument(top);
      if (!inner) break;
      const rect = top.getBoundingClientRect();
      ox += rect.left + top.clientLeft;
      oy += rect.top + top.clientTop;
      doc = inner;
    }
    return { stack, doc, loc: doc === document ? location : doc.location, ox, oy };
  }

  // Never search the parent post, background or a sibling player behind an
  // inaccessible frame. A known embed URL is usable for audio/video only.
  function embeddedTarget(iframe, doc, loc, ox, oy, mode) {
    const rect = getRectWithOffset(iframe, ox, oy);
    if (mode === "image") {
      return { rect, badge: "无法读取嵌入画面", blocked: "请打开原视频页，播放后再截帧" };
    }
    const src = toAbsHttp(iframe.src, loc.href);
    if (src && (isSinglePostPage(src) || /\/(?:embed|player|videoembed)\/|\/player\.html|^https?:\/\/player\./i.test(src)
        || /\.(?:mp4|webm|m4v|m3u8|mp3|m4a)(?:[?#]|$)/i.test(src))) {
      const label = mode === "audio" ? "音频" : "视频";
      return {
        rect, badge: "嵌入" + label + " · " + new URL(src).hostname,
        payload: { mode, targetKind: "permalink", url: src, pageUrl: loc.href, title: iframe.title || doc.title,
                   mediaContext: { frame: true, documentUrl: src, topUrl: location.href } }
      };
    }
    return { rect, badge: "未识别嵌入媒体", blocked: "请打开原播放页，或展开工具条手动选择媒体流" };
  }

  function preferredImage(img, baseHref) {
    const shown = img.currentSrc || img.src;
    const original = [img.closest("a[href]")?.getAttribute("href"), img.dataset.original,
      img.dataset.full, img.dataset.largeImage, img.dataset.largeFile]
      .map(value => toAbsHttp(value, baseHref))
      .find(url => /\.(?:jpe?g|png|webp|gif|avif|apng|bmp|svg)(?:[?#]|$)/i.test(url));
    const gif = [original, shown, img.src].find(url => url && isGifUrl(url));
    if (gif || original) return gif || original;
    // Keep the browser's chosen crop and codec for art-directed pictures.
    for (const source of img.closest("picture")?.querySelectorAll("source[srcset]") || []) {
      const best = bestFromSrcset(source.srcset, baseHref, img.currentSrc);
      if (img.currentSrc && best) return best;
    }
    return bestFromSrcset(img.srcset || img.dataset.srcset, baseHref) || toAbsHttp(shown, baseHref);
  }

  function buildSingleImageResult(imgEl, ox, oy, baseHref) {
    const r = getRectWithOffset(imgEl, ox, oy);
    const rawSrc = imgEl.currentSrc || imgEl.src || "";
    const httpUrl = preferredImage(imgEl, baseHref);
    if (!httpUrl && /^data:image\//i.test(rawSrc)) {
      return {
        rect: r,
        badge: "内嵌图片",
        elRef: imgEl,
        payload: { mode: "image", targetKind: "data-url", dataUrl: rawSrc, pageUrl: baseHref, title: imgEl.alt || document.title }
      };
    }
    if (httpUrl) {
      return {
        rect: r,
        badge: "单张图片",
        elRef: imgEl,
        payload: { mode: "image", targetKind: "direct-image", url: httpUrl, pageUrl: baseHref, title: imgEl.alt || document.title }
      };
    }
    if (/^blob:/i.test(rawSrc)) {
      return {
        rect: r,
        badge: "Blob 图片",
        elRef: imgEl,
        lazyCapture: "img-blob",
        payload: { mode: "image", targetKind: "data-url", pageUrl: baseHref, title: imgEl.alt || document.title }
      };
    }
    return null;
  }

  function buildSingleGifVideoResult(videoEl, ox, oy, baseHref) {
    const r = getRectWithOffset(videoEl, ox, oy);
    const direct = twitter.tweetGifFromPoster(videoEl.poster || videoEl.getAttribute("poster")) ||
      directMediaSrc(videoEl, baseHref);
    if (isAnimationSource(direct) || videoEl.closest(ANIMATION_MARKER)) {
      if (!direct) return { ...singleGifResult(r, "", baseHref, videoEl), unavailableAnimation: true };
      return singleGifResult(r, direct, baseHref, videoEl);
    }
    return frameResult(videoEl, r, baseHref);
  }

  function findPointHitMediaInside(root, x, y, ox, oy, baseHref) {
    if (!root || !root.querySelectorAll) return null;
    // A transparent overlay may be a sibling of the actual video or image.
    const videos = Array.from(root.querySelectorAll("video"));
    for (const v of videos) {
      const r = getRectWithOffset(v, ox, oy);
      if (r.width >= 36 && r.height >= 36 && pointInRect(r, x, y, 0)) {
        return buildSingleGifVideoResult(v, ox, oy, baseHref);
      }
    }
    const imgs = Array.from(root.querySelectorAll("img"));
    for (const im of imgs) {
      const r = getRectWithOffset(im, ox, oy);
      if (r.width >= 36 && r.height >= 36 && pointInRect(r, x, y, 0)) {
        const res = buildSingleImageResult(im, ox, oy, baseHref);
        if (res) return res;
      }
    }
    return null;
  }

  function inspectImageTarget(stack, loc, ox, oy, x, y, link = null) {
    // Region selection enumerates the image itself, not its enclosing link.
    // Prefer an explicitly linked animation to a static poster.
    if (!link && stack[0]?.matches("img, picture")) {
      const anchor = stack[0].closest("a[href]");
      if (anchor) link = dropLink(anchor, loc.href, "image", ox, oy);
    }
    const hit = inspectImageMedia(stack, loc, ox, oy, x, y, link);
    return pixiv.identifyImage(hit, loc);
  }

  function inspectImageMedia(stack, loc, ox, oy, x, y, link) {
    const baseHref = loc.href;
    const start = stack[0] || null;
    if (link && (link.payload.targetKind === "gif-video" || isGifUrl(link.payload.url))) return link;

    // Check individual media slots before considering a whole gallery.
    if (start && start.closest) {
      const videoSlot = start.closest(VIDEO_SLOT);
      if (videoSlot) {
        const v = Array.from(videoSlot.querySelectorAll("video"))
          .find(el => pointInRect(getRectWithOffset(el, ox, oy), x, y, 0));
        if (v) return buildSingleGifVideoResult(v, ox, oy, baseHref);
      }
      const photoSlot = start.closest(PHOTO_SLOT);
      if (photoSlot) {
        const hit = findPointHitMediaInside(photoSlot, x, y, ox, oy, baseHref);
        if (hit) return hit;
        const singleImg = photoSlot.querySelector("img");
        if (singleImg) {
          const res = buildSingleImageResult(singleImg, ox, oy, baseHref);
          if (res) return res;
        }
        // X/Twitter photo slots also place background-image on an inner div
        for (const d of photoSlot.querySelectorAll("div[style*='background-image']")) {
          const bg = extractBgImageUrl(d, baseHref);
          if (bg) {
            return {
              rect: getRectWithOffset(photoSlot, ox, oy),
              badge: "单张图片",
              payload: { mode: "image", targetKind: "direct-image", url: bg, pageUrl: baseHref, title: document.title }
            };
          }
        }
      }
      const overlay = overlayImage(start);
      if (overlay) {
        const res = buildSingleImageResult(overlay, ox, oy, baseHref);
        if (res) return res;
      }
    }

    // 1. Direct media hits in hit stack (skip tiny overlay UI <svg> icons if a real video/image sits underneath)
    const hasUnderlyingMedia = stack.some(
      (e) =>
        e &&
        e.nodeType === 1 &&
        (e.tagName === "VIDEO" ||
          (e.tagName === "IMG" && (e.naturalWidth || e.getBoundingClientRect().width) >= 48))
    );

    for (const el of stack) {
      if (!el || el.nodeType !== 1 || el.tagName === "HTML" || el.tagName === "BODY") continue;

      if (el.tagName === "IMG") {
        const res = buildSingleImageResult(el, ox, oy, baseHref);
        if (res) return res;
      }

      if (el.tagName === "PICTURE") {
        const img = el.querySelector("img");
        const hit = img && buildSingleImageResult(img, ox, oy, baseHref);
        if (hit) return hit;
      }

      if (el.tagName === "VIDEO") {
        return buildSingleGifVideoResult(el, ox, oy, baseHref);
      }

      if (el.tagName === "CANVAS") {
        const r = el.getBoundingClientRect();
        if (r.width >= 24 && r.height >= 24) {
          return {
            rect: getRectWithOffset(el, ox, oy),
            badge: "Canvas 画布",
            elRef: el,
            lazyCapture: "canvas",
            payload: { mode: "image", targetKind: "canvas", pageUrl: baseHref, title: document.title }
          };
        }
      }

      if (el.tagName.toLowerCase() === "svg" || (el.closest && el.closest("svg"))) {
        const svg = el.tagName.toLowerCase() === "svg" ? el : el.closest("svg");
        const r = svg.getBoundingClientRect();
        // Do not intercept tiny play/GIF/button SVG overlays sitting above a real image or GIF video
        if (hasUnderlyingMedia && r.width <= 48 && r.height <= 48) continue;
        if (r.width >= 16 && r.height >= 16) {
          return {
            rect: getRectWithOffset(svg, ox, oy),
            badge: "矢量图",
            elRef: svg,
            lazyCapture: "svg",
            payload: { mode: "image", targetKind: "svg", pageUrl: baseHref, title: document.title }
          };
        }
      }

      // Check immediate child image or descendant media strictly containing pointer (x, y)
      const childImg = el.querySelector && el.querySelector(":scope > img, :scope > picture > img");
      if (childImg && pointInRect(getRectWithOffset(childImg, ox, oy), x, y, 0)) {
        const res = buildSingleImageResult(childImg, ox, oy, baseHref);
        if (res) return res;
      }

      // CSS background-image
      const bg = extractBgImageUrl(el, baseHref);
      if (bg) {
        const isData = /^data:image\//i.test(bg);
        return {
          rect: getRectWithOffset(el, ox, oy),
          badge: "单图 · CSS 背景图",
          payload: isData
            ? { mode: "image", targetKind: "data-url", dataUrl: bg, pageUrl: baseHref, title: document.title }
            : { mode: "image", targetKind: "direct-image", url: bg, pageUrl: baseHref, title: document.title }
        };
      }
    }

    // 1b. Deep point-in-rect piercing inside nearest card/wrapper (catches nested sibling shields over a specific photo/GIF)
    if (start && start.closest) {
      const scope = start.closest(GALLERY_SELECTOR) || start.parentElement;
      if (scope && !scope.matches("html, body, main")) {
        const pointHit = findPointHitMediaInside(scope, x, y, ox, oy, baseHref);
        if (pointHit) return pointHit;
      }
    }

    // Keep explicit links, but never expand a profile/navigation link to its parent post.
    if (start.closest("a[href]")) return link;

    // A drop on the post text or header may expand to the whole gallery.
    const card = resolveSocialCard(start, loc);
    if (card) {
      return {
        rect: getRectWithOffset(card.el || start, ox, oy),
        badge: card.tag,
        postSummary: card.tweet ? twitter.tweetSummary(card.el) : "",
        payload: {
          mode: "image",
          targetKind: "permalink",
          isGifHint: true,
          url: card.url,
          pageUrl: baseHref,
          title: document.title
        }
      };
    }

    // 3. Container holding multiple content images (gallery card)
    if (start && start.closest) {
      const container = start.closest(GALLERY_SELECTOR);
      if (container) {
        const imgs = Array.from(container.querySelectorAll("img"))
          .filter((im) => {
            const rect = im.getBoundingClientRect();
            return rect.width >= 48 && rect.height >= 48 && !im.closest("button, [role=toolbar]");
          })
          .map((im) => ({
            el: im,
            u: preferredImage(im, baseHref),
            w: im.naturalWidth || im.getBoundingClientRect().width,
            h: im.naturalHeight || im.getBoundingClientRect().height
          }))
          .filter((x) => x.u && x.w >= 140 && x.h >= 140);
        const uniqueUrls = [...new Set(imgs.map((x) => x.u))];
        if (uniqueUrls.length >= 2) {
          return {
            rect: getRectWithOffset(container, ox, oy),
            badge: "区域图集",
            payload: { mode: "image", targetKind: "gallery-urls", urls: uniqueUrls, pageUrl: baseHref, title: document.title }
          };
        }
        if (uniqueUrls.length === 1 && container.matches('figure, [class*="gallery" i], [class*="album" i]')) {
          return {
            rect: getRectWithOffset(imgs[0].el, ox, oy),
            badge: "单张图片",
            elRef: imgs[0].el,
            payload: { mode: "image", targetKind: "direct-image", url: uniqueUrls[0], pageUrl: baseHref, title: document.title }
          };
        }
      }
    }

    return null;
  }

  // currentSrc is the source actually selected by the player. Its src /
  // <source> attributes can still describe a previous clip in a recycled card.
  function playerSource(player, pageUrl) {
    const url = player.currentSrc ? toAbsHttp(player.currentSrc, pageUrl) : directMediaSrc(player, pageUrl);
    // DASH tracks and isolated transport segments are not complete videos.
    return /\.(?:m4s|ts|mpd)(?:[?#]|$)/i.test(url) || /\.googlevideo\.com\/videoplayback/i.test(url) ? "" : url;
  }

  function inspectVideoOrAudioTarget(stack, doc, loc, ox, oy, mode, x, y) {
    const baseHref = loc.href;
    const start = stack[0] || null;
    const tagPrefix = mode === "audio" ? "音频" : "视频";

    // Resolve the player under the pointer before a surrounding card or page.
    const mediaSelector = mode === "audio" ? "audio, video" : "video";
    let mediaEl = stack.find((el) => el.matches(mediaSelector));
    if (!mediaEl) {
      const box = start.closest(PLAYER_SELECTOR) || start.parentElement;
      if (box && !box.matches("body, html, main")) {
        mediaEl = Array.from(box.querySelectorAll(mediaSelector))
          .find(el => pointInRect(getRectWithOffset(el, ox, oy), x, y, 0));
      }
    }
    const direct = mediaEl && playerSource(mediaEl, baseHref);
    if (direct) {
      return {
        rect: getRectWithOffset(mediaEl, ox, oy),
        elRef: mediaEl,
        badge: mediaEl.tagName === "AUDIO" ? "直链音频" : "直链视频",
        payload: { mode, targetKind: "media-url", url: direct, pageUrl: baseHref, title: mediaEl.title || doc.title }
      };
    }

    const card = resolveSocialCard(start, loc);
    if (card && isVideoCard(card)) {
      const indexed = mediaEl && card.tweet && twitter.indexedVideo(mediaEl, baseHref, ox, oy, x, y);
      const url = indexed || card.url;
      return {
        rect: getRectWithOffset(mediaEl || card.el || start, ox, oy),
        badge: card.tag,
        elRef: mediaEl,
        payload: { mode, targetKind: "permalink", url, pageUrl: baseHref, title: doc.title }
      };
    }

    if (mediaEl) {
      if (isSinglePostPage(baseHref)) {
        return {
          rect: getRectWithOffset(mediaEl, ox, oy),
          elRef: mediaEl,
          badge: `当前作品${tagPrefix}`,
          payload: { mode, targetKind: "permalink", url: baseHref, pageUrl: baseHref, title: document.title }
        };
      }
      return {
        rect: getRectWithOffset(mediaEl, ox, oy),
        elRef: mediaEl,
        badge: mode === "audio" ? "播放器音轨（自动嗅探）" : "播放器流（自动嗅探）",
        payload: { mode, targetKind: "page", url: baseHref, pageUrl: baseHref, title: document.title }
      };
    }
    return null;
  }

  function resolveTargetAtPoint(x, y, mode) {
    const { stack, doc, loc, ox, oy } = collectHitStack(x, y);
    const start = stack[0];
    if (!start || start.matches("html, body")) return null;
    // A transparent shield can cover a player. Respect foreground media and links.
    const surface = stack.find(el => el.matches("iframe, img, video, audio, canvas, svg, a[href]"));
    if (surface?.tagName === "IFRAME" && (surface === start || !frameDocument(surface))) {
      if (isUnrelatedControl(start)) return null;
      return embeddedTarget(surface, doc, loc, ox, oy, mode);
    }
    const gif = mode === "image"
      ? twitter.gifAtPoint(stack, loc, ox, oy, x, y) || pixiv.playerAtPoint(stack, loc, ox, oy, x, y)
      : null;
    if (isUnrelatedControl(start, gif?.rect)) return null;
    if (gif) return gif;
    // A navigation link inside a post must not fall through to the entire post.
    const anchor = start.closest("a[href]");
    const linked = anchor && dropLink(anchor, loc.href, mode, ox, oy);
    if (start.closest('nav, [role="navigation"], [role="menu"]')) return linked;
    if (anchor) {
      if (mode === "image") {
        // Photo permalinks often sit above the actual image as a transparent sibling.
        const scope = linked ? stack : stack.filter(el => anchor.contains(el));
        if (!linked && !scope.some(el => el.matches("img, picture, canvas, video") || extractBgImageUrl(el, loc.href))) return null;
        return inspectImageTarget(scope, loc, ox, oy, x, y, linked);
      }
      if (!stack.some(el => el.matches("video, audio") && anchor.contains(el))) return linked;
    }
    if (mode === "image") return inspectImageTarget(stack, loc, ox, oy, x, y);
    return inspectVideoOrAudioTarget(stack, doc, loc, ox, oy, mode, x, y);
  }

  function mediaTime(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    const whole = Math.floor(seconds);
    if (whole < 1) return "不足 1 秒";
    const parts = [Math.floor(whole / 60) % 60, whole % 60];
    if (whole >= 3600) parts.unshift(Math.floor(whole / 3600));
    return parts.map(part => String(part).padStart(2, "0")).join(":");
  }

  // Drag previews use only metadata already present on the hit element. No
  // requests, pixel capture or measurements of the CSS box for file dimensions.
  function describeDrop(target) {
    const { payload, elRef: el } = target;
    const { mode, targetKind: kind, url = "" } = payload;
    const time = mediaTime(el?.duration);
    const detail = (label, value) => value ? `${label} · ${value}` : label;
    if (mode === "audio") {
      return detail(target.audioLink || el?.tagName === "AUDIO" ? "保存音频" : "提取音轨", time);
    }
    if (mode === "video") {
      const size = el?.videoWidth && el.videoHeight ? `当前 ${el.videoWidth}×${el.videoHeight}` : "保存视频";
      return detail(size, time);
    }
    if (target.tweetProbe) return "识别动图或视频画面";
    if (target.lazyCapture === "video-frame") {
      if (!el?.videoWidth || !el.videoHeight) return "请先播放视频再截图";
      return detail("截取当前帧", el.videoWidth + "×" + el.videoHeight);
    }
    if (payload.pixivUgoira || (payload.pixivId && kind === "canvas")) {
      const count = target.frameCount;
      return Number.isInteger(count) && count >= 2 && count <= 2000
        ? `生成 GIF · ${count} 帧` : "按原帧间隔生成 GIF";
    }
    if (target.unavailableAnimation) return "请先加载动图";
    if (kind === "gif-video") return detail("保存完整 GIF", time);
    if (kind === "gallery-urls") {
      const gifs = payload.urls.filter(u => /(?:\.gif|[?&]format=gif)(?:[?#&]|$)/i.test(u)).length;
      return groupLabel(payload.urls.length - gifs, gifs);
    }
    if (kind === "permalink") return target.postSummary || (payload.isGifHint ? "保存整组图片或动图" : "解析图片或动图");
    if (kind === "svg") return "保存 SVG";
    if (kind === "canvas" && target.lazyCapture === "canvas") return detail("保存 PNG", `${el.width}×${el.height}`);
    if (payload.pixivId && /_p0[_.]/i.test(url)) return "保存作品 · 自动识别动图";
    const format = kind === "canvas" ? "PNG" :
      (payload.dataUrl?.match(/^data:image\/(jpeg|png|webp|gif|avif|svg|bmp)\b/i) ||
       url.match(/(?:\.|[?&]format=)(jpe?g|png|webp|gif|avif|svg|bmp)(?:[?#&]|$)/i))?.[1].toUpperCase();
    const dims = el?.naturalWidth && el.naturalHeight ? `${el.naturalWidth}×${el.naturalHeight}` : "";
    // A thumbnail may point at a larger srcset variant or an upgraded CDN URL.
    if (kind === "direct-image" && (el?.srcset || (el?.currentSrc && el.currentSrc !== url) ||
        /^https?:\/\/(?:[^/]+\.)?(?:twimg\.com|sinaimg\.cn|hdslb\.com|xhscdn\.com)\//i.test(url))) {
      return detail("优先原图", dims && `当前 ${dims}`);
    }
    return detail(format ? `保存 ${format}` : "保存图片", dims);
  }

  function finalizePayload(target) {
    if (!target) return null;
    if (target.unavailableAnimation) throw new Error("尚未识别完整动图地址，请播放动图后再试");
    const payload = { ...target.payload };
    const media = target.elRef;
    const width = media?.videoWidth || media?.naturalWidth || media?.width;
    const height = media?.videoHeight || media?.naturalHeight || media?.height;
    payload.metadata = {
      ...payload.metadata,
      resolution: width && height ? width + "x" + height : "",
      duration: Number.isFinite(media?.duration) ? Math.round(media.duration) : ""
    };
    if (payload.mode !== "image" && target.elRef?.matches("video,audio") && payload.targetKind !== "media-url") {
      // Only at release: never scan the page or issue requests on pointermove.
      const el = target.elRef, doc = el.ownerDocument;
      const key = el.closest("[data-media-id], [data-video-id], [data-aweme-id], [data-e2e-vid]")?.dataset;
      const mediaId = twitter.mediaId(el) || key?.mediaId || key?.videoId || key?.awemeId || key?.e2eVid;
      const otherPlayers = Array.from(doc.querySelectorAll("video,audio")).some(p => p !== el &&
        (p.currentSrc || p.src || p.querySelector("source[src]")));
      payload.mediaContext = {
        player: el.localName, frame: doc !== document, documentUrl: payload.pageUrl, topUrl: location.href,
        started: doc.defaultView?.performance.timeOrigin, playing: !el.paused && !el.ended,
        otherPlayers, mediaId: /^[\w-]{4,96}$/.test(mediaId || "") ? mediaId : "",
        sourceHint: toAbsHttp(el.dataset.src, payload.pageUrl)
      };
    }
    if (target.lazyCapture === "video-frame") {
      payload.dataUrl = captureVideoFrame(target.elRef);
      payload.videoFrame = true;
    } else if (target.lazyCapture === "canvas" && target.elRef) {
      try {
        payload.dataUrl = target.elRef.toDataURL("image/png");
      } catch {
        throw new Error("该 Canvas 包含跨域受限像素，浏览器安全策略禁止直接导出");
      }
    } else if (target.lazyCapture === "img-blob" && target.elRef) {
      return blobImageDataUrl(target.elRef.currentSrc || target.elRef.src)
        .then(dataUrl => ({ ...payload, dataUrl }));
    } else if (target.lazyCapture === "svg" && target.elRef) {
      payload.svgText = serializeSvg(target.elRef);
    }
    return payload;
  }

  // Freeze the image at pointer-up, before awaiting any metadata or earlier jobs.
  // Only the media URL belonging to this player may supply a cross-origin frame.
  function prepareDrop(target) {
    if (target.lazyCapture !== "video-frame") return finalizePayload(target);
    const video = target.elRef;
    const frameTime = video?.currentTime;
    const src = video && directMediaSrc(video, target.payload.pageUrl);
    let frame, failure;
    try { frame = finalizePayload(target); }
    catch (err) { failure = err; }
    const still = (url) => {
      if (frame) return frame;
      if (failure?.name !== "SecurityError") throw failure;
      if (!isHttpUrl(url) || !Number.isFinite(frameTime) || video?.mediaKeys) {
        throw new Error("无法读取该视频画面，请在原视频页重试");
      }
      return { ...target.payload, targetKind: "video-frame", url, frameTime };
    };
    if (!target.tweetProbe) return still(src);
    return sendMsg({ type: "UNIDL_TWEET_KIND", ...target.tweetProbe }).then(info => {
      if (!info.ok || typeof info.animated !== "boolean") {
        throw new Error(info.error || "无法确认动图或视频，请先播放该媒体再试");
      }
      if (!info.animated) return still(info.url);
      if (!isHttpUrl(info.url)) throw new Error("未找到完整动图");
      return { ...target.payload, targetKind: "gif-video", url: info.url, isSingleDirect: true, isGifHint: true };
    });
  }

  // The regular social-card drag can intentionally expand to an entire post.
  // An area pick must stay scoped to individual visible media and media links.
  function regionCandidates(mode) {
    const hostEl = getHost();
    const items = [];
    const selector = mode === "image"
      ? 'img, video, canvas, svg, iframe, a[href], [data-testid="gifPlayer"], [role="img"], [style*="background" i], div, figure, span, li'
      : 'video, audio, iframe, a[href]';
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    function scan(doc, ox, oy, clip) {
      const loc = doc === document ? location : doc.location;
      const clips = new Map();
      function clipOf(node) {
        if (!node || node === doc.documentElement) return clip;
        if (clips.has(node)) return clips.get(node);
        const style = getComputedStyle(node);
        const parent = style.position === "fixed" ? clip : clipOf(node.parentElement);
        let bounds = parent;
        if (style.overflowX !== "visible" || style.overflowY !== "visible") {
          const rect = getRectWithOffset(node, ox, oy);
          bounds = { ...parent };
          if (style.overflowX !== "visible") {
            bounds.left = Math.max(parent.left, rect.left);
            bounds.right = Math.min(parent.right, rect.right);
          }
          if (style.overflowY !== "visible") {
            bounds.top = Math.max(parent.top, rect.top);
            bounds.bottom = Math.min(parent.bottom, rect.bottom);
          }
        }
        clips.set(node, bounds);
        return bounds;
      }
      for (const node of doc.querySelectorAll(selector)) {
        const kind = node.localName;
        const anchor = kind === "a";
        if (mode === "video" && kind === "audio") continue;
        const r = getRectWithOffset(node, ox, oy);
        if (r.right <= clip.left || r.bottom <= clip.top || r.left >= clip.right || r.top >= clip.bottom ||
            (!anchor && (r.width < 20 || r.height < 16))) continue;
        let target;
        if (anchor) {
          target = dropLink(node, loc.href, mode, ox, oy);
          if (!target || node.querySelector(mode === "image" ? "img, video, canvas, svg" : "audio, video")) continue;
          if (target.payload.targetKind === "permalink" && (mode === "image" ||
              !/\/(?:watch\?v=|video\/|shorts\/|reel\/|bangumi\/play\/|short-video\/)|youtu\.be\/|b23\.tv\//i.test(target.payload.url))) continue;
        } else if (mode === "image" && !node.matches("img,video,canvas,svg,iframe")) {
          if ((!node.matches("[data-testid=gifPlayer]") && !extractBgImageUrl(node, loc.href)) ||
              node.querySelector("img,video,canvas")) continue;
        }
        if (node.closest('nav, [role=navigation], [role=menu], [aria-hidden=true], [inert]') ||
            (node.checkVisibility && !node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
        const bounds = clipOf(node.parentElement);
        const left = Math.max(r.left, bounds.left), top = Math.max(r.top, bounds.top);
        const right = Math.min(r.right, bounds.right), bottom = Math.min(r.bottom, bounds.bottom);
        if (right <= left || bottom <= top) continue;
        const visible = { left, top, right, bottom, width: right - left, height: bottom - top };
        if (kind === "iframe") {
          const inner = frameDocument(node);
          if (inner?.body) {
            scan(inner, r.left + node.clientLeft, r.top + node.clientTop, visible);
            continue;
          }
        }
        if (isUnrelatedControl(node) || (kind === "svg" && (node.closest("button, [role=button], a, svg svg") ||
            r.width < 32 || r.height < 32))) continue;

        // Ignore content behind modals, clipped carousel slides and hidden players.
        const x = (left + right) / 2, y = (top + bottom) / 2;
        const hit = doc.elementsFromPoint(x - ox, y - oy).find(n => n !== hostEl);
        if (!hit) continue;
        if (!node.contains(hit) && !hit.contains(node)) {
          if (hit.matches("img,video,audio,canvas,iframe,[role=dialog]") ||
              (!node.closest(PLAYER_SELECTOR + ", " + GALLERY_SELECTOR)?.contains(hit) &&
               (hit.parentElement !== node.parentElement || hit.parentElement === doc.body))) continue;
        }
        if (kind === "iframe") {
          target = embeddedTarget(node, doc, loc, ox, oy, mode);
          if (target.blocked) {
            items.push({ node, target, rect: visible });
            continue;
          }
        } else if (!anchor && mode === "image") {
          const stack = [node];
          target = twitter.gifAtPoint(stack, loc, ox, oy, x, y) ||
            pixiv.playerAtPoint(stack, loc, ox, oy, x, y) ||
            inspectImageTarget(stack, loc, ox, oy, x, y);
        } else if (!anchor) {
          target = inspectVideoOrAudioTarget([node], doc, loc, ox, oy, mode, x, y);
        }
        const p = target?.payload;
        if (!p || p.targetKind === "page" || p.targetKind === "gallery-urls" ||
            (mode === "image" && p.targetKind === "permalink")) continue;
        const key = target.tweetProbe || (p.twitterMediaIndex ? p : null);
        const identity = key ? key.url + "#" + (key.twitterMediaIndex || "") :
          p.url || p.dataUrl || (p.pixivId ? "pixiv:" + p.pixivId : target.elRef || node);
        items.push({ node, target, rect: visible, identity });
      }
    }
    scan(document, 0, 0, viewport);
    return items.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  }

  return { resolveTargetAtPoint, describeDrop, prepareDrop, regionCandidates };
};
