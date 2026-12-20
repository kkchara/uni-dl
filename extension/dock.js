/* uni-dl In-Page Drag-to-Element Floating Dock
 * Zero DOM footprint until toggled via toolbar click or Alt+Shift+D.
 * Three direct draggable pills: 视频 (video), 音频 (audio), 泛图片 (broad image/GIF/SVG/Canvas/gallery).
 */
(() => {
  if (window.__UNIDL_DOCK_LOADED__) return;
  window.__UNIDL_DOCK_LOADED__ = true;

  const HOST_ID = "__unidl_dock_host__";
  const MODE_META = {
    video: { label: "视频", color: "#3478ff", light: "#70caff" },
    audio: { label: "音频", color: "#00a783", light: "#58edb6" },
    image: { label: "泛图片", color: "#f27b12", light: "#ffd05c" }
  };

  let hostEl = null;
  let shadow = null;
  let isOpen = false;
  let drawerOpen = false;
  let pollTimer = null;
  let toastTimer = null;
  let dockPos = { right: 20, top: 16 };
  let lastState = null;
  let currentThemePref = "auto";
  let systemThemeMedia = null;
  let systemThemeListener = null;
  let storageChangeListener = null;
  let barResizeObserver = null;
  let resizeListener = null;
  let cancelActiveDrag = null;
  let sniffExpanded = true;
  let dismissedAlertKey = "";
  const cancelArmUntil = new Map(); // taskId -> epoch ms until second click cancels

  // -------------------------------------------------------------------------
  // URL & Element Resolution Engine (pierces overlays & resolves social cards)
  // -------------------------------------------------------------------------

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

  function bestFromSrcset(srcset, baseHref = location.href) {
    if (!srcset || typeof srcset !== "string") return "";
    let bestUrl = "";
    let bestScore = -1;
    for (const part of srcset.split(",")) {
      const tokens = part.trim().split(/\s+/);
      const u = toAbsHttp(tokens[0], baseHref);
      if (!u) continue;
      let score = 0;
      const m = (tokens[1] || "").match(/^(\d+(?:\.\d+)?)(w|x)$/i);
      if (m) score = parseFloat(m[1]) * (m[2].toLowerCase() === "x" ? 1000 : 1);
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = u;
      }
    }
    return bestUrl;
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

  function imgToDataUrl(imgEl) {
    try {
      const w = imgEl.naturalWidth || imgEl.width;
      const h = imgEl.naturalHeight || imgEl.height;
      if (!w || !h) return "";
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(imgEl, 0, 0, w, h);
      return c.toDataURL("image/png");
    } catch {
      return "";
    }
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

  const PLAYER_SELECTOR =
    'xg-video-container, .xgplayer, .bpx-player-container, .html5-video-player, .video-container, .player, [data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="gifPlayer"]';
  const GALLERY_SELECTOR =
    'article, [role="article"], figure, .post, .card, [class$="-card"], [class*="-card "], [class*="gallery" i], [class*="album" i], .photo-grid, .image-grid';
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
    const { hostname, pathname, searchParams } = new URL(href);
    const type = (anchor.getAttribute("type") || "").toLowerCase();
    const image = /\.(?:jpe?g|png|gif|webp|avif|bmp|heic|svg)$/i.test(pathname) || type.startsWith("image/")
      || /^(?:jpe?g|png|gif|webp|avif)$/i.test(searchParams.get("format"));
    const video = /\.(?:mp4|webm|m4v|mov|flv|mkv|avi|m3u8|mpd)$/i.test(pathname) || type.startsWith("video/");
    const audio = /\.(?:aac|mp3|m4a|opus|ogg|wav|flac)$/i.test(pathname) || type.startsWith("audio/");
    const post = isSinglePostPage(href) || /^\/(?:embed|photo|live)\/[\w-]+/i.test(pathname)
      || (/(?:^|\.)weibo\.(?:com|cn)$/i.test(hostname) && pathname.startsWith("/detail/"))
      || (/(?:^|\.)vimeo\.com$/i.test(hostname) && /^\/\d+/.test(pathname))
      || (pathname === "/watch" && searchParams.has("v"))
      || (/^(?:youtu\.be|b23\.tv|v\.douyin\.com|v\.kuaishou\.com|xhslink\.(?:com|cn)|v[tm]\.tiktok\.com)$/i.test(hostname) && pathname.length > 1);
    if ((image && mode !== "image") || (audio && mode !== "audio") || !(image || video || audio || post)) return null;
    const targetKind = image ? "direct-image" : video || audio ? "media-url" : "permalink";
    return {
      rect: getRectWithOffset(anchor, ox, oy),
      badge: "媒体链接 · " + hostname,
      audioLink: audio,
      payload: { mode, targetKind, url: href, pageUrl: baseHref, title: anchor.textContent?.trim() || document.title }
    };
  }

  function resolveSocialCard(start, doc = document, loc = location) {
    const host = loc.hostname.toLowerCase();
    const baseHref = loc.href;

    // X / Twitter
    if (/(?:^|\.)(?:x|twitter)\.com$/.test(host) && start) {
      const art = start.closest("article");
      const u = findFirstHref(art, ['a[href*="/status/"]'], /\/status\/\d+(?:$|[/?#])/, baseHref);
      if (u) {
        const clean = u.replace(/\/(?:photo|video|analytics|quotes|retweets|likes).*$/, "");
        return { url: clean, el: art, tag: "X 推文", tweet: true };
      }
    }

    // Douyin
    if (/(?:^|\.)(?:ies)?douyin\.com$/.test(host)) {
      const card = start?.closest('[data-e2e="feed-active-video"], [data-e2e="scroll-list"] li, .video-card, li');
      const vidNode = start?.closest("[data-e2e-vid]") || card?.querySelector("[data-e2e-vid]");
      const vid = vidNode && vidNode.getAttribute("data-e2e-vid");
      if (vid && /^\d{15,22}$/.test(vid)) {
        return { url: `https://www.douyin.com/video/${vid}`, el: vidNode, tag: `抖音 #${vid.slice(-6)}` };
      }
      const u = findFirstHref(card, ['a[href*="/video/"]', 'a[href*="/note/"]'], /\/(?:video|note)\/\d+/, baseHref);
      if (u) return { url: u, el: card, tag: "抖音作品" };
      const m = baseHref.match(/[?&](?:modal_id|aweme_id)=(\d{15,22})/);
      if (m && card?.matches('[data-e2e="feed-active-video"]')) {
        return { url: "https://www.douyin.com/video/" + m[1], el: card, tag: "抖音 #" + m[1].slice(-6) };
      }
    }

    // Xiaohongshu / RedNote
    if (/(?:^|\.)(?:xiaohongshu|rednote)\.com$/.test(host) && start) {
      const card = start.closest("section.note-item, .note-item, .feeds-page section, #noteContainer");
      const u = findFirstHref(
        card,
        ['a[href*="/explore/"]', 'a[href*="/discovery/item/"]'],
        /\/(?:explore|discovery\/item)\/[\da-f]{24}/i,
        baseHref
      );
      if (u) return { url: u, el: card, tag: "小红书笔记" };
      if (card?.id === "noteContainer" && /\/(?:explore|discovery\/item)\/[\da-f]{24}/i.test(baseHref)) {
        return { url: baseHref, el: card, tag: "小红书笔记" };
      }
    }

    // Bilibili
    if (/(?:^|\.)bilibili\.com$/.test(host) && start) {
      const card = start.closest(
        ".bili-video-card, .feed-card, .video-page-card-small, .small-item, .bili-dyn-item, .card-box"
      );
      const u = findFirstHref(
        card,
        ['a[href*="/video/BV"]', 'a[href*="/bangumi/play/"]'],
        /\/(?:video\/BV1[0-9A-Za-z]{9}|bangumi\/play\/(?:ep|ss)\d+)/,
        baseHref
      );
      if (u) {
        const bv = u.match(/BV1[0-9A-Za-z]{9}/)?.[0] || "B站视频";
        return { url: u, el: card, tag: `B站 ${bv}` };
      }
    }

    // YouTube
    if (/(?:^|\.)youtube\.com$/.test(host) && start) {
      const card = start.closest(
        "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytm-shorts-lockup-view-model"
      );
      const u = findFirstHref(card, ['a[href*="/watch?v="]', 'a[href*="/shorts/"]'], /\/(?:watch\?v=|shorts\/)/, baseHref);
      if (u) return { url: u, el: card, tag: "YouTube 视频" };
    }

    // TikTok
    if (/(?:^|\.)tiktok\.com$/.test(host) && start) {
      const card = start.closest('[data-e2e="recommend-list-item-container"], [data-e2e="user-post-item"], article');
      const u = findFirstHref(card, ['a[href*="/video/"]', 'a[href*="/photo/"]'], /\/(?:video|photo)\/\d+/, baseHref);
      if (u) return { url: u, el: card, tag: "TikTok 作品" };
    }

    // Instagram
    if (/(?:^|\.)instagram\.com$/.test(host) && start) {
      const art = start.closest("article");
      const u = findFirstHref(art, ['a[href*="/p/"]', 'a[href*="/reel/"]', 'a[href*="/tv/"]'], /\/(?:p|reel|tv)\/[\w-]+/, baseHref);
      if (u) return { url: u, el: art, tag: "Instagram 帖子" };
    }

    // Kuaishou
    if (/(?:^|\.)kuaishou\.com$/.test(host) && start) {
      const card = start.closest(".video-card, .photo-card, li");
      const u = findFirstHref(card, ['a[href*="/short-video/"]'], /\/short-video\/\w+/, baseHref);
      if (u) return { url: u, el: card, tag: "快手作品" };
    }

    // Reddit
    if (/(?:^|\.)reddit\.com$/.test(host) && start) {
      const post = start.closest("shreddit-post");
      if (post) {
        const perm = toAbsHttp(post.getAttribute("permalink"), baseHref);
        if (perm) return { url: perm, el: post, tag: "Reddit 帖子" };
      }
      const u = findFirstHref(start.closest("article"), ['a[href*="/comments/"]'], /\/comments\//, baseHref);
      if (u) return { url: u, el: start.closest("article"), tag: "Reddit 帖子" };
    }

    // Weibo
    if (/(?:^|\.)weibo\.(?:com|cn)$/.test(host) && start) {
      const card = start.closest("article, .wbpro-feed-content");
      const u = findFirstHref(card, ['a[href*="/detail/"]', 'a[class*="time"]'], /weibo\.(?:com|cn)\//, baseHref);
      if (u) return { url: u, el: card, tag: "微博" };
    }

    // Pixiv
    if (/(?:^|\.)pixiv\.net$/.test(host) && start) {
      const card = start.closest("li, figure, section");
      const u = findFirstHref(card, ['a[href*="/artworks/"]'], /\/artworks\/\d+/, baseHref);
      if (u) return { url: u, el: card, tag: "Pixiv 作品" };
    }

    return null;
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

  function collectHitStack(x, y) {
    let raw = [];
    try {
      raw = document.elementsFromPoint(x, y);
    } catch {
      return { stack: [], doc: document, loc: location, ox: 0, oy: 0 };
    }
    const filtered = raw.filter((el) => el !== hostEl && !hostEl?.contains(el));

    // Pierce same-origin iframe seamlessly
    const top = filtered[0];
    if (top && top.tagName === "IFRAME") {
      try {
        const idoc = top.contentDocument;
        const iloc = top.contentWindow?.location;
        if (idoc && iloc) {
          const ir = top.getBoundingClientRect();
          const inner = idoc.elementsFromPoint(x - ir.left, y - ir.top);
          if (inner.length) {
            return { stack: inner, doc: idoc, loc: iloc, ox: ir.left, oy: ir.top, iframeEl: top };
          }
        }
      } catch {
        // Cross-origin iframe -> handle below via iframe.src
      }
    }
    return { stack: filtered, doc: document, loc: location, ox: 0, oy: 0, iframeEl: null };
  }

  function pointInRect(r, x, y, pad = 4) {
    return r && r.width > 0 && r.height > 0 && x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  }

  function tweetGifFromPoster(poster) {
    const m = poster?.match(/^https?:\/\/pbs\.twimg\.com\/tweet_video_thumb\/([\w-]+)(?=[.?:#]|$)/i);
    if (m) return `https://video.twimg.com/tweet_video/${m[1]}.mp4`;
    return "";
  }

  function deriveDirectGifVideoUrl(videoEl, baseHref) {
    return directMediaSrc(videoEl, baseHref) ||
      tweetGifFromPoster(videoEl.poster || videoEl.getAttribute("poster"));
  }

  function singleGifResult(rect, url, pageUrl, elRef) {
    return {
      rect, elRef, badge: "单个动图",
      payload: { mode: "image", targetKind: "gif-video", isGifHint: true, isSingleDirect: true,
                 url, pageUrl, title: document.title }
    };
  }

  function tweetGifAtPoint(stack, doc, loc, ox, oy, x, y) {
    if (!/(?:^|\.)(?:x|twitter)\.com$/i.test(loc.hostname)) return null;
    // The poster, play button and video can be siblings. Never take the first
    // video of a tweet: mixed-media posts can have several independent players.
    const slot = stack[0].closest('[data-testid="videoComponent"], [data-testid="gifPlayer"], [data-testid="tweetPhoto"]') ||
      stack[0].closest('[data-testid="videoPlayer"], a[href*="/video/"]');
    const candidates = new Set(stack.filter(el => el.matches('video, img, [style*="tweet_video_thumb"]')));
    if (slot) {
      candidates.add(slot);
      for (const el of slot.querySelectorAll('video, img, [style*="tweet_video_thumb"]')) candidates.add(el);
    }
    let posterHit = null;
    let playerRect = null;
    for (const el of candidates) {
      const r = getRectWithOffset(el, ox, oy);
      if (!pointInRect(r, x, y, 0)) continue;
      if (el.tagName === "VIDEO") {
        const url = deriveDirectGifVideoUrl(el, loc.href);
        if (/^https?:\/\/video\.twimg\.com\/tweet_video\//i.test(url) ||
            (url && slot?.matches('[data-testid="gifPlayer"]'))) {
          return singleGifResult(r, url, loc.href, el);
        }
        if (!url) playerRect = r;
      } else {
        const poster = el.tagName === "IMG" ? el.currentSrc || el.src || bestFromSrcset(el.srcset, loc.href)
                                             : extractBgImageUrl(el, loc.href);
        const url = tweetGifFromPoster(poster);
        if (url) posterHit = singleGifResult(r, url, loc.href);
      }
    }
    if (posterHit) return posterHit;
    if (!playerRect && slot && !slot.querySelector("video") &&
        (slot.matches('[data-testid="gifPlayer"]') || stack[0].closest('a[href*="/status/"][href*="/video/"]'))) {
      playerRect = getRectWithOffset(slot, ox, oy);
    }
    if (!playerRect) return null;

    // An unstarted or blob-backed player may expose only the 1-based position
    // in /status/<tweet>/video/<n>. Carry it through to the media resolver.
    const link = stack[0].closest('a[href*="/video/"]') ||
      Array.from(slot?.querySelectorAll('a[href*="/video/"]') || [])
        .find(a => pointInRect(getRectWithOffset(a, ox, oy), x, y, 0));
    const href = toAbsHttp(link?.getAttribute("href"), loc.href) ||
      resolveSocialCard(stack[0], doc, loc)?.url || loc.href;
    const match = href.match(/^(https?:\/\/(?:[\w-]+\.)*(?:x|twitter)\.com\/(?:[^/?#]+\/)*status\/\d+)(?:\/video\/(\d+))?(?:[/?#]|$)/i);
    if (!match) return null;
    return {
      rect: playerRect, badge: "单个动图",
      payload: { mode: "image", targetKind: "gif-video", isGifHint: true, twitterMediaIndex: Number(match[2]) || undefined,
                 url: match[1], pageUrl: loc.href, title: document.title }
    };
  }

  function buildSingleImageResult(imgEl, ox, oy, baseHref) {
    const r = getRectWithOffset(imgEl, ox, oy);
    const rawSrc = imgEl.currentSrc || imgEl.src || "";
    if (/^data:image\//i.test(rawSrc)) {
      return {
        rect: r,
        badge: "内嵌图片",
        elRef: imgEl,
        payload: { mode: "image", targetKind: "data-url", dataUrl: rawSrc, pageUrl: baseHref, title: imgEl.alt || document.title }
      };
    }
    const httpUrl = bestFromSrcset(imgEl.srcset, baseHref) || toAbsHttp(rawSrc, baseHref);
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
        payload: { mode: "image", targetKind: "canvas", pageUrl: baseHref, title: imgEl.alt || document.title }
      };
    }
    return null;
  }

  function buildSingleGifVideoResult(videoEl, doc, loc, ox, oy, baseHref) {
    const r = getRectWithOffset(videoEl, ox, oy);
    const direct = deriveDirectGifVideoUrl(videoEl, baseHref);
    if (direct) return { ...singleGifResult(r, direct, baseHref, videoEl), badge: "视频画面" };
    const card = resolveSocialCard(videoEl, doc, loc);
    const targetUrl = card?.url || baseHref;
    return {
      rect: r,
      badge: "视频画面",
      elRef: videoEl,
      payload: {
        mode: "image",
        targetKind: "gif-video",
        isGifHint: true,
        url: targetUrl,
        pageUrl: baseHref,
        title: document.title
      }
    };
  }

  function findPointHitMediaInside(root, x, y, ox, oy, doc, loc, baseHref) {
    if (!root || !root.querySelectorAll) return null;
    // Prefer <video> / <img> whose visual box directly contains the pointer (pierces multi-layer Twitter/Weibo/IG/XHS shields!)
    const videos = Array.from(root.querySelectorAll("video"));
    for (const v of videos) {
      const r = getRectWithOffset(v, ox, oy);
      if (r.width >= 36 && r.height >= 36 && pointInRect(r, x, y, 0)) {
        return buildSingleGifVideoResult(v, doc, loc, ox, oy, baseHref);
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

  // Pixiv renders Ugoira on a canvas. Reading its pixels would capture just
  // the current frame (and can fail entirely for a cross-origin canvas).
  function pixivPlayerAtPoint(stack, loc, ox, oy, x, y) {
    if (!/^(?:www\.)?pixiv\.net$/i.test(loc.hostname)) return null;
    const start = stack[0];
    if (start.closest('nav, [role="navigation"], [role="menu"]')) return null;
    const player = start.closest('[data-testid*="ugoira" i], [class*="ugoira" i], [id*="ugoira" i]');
    const link = start.closest("a[href]")?.getAttribute("href");
    const page = link ? toAbsHttp(link, loc.href) : loc.href;
    const id = /^https?:\/\/(?:www\.)?pixiv\.net\/(?:[\w-]+\/)?artworks\/(\d+)(?=[/?#]|$)/i.exec(page)?.[1]
      || /^https:\/\/[\w.-]+\.pximg\.net\/.*\/(\d+)_ugoira\d+[_.]/i.exec(page)?.[1];
    if (!id) return null;
    const scope = player || start.closest("figure") || start.parentElement;
    const surface = stack.find(el => el.tagName === "CANVAS") ||
      (scope && !scope.matches("html, body, main") && scope.querySelector("canvas")) ||
      player?.querySelector("img, video");
    if (!surface || (!player && surface.closest("aside, header, footer") && !link)) return null;
    const rect = getRectWithOffset(surface, ox, oy);
    if (!pointInRect(rect, x, y, 0) || (!player && (rect.width < 96 || rect.height < 96))) return null;
    return {
      rect, badge: "Pixiv 动图",
      frameCount: Number(player?.getAttribute("data-frame-count")),
      payload: { mode: "image", targetKind: "canvas", pixivId: id, pixivUgoira: !!player,
        pageUrl: loc.href, title: document.title }
    };
  }

  function inspectImageTarget(stack, doc, loc, ox, oy, x, y, link = null) {
    const hit = inspectImageMedia(stack, doc, loc, ox, oy, x, y, link);
    if (hit?.payload.targetKind === "direct-image" && /(?:^|\.)pixiv\.net$/i.test(loc.hostname)) {
      // A recommendation can point to a different work than the current page.
      const src = new URL(hit.payload.url);
      const match = /(?:^|\.)pximg\.net$/i.test(src.hostname) &&
        /\/(\d+)_(ugoira\d+|p\d+)(?:[_.])/i.exec(src.pathname);
      if (match) {
        hit.payload.pixivId = match[1];
        hit.payload.pixivUgoira = /^ugoira/i.test(match[2]);
        if (hit.payload.pixivUgoira) hit.badge = "Pixiv 动图";
      }
    }
    return hit;
  }

  function inspectImageMedia(stack, doc, loc, ox, oy, x, y, link) {
    const baseHref = loc.href;
    const start = stack[0] || null;

    // 0. Known single-item media slots (X/Twitter tweetPhoto & videoPlayer, Weibo grid cell, IG shield, XHS/Douyin slide, Tenor/Giphy/Imgur)
    if (start && start.closest) {
      const videoSlot = start.closest(
        '[data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="gifPlayer"], .xgplayer, .Gif, .giphy-gif'
      );
      if (videoSlot) {
        const v = videoSlot.querySelector("video");
        if (v) return buildSingleGifVideoResult(v, doc, loc, ox, oy, baseHref);
      }
      const photoSlot = start.closest(
        '[data-testid="tweetPhoto"], a[href*="/photo/"], .woo-picture-main, .pic-item, .picture-item, .swiper-slide, .img-container, ._aagv, .PostContent-imageWrapper'
      );
      if (photoSlot) {
        const hit = findPointHitMediaInside(photoSlot, x, y, ox, oy, doc, loc, baseHref);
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
      // Instagram transparent sibling overlay (_aagw sits next to _aagv > img)
      if (start.classList && start.classList.contains("_aagw") && start.parentElement) {
        const igImg = start.parentElement.querySelector("img");
        if (igImg) {
          const res = buildSingleImageResult(igImg, ox, oy, baseHref);
          if (res) return res;
        }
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
        let u = "";
        for (const s of el.querySelectorAll("source[srcset]")) {
          u = bestFromSrcset(s.srcset, baseHref);
          if (u) break;
        }
        const img = el.querySelector("img");
        if (!u && img) u = bestFromSrcset(img.srcset, baseHref) || toAbsHttp(img.currentSrc || img.src, baseHref);
        if (u) {
          return {
            rect: getRectWithOffset(img || el, ox, oy),
            badge: "单张图片",
            elRef: img,
            payload: { mode: "image", targetKind: "direct-image", url: u, pageUrl: baseHref, title: img?.alt || document.title }
          };
        }
      }

      if (el.tagName === "VIDEO") {
        return buildSingleGifVideoResult(el, doc, loc, ox, oy, baseHref);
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
        const pointHit = findPointHitMediaInside(scope, x, y, ox, oy, doc, loc, baseHref);
        if (pointHit) return pointHit;
      }
    }

    // Keep explicit links, but never expand a profile/navigation link to its parent post.
    if (start.closest("a[href]")) return link;

    // 2. Social media whole post card / gallery permalink (dropped on post text/header/blank area -> full gallery + convert GIFs to .gif!)
    const card = resolveSocialCard(start, doc, loc);
    if (card) {
      return {
        rect: getRectWithOffset(card.el || start, ox, oy),
        badge: card.tag,
        postSummary: card.tweet ? tweetSummary(card.el) : "",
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
            u: bestFromSrcset(im.srcset, baseHref) || toAbsHttp(im.currentSrc || im.src, baseHref),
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

  function inspectVideoOrAudioTarget(stack, doc, loc, ox, oy, mode, x, y) {
    const baseHref = loc.href;
    const start = stack[0] || null;
    const tagPrefix = mode === "audio" ? "音频" : "视频";

    // 1. Social feed card permalink (X / Douyin / XHS / Bili / YouTube / TikTok / IG / Kuaishou / Reddit / Weibo)
    const card = resolveSocialCard(start, doc, loc);
    const mediaSelector = mode === "audio" ? "audio, video" : "video";
    if (card && (card.el.querySelector("video, audio, [data-testid=videoPlayer], [data-testid=videoComponent]") ||
        /\/(?:watch\?v=|video\/|shorts\/|bangumi\/play\/|short-video\/|reel\/|tv\/)/i.test(card.url))) {
      return {
        rect: getRectWithOffset(card.el || start, ox, oy),
        badge: card.tag,
        elRef: stack.find(el => el.matches(mediaSelector) && card.el.contains(el)),
        payload: { mode, targetKind: "permalink", url: card.url, pageUrl: baseHref, title: document.title }
      };
    }

    // 2. Direct <video> / <audio> element under cursor (pierces player controls & transparent shields!)
    let mediaEl = stack.find((el) => el.matches(mediaSelector));
    if (!mediaEl) {
      const box = start.closest(PLAYER_SELECTOR) || start.parentElement;
      if (box && !box.matches("body, html, main")) {
        mediaEl = Array.from(box.querySelectorAll(mediaSelector))
          .find(el => pointInRect(getRectWithOffset(el, ox, oy), x, y, 0));
      }
    }
    if (mediaEl) {
      const direct = directMediaSrc(mediaEl, baseHref);
      if (isSinglePostPage(baseHref)) {
        return {
          rect: getRectWithOffset(mediaEl, ox, oy),
          elRef: mediaEl,
          badge: `当前作品${tagPrefix}`,
          payload: { mode, targetKind: "permalink", url: baseHref, pageUrl: baseHref, title: document.title }
        };
      }
      if (direct) {
        return {
          rect: getRectWithOffset(mediaEl, ox, oy),
          elRef: mediaEl,
          badge: mediaEl.tagName === "AUDIO" ? "直链音频" : "直链视频",
          payload: { mode, targetKind: "media-url", url: direct, pageUrl: baseHref, title: document.title }
        };
      }
      return {
        rect: getRectWithOffset(mediaEl, ox, oy),
        elRef: mediaEl,
        badge: mode === "audio" ? "播放器音轨（自动嗅探）" : "播放器流（自动嗅探）",
        payload: { mode, targetKind: "page", url: baseHref, pageUrl: baseHref, title: document.title }
      };
    }

    // 3. Cross-origin embedded video iframe (YouTube / Bilibili / Vimeo embed)
    const iframe = stack.find((el) => el && el.tagName === "IFRAME");
    if (iframe) {
      const src = toAbsHttp(iframe.src, baseHref);
      if (src && (isSinglePostPage(src) || /\/(?:embed|player|videoembed)\/|\/player\.html|^https?:\/\/player\./i.test(src)
          || /\.(?:mp4|webm|m4v|m3u8|mp3|m4a)(?:[?#]|$)/i.test(src))) {
        const host = new URL(src).hostname;
        return {
          rect: getRectWithOffset(iframe, ox, oy),
          badge: `嵌入${tagPrefix} · ${host}`,
          payload: { mode, targetKind: "permalink", url: src, pageUrl: baseHref, title: document.title }
        };
      }
    }

    return null;
  }

  function resolveTargetAtPoint(x, y, mode) {
    const { stack, doc, loc, ox, oy } = collectHitStack(x, y);
    const start = stack[0];
    if (!start || start.matches("html, body")) return null;
    const gif = mode === "image"
      ? tweetGifAtPoint(stack, doc, loc, ox, oy, x, y) || pixivPlayerAtPoint(stack, loc, ox, oy, x, y)
      : null;
    if (isUnrelatedControl(start, gif?.rect)) return null;
    if (gif) return gif;
    // Only a click on the dock is a shortcut for downloading the whole page.
    // A navigation link inside a post must not fall through to the entire post.
    const anchor = start.closest("a[href]");
    const linked = anchor && dropLink(anchor, loc.href, mode, ox, oy);
    if (start.closest('nav, [role="navigation"], [role="menu"]')) return linked;
    if (anchor) {
      if (mode === "image") {
        // Photo permalinks often sit above the actual image as a transparent sibling.
        const scope = linked ? stack : stack.filter(el => anchor.contains(el));
        if (!linked && !scope.some(el => el.matches("img, picture, canvas, video") || extractBgImageUrl(el, loc.href))) return null;
        return inspectImageTarget(scope, doc, loc, ox, oy, x, y, linked);
      }
      if (!stack.some(el => el.matches("video, audio") && anchor.contains(el))) return linked;
    }
    if (mode === "image") return inspectImageTarget(stack, doc, loc, ox, oy, x, y);
    return inspectVideoOrAudioTarget(stack, doc, loc, ox, oy, mode, x, y);
  }

  function groupLabel(images, gifs) {
    const parts = [];
    if (images) parts.push(`${images} 张图`);
    if (gifs) parts.push(`${gifs} 个 GIF`);
    return parts.length ? "整组 · " + parts.join(" + ") : "";
  }

  // Count only explicit media slots, never avatars, nested players or quoted posts.
  // With the image tool X video slots are exported as GIFs, including mixed posts.
  function tweetSummary(article) {
    const players = '[data-testid="gifPlayer"], [data-testid="videoComponent"], [data-testid="videoPlayer"]';
    const selector = '[data-testid="tweetPhoto"], ' + players;
    let images = 0, gifs = 0;
    for (const slot of article.querySelectorAll(selector)) {
      if (slot.closest("article") !== article || slot.closest('[data-testid="quoteTweet"]') ||
          slot.parentElement.closest(selector)) continue;
      const img = slot.querySelector("img");
      if (slot.matches(players) || slot.querySelector(`video, ${players}, [style*="tweet_video_thumb/"]`) ||
          tweetGifFromPoster(img?.currentSrc || img?.src)) gifs++;
      else if (img || slot.querySelector('[style*="background-image"]')) images++;
      else return "";
    }
    return groupLabel(images, gifs);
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
  function describeDrop(target, engineMode) {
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
    if (payload.pixivUgoira || (payload.pixivId && kind === "canvas")) {
      const count = target.frameCount;
      return Number.isInteger(count) && count >= 2 && count <= 2000
        ? `生成 GIF · ${count} 帧` : "按原帧间隔生成 GIF";
    }
    if (kind === "gif-video" || kind === "media-url") {
      // Match the browser encoder's clip limit in media_worker.js.
      if (engineMode === "standalone" && time && el.duration > 18) return "生成 GIF · 前 18 秒";
      return detail("生成 GIF", time && `原片 ${time}`);
    }
    if (kind === "gallery-urls") {
      // Both existing transports cap DOM galleries at 30 after URL normalization.
      if (payload.urls.length > 30) return `识别 ${payload.urls.length} 张 · 最多 30 张`;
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
    const payload = { ...target.payload };
    if (target.lazyCapture === "canvas" && target.elRef) {
      try {
        payload.dataUrl = target.elRef.toDataURL("image/png");
      } catch {
        throw new Error("该 Canvas 包含跨域受限像素，浏览器安全策略禁止直接导出");
      }
    } else if (target.lazyCapture === "img-blob" && target.elRef) {
      const dataUrl = imgToDataUrl(target.elRef);
      if (!dataUrl) throw new Error("未能导出该 Blob 图片");
      payload.dataUrl = dataUrl;
    } else if (target.lazyCapture === "svg" && target.elRef) {
      payload.svgText = serializeSvg(target.elRef);
    }
    return payload;
  }

  // -------------------------------------------------------------------------
  // Shadow DOM Flat Pill Dock UI
  // -------------------------------------------------------------------------

  const DOCK_STYLES = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      color-scheme: light;
      --bg: rgba(255, 255, 255, 0.96);
      --bg-sub: #f5f7fb;
      --fg: #111318;
      --fg-sub: #5c667a;
      --border: #dfe4ee;
      --hover: #eef2f8;
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.12);
      --accent-border: rgba(37, 99, 235, 0.42);
      --accent-btn: #2563eb;
      --ok: #059669;
      --ok-soft: rgba(16, 185, 129, 0.14);
      --ok-border: rgba(5, 150, 105, 0.45);
      --warn: #d97706;
      --warn-soft: rgba(217, 119, 6, 0.13);
      --warn-border: rgba(217, 119, 6, 0.45);
      --err: #dc2626;
      --err-soft: rgba(239, 68, 68, 0.12);
      --err-border: rgba(220, 38, 38, 0.6);
      --shadow: 0 0 0 1px rgba(15, 23, 42, 0.06), 0 3px 9px rgba(15, 23, 42, 0.18), 0 14px 34px -5px rgba(15, 23, 42, 0.30);
      --cancel-bg: rgba(255, 255, 255, 0.68);
      --cancel-ink: #334155;
      --cancel-active: #b42335;
      --cancel-tint: rgba(255, 240, 242, 0.87);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--fg);
      user-select: none;
      -webkit-user-select: none;
    }
    .root[data-theme="dark"] {
      color-scheme: dark;
      --bg: rgba(17, 20, 27, 0.96);
      --bg-sub: #1a1f29;
      --fg: #f3f6fb;
      --fg-sub: #9aa5b8;
      --border: #2a3140;
      --hover: #242b38;
      --accent: #60a5fa;
      --accent-soft: rgba(59, 130, 246, 0.2);
      --accent-border: rgba(96, 165, 250, 0.5);
      --accent-btn: #2563eb;
      --ok: #34d399;
      --ok-soft: rgba(16, 185, 129, 0.2);
      --ok-border: rgba(52, 211, 153, 0.48);
      --warn: #fbbf24;
      --warn-soft: rgba(245, 158, 11, 0.18);
      --warn-border: rgba(251, 191, 36, 0.5);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.2);
      --err-border: rgba(248, 113, 113, 0.62);
      --shadow: 0 0 0 1px rgba(255, 255, 255, 0.16), 0 4px 12px rgba(0, 0, 0, 0.55), 0 18px 42px -4px rgba(0, 0, 0, 0.72);
      --cancel-bg: rgba(17, 20, 27, 0.71);
      --cancel-ink: #f1f5f9;
      --cancel-active: #ffb4be;
      --cancel-tint: rgba(63, 21, 33, 0.89);
    }

    /* Main Floating Pill Bar */
    .dock {
      position: fixed;
      z-index: 2147483646;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: auto;
    }
    .dock.dragging-action { pointer-events: none; }
    /* Preserve the full footprint, including an open drawer, for the drop hit test. */
    .dock.dragging-action > :not(.cancel-zone) { visibility: hidden; }
    .cancel-zone {
      position: absolute;
      inset: 0;
      border-radius: 12px;
      display: none;
      align-items: center;
      justify-content: center;
      gap: 7px;
      background: var(--cancel-bg);
      color: var(--cancel-ink);
      backdrop-filter: blur(8px);
      box-shadow: var(--shadow);
      font-size: 13px;
      font-weight: 600;
      line-height: 1.4;
      pointer-events: none;
      transition: background-color 120ms, color 120ms;
    }
    .cancel-zone::before {
      content: "";
      position: absolute;
      inset: 4px;
      border: 1px dashed currentColor;
      border-radius: 8px;
      opacity: 0.52;
    }
    .dock.dragging-action .cancel-zone { display: flex; }
    .dock.over-cancel .cancel-zone {
      color: var(--cancel-active);
      background: var(--cancel-tint);
    }
    .dock.over-cancel .cancel-zone::before { opacity: 1; border-style: solid; }

    .bar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 6px 5px 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      backdrop-filter: blur(12px);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .grip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 5px 4px 2px;
      cursor: grab;
      color: var(--fg-sub);
      border-radius: 7px;
    }
    .grip:active { cursor: grabbing; }
    .mode-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
      flex-shrink: 0;
    }
    .mode-dot.boost { background: var(--ok); }

    /* Three Draggable Action Pills */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 30px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: var(--bg-sub);
      color: var(--fg);
      font-size: 12.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
      cursor: grab;
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease, color 0.14s ease;
      touch-action: none;
    }
    .pill:hover {
      background: var(--hover);
      transform: translateY(-1px);
    }
    .pill:active { cursor: grabbing; transform: scale(0.97); }
    .pill[data-mode="video"]:hover { border-color: var(--accent-border); color: var(--accent); }
    .pill[data-mode="audio"]:hover { border-color: var(--ok-border); color: var(--ok); }
    .pill[data-mode="image"]:hover { border-color: var(--warn-border); color: var(--warn); }
    .pill svg { flex-shrink: 0; }

    .sep {
      width: 1px;
      height: 18px;
      background: var(--border);
      margin: 0 2px;
    }

    .icon-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border: 1px solid transparent;
      border-radius: 7px;
      background: transparent;
      color: var(--fg-sub);
      cursor: pointer;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .icon-btn:hover, .icon-btn.active {
      background: var(--hover);
      color: var(--fg);
    }
    .badge-num {
      position: absolute;
      top: 1px;
      right: 1px;
      min-width: 14px;
      height: 14px;
      padding: 0 3px;
      border-radius: 99px;
      background: #2563eb;
      color: #fff;
      font-size: 9.5px;
      font-weight: 700;
      display: none;
      align-items: center;
      justify-content: center;
    }
    .badge-num.show { display: inline-flex; }
    .alert-dot {
      position: absolute;
      top: 3px;
      right: 3px;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--warn);
      display: none;
    }
    .alert-dot.show { display: block; }

    /* Version Mismatch / Update Banner inside Drawer */
    .ver-alert {
      display: none;
      align-items: flex-start;
      gap: 7px;
      padding: 7px 9px;
      border-radius: 8px;
      background: var(--warn-soft);
      border: 1px solid var(--warn-border);
      color: var(--warn);
      font-size: 11.5px;
      line-height: 1.4;
    }
    .ver-alert.show { display: flex; }
    .ver-alert-text { flex: 1; min-width: 0; word-break: break-word; }
    .ver-alert-action {
      flex-shrink: 0;
      padding: 0;
      border: 0;
      color: inherit;
      background: transparent;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .ver-alert-close {
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      font-size: 13px;
      line-height: 1;
      padding: 0 2px;
      opacity: 0.8;
    }
    .ver-alert-close:hover { opacity: 1; }

    /* Sniffed Streams List inside Drawer */
    .sniff-section {
      display: none;
      flex-direction: column;
      gap: 6px;
    }
    .sniff-section.show { display: flex; }
    .sniff-toggle {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: none;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11px;
      font-weight: 600;
      padding: 0;
      cursor: pointer;
    }
    .sniff-toggle:hover { color: var(--fg); }
    .sniff-pill {
      padding: 0 5px;
      border-radius: 99px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 10px;
      font-weight: 700;
    }
    .sniff-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 148px;
      overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: var(--border) transparent;
    }
    .sniff-list.collapsed { display: none; }
    .sniff-item {
      padding: 6px 8px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .sniff-kind {
      font-family: ui-monospace, Consolas, monospace;
      font-size: 9.5px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      flex-shrink: 0;
      text-transform: uppercase;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .sniff-kind.audio { background: var(--ok-soft); color: var(--ok); }
    .sniff-kind.gif { background: var(--warn-soft); color: var(--warn); }
    .sniff-kind.hls { background: var(--accent-soft); color: var(--accent); }
    .sniff-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .sniff-name {
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sniff-meta {
      font-size: 10px;
      color: var(--fg-sub);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sniff-acts { display: flex; gap: 3px; flex-shrink: 0; }
    .mini-btn {
      height: 22px;
      padding: 0 7px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .mini-btn:hover { background: var(--hover); }
    .mini-btn.primary {
      background: var(--accent-btn);
      border-color: var(--accent-btn);
      color: #fff;
    }
    .mini-btn.primary:hover { filter: brightness(1.08); }

    /* Hint strip on first open */
    .tip {
      font-size: 11px;
      color: var(--fg-sub);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 4px 10px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.08);
    }
    .tip.hidden { display: none; }

    /* Expandable Mini Drawer (dynamically synced to exact .bar width) */
    .drawer {
      width: 368px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      padding: 12px;
      display: none;
      flex-direction: column;
      gap: 10px;
      backdrop-filter: blur(12px);
    }
    .drawer.open { display: flex; }

    .drawer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .status-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 99px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      color: var(--accent);
    }
    .status-chip.boost { color: var(--ok); }
    .status-chip.standalone { color: var(--accent); }
    .mini-actions { display: flex; gap: 4px; }

    .seg-bar {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 3px;
      padding: 3px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
    }
    .seg {
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 4px;
      cursor: pointer;
    }
    .seg.active {
      background: var(--bg);
      color: var(--fg);
      box-shadow: 0 1px 2px rgba(0,0,0,0.08);
    }

    .batch-box { display: flex; flex-direction: column; gap: 6px; }
    .batch-box textarea {
      width: 100%;
      resize: vertical;
      min-height: 54px;
      max-height: 120px;
      padding: 7px 9px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--fg);
      font: 12px/1.4 inherit;
      outline: none;
    }
    .batch-box textarea:focus { border-color: var(--accent); }
    .batch-row { display: flex; gap: 6px; }
    .btn {
      flex: 1;
      height: 29px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--fg);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn.primary {
      background: var(--accent-btn);
      border-color: var(--accent-btn);
      color: #fff;
    }
    .btn:hover { filter: brightness(1.06); }

    .tasks-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 600;
      color: var(--fg-sub);
    }
    .text-btn {
      border: none;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11px;
      cursor: pointer;
      padding: 2px 4px;
    }
    .text-btn:hover { color: var(--fg); }

    .task-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 200px;
      overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: var(--border) transparent;
    }
    .task-item {
      padding: 7px 9px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 3px;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .task-item.clickable {
      cursor: pointer;
    }
    .task-item.clickable:hover {
      background: var(--hover);
      border-color: var(--accent-border);
    }
    .task-item.done:hover {
      border-color: var(--ok-border);
    }
    .task-item.armed {
      border-color: var(--err-border);
      background: var(--err-soft);
    }
    .task-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .task-name {
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
      flex: 1;
    }
    .task-st {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 99px;
      flex-shrink: 0;
    }
    .task-st.done { background: var(--ok-soft); color: var(--ok); }
    .task-st.running, .task-st.queued { background: var(--accent-soft); color: var(--accent); }
    .task-st.pausing, .task-st.paused { background: var(--warn-soft); color: var(--warn); }
    .task-action { color: var(--accent); font-weight: 600; flex-shrink: 0; border-radius: 5px; }
    .task-action:hover { background: var(--accent-soft); }
    .task-action:disabled { opacity: .55; cursor: wait; }
    .task-st.failed { background: var(--err-soft); color: var(--err); }
    .task-st.armed { background: var(--err-soft); color: var(--err); }
    .task-st.canceled { background: rgba(148,163,184,0.2); color: var(--fg-sub); }
    .task-sub {
      font-size: 11px;
      color: var(--fg-sub);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .empty {
      font-size: 11.5px;
      color: var(--fg-sub);
      text-align: center;
      padding: 14px 8px;
    }

    /* A light viewfinder rim with four stronger corner marks. */
    .highlight {
      position: fixed;
      z-index: 2147483645;
      pointer-events: none;
      display: none;
      border-radius: 13px;
      box-shadow: inset 0 0 0 1.5px var(--drag), inset 0 0 0 2.5px #ffffff90,
                  inset 0 0 24px color-mix(in srgb, var(--drag) 20%, transparent),
                  0 0 0 1px #ffffffa6, 0 2px 10px #040b1933;
      background: linear-gradient(135deg, color-mix(in srgb, var(--drag-light) 13%, transparent),
                  transparent 42% 58%, color-mix(in srgb, var(--drag) 11%, transparent));
    }
    .highlight::before {
      content: "";
      position: absolute;
      inset: -1px;
      border: 4px solid var(--drag);
      border-radius: inherit;
      --arm: min(22px, 25%);
      --corner: linear-gradient(#000 0 0);
      mask: var(--corner) top left, var(--corner) top right, var(--corner) bottom left, var(--corner) bottom right;
      mask-size: var(--arm) var(--arm);
      mask-repeat: no-repeat;
    }
    .highlight.show { display: block; }
    .highlight.pulse {
      transform: scale(1.015);
      opacity: 0;
      transition: transform 0.24s ease, opacity 0.24s ease;
    }
    .hl-tag {
      position: absolute;
      top: -34px;
      max-width: min(260px, 100vw - 16px);
      padding: 5px 11px;
      border-radius: 9px;
      background: linear-gradient(110deg, color-mix(in srgb, var(--drag) 42%, #111827), #111827ee);
      border: 1px solid #ffffff40;
      color: #fff;
      font-size: 12px;
      line-height: 16px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    }
    .hl-tag::before {
      content: ""; display: inline-block; margin: 0 7px 1px 0;
      width: 7px; height: 7px; border-radius: 50%; background: var(--drag-light);
    }
    .hl-tag.below { top: auto; bottom: -34px; }
    .hl-tag.inside { top: 8px; }
    .drag-trail {
      position: fixed; left: 0; top: 0;
      overflow: visible; pointer-events: none;
      z-index: 2147483646; color: var(--drag);
    }
    .drag-trail path { pointer-events: none; }

    /* Cursor preview. Only local text and the existing action icon. */
    .ghost {
      position: fixed;
      left: 0;
      top: 0;
      z-index: 2147483647;
      pointer-events: none;
      display: none;
      align-items: center;
      gap: 10px;
      width: max-content;
      max-width: calc(100vw - 16px);
      padding: 9px 14px 9px 10px;
      border-radius: 15px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--fg);
      line-height: 1.4;
      box-shadow: 0 2px 5px #07112324, 0 10px 28px -4px #07112352;
      font-variant-numeric: tabular-nums;
    }
    .ghost.show { display: inline-flex; }
    .ghost-icon {
      display: grid; place-items: center; flex-shrink: 0;
      width: 34px; height: 34px; border-radius: 11px;
      background: linear-gradient(145deg, var(--drag-light) -45%, var(--drag) 72%);
      color: white;
      box-shadow: inset 0 1px #ffffff48, 0 2px 5px #11182721;
    }
    .ghost-icon svg { width: 20px; height: 20px; }
    .ghost-copy { min-width: 0; }
    .ghost-copy > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #ghost-detail { font-size: 13.5px; font-weight: 650; }
    #ghost-action { font-size: 11.5px; color: var(--fg-sub); margin-top: 1px; }
    .ghost.waiting { padding: 6px 11px 6px 7px; border-radius: 11px; }
    .ghost.waiting .ghost-icon { width: 24px; height: 24px; border-radius: 7px; background: var(--fg-sub); }
    .ghost.waiting svg { width: 15px; height: 15px; }
    .ghost.waiting #ghost-detail { display: none; }
    .ghost.waiting #ghost-action { font-size: 12px; margin: 0; }

    /* Non-intrusive Bottom-Right Toast */
    .toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 2147483647;
      pointer-events: auto;
      display: flex;
      align-items: flex-start;
      gap: 9px;
      min-width: 230px;
      max-width: 340px;
      padding: 10px 13px;
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 10px;
      box-shadow: var(--shadow);
      opacity: 0;
      transform: translateY(10px);
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); pointer-events: auto; }
    .toast.clickable { cursor: pointer; }
    .toast.clickable:hover { border-color: var(--ok-border); }
    .toast-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 5px; flex-shrink: 0; background: var(--ok); }
    .toast-dot.err { background: var(--err); }
    .toast-dot.busy { background: var(--accent); }
    .toast-body { min-width: 0; flex: 1; }
    .toast-title { font-size: 12.5px; font-weight: 600; }
    .toast-sub { font-size: 11.5px; color: var(--fg-sub); margin-top: 2px; word-break: break-word; }
    .toast.clickable {
      min-width: min(286px, 100vw - 40px);
      max-width: min(394px, 100vw - 40px);
      padding: 14px 17px; gap: 12px;
      align-items: center;
      border-radius: 15px;
      line-height: 1.45;
    }
    .toast.clickable .toast-title { font-size: 14.5px; font-weight: 650; }
    .toast.clickable .toast-sub {
      font-size: 13px; margin-top: 3px; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .toast.clickable .toast-dot {
      display: grid; place-items: center;
      width: 34px; height: 34px; margin: 0; border-radius: 50%;
      background: var(--ok-soft); color: var(--ok);
    }
    .toast.clickable .toast-dot::after {
      content: ""; width: 13px; height: 7px;
      border: solid currentColor; border-width: 0 0 2.5px 2.5px;
      transform: translateY(-2px) rotate(-45deg);
    }
    @media (prefers-reduced-motion: reduce) {
      .highlight.pulse, .toast { transition: none; transform: none; }
      .drag-trail { display: none; }
    }
  `;

  function detectTheme(pref) {
    if (pref === "dark" || pref === "light") return pref;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function createThemeIcon(resolved) {
    if (resolved === "dark") {
      return svgIcon(
        "0 0 24 24",
        14,
        [
          ["circle", { cx: 12, cy: 12, r: 4 }],
          [
            "path",
            {
              d: "M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
            }
          ]
        ],
        "1.95"
      );
    }
    return svgIcon("0 0 24 24", 14, [["path", { d: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" }]], "1.95");
  }

  function applyTheme(pref = currentThemePref) {
    currentThemePref = pref || "auto";
    if (!shadow) return;
    const resolved = detectTheme(currentThemePref);
    const root = shadow.getElementById("root");
    if (root) root.dataset.theme = resolved;
    const btn = shadow.getElementById("btn-theme");
    if (btn) {
      btn.replaceChildren(createThemeIcon(resolved));
      const label = resolved === "dark" ? "切换到浅色模式" : "切换到暗夜模式";
      btn.title = currentThemePref === "auto" ? `${label}（当前跟随系统）` : label;
      btn.setAttribute("aria-label", label);
    }
  }

  function clampDockPos(pos) {
    const barW = shadow?.getElementById("bar")?.getBoundingClientRect().width || 370;
    const maxRight = Math.max(8, window.innerWidth - Math.min(barW, window.innerWidth - 16) - 8);
    const maxTop = Math.max(8, window.innerHeight - 52);
    const right = Number.isFinite(pos?.right) ? pos.right : 20;
    const top = Number.isFinite(pos?.top) ? pos.top : 16;
    return {
      right: Math.round(Math.max(8, Math.min(maxRight, right))),
      top: Math.round(Math.max(8, Math.min(maxTop, top)))
    };
  }

  function applyDockPosition() {
    if (!shadow) return;
    const dock = shadow.getElementById("dock");
    if (!dock) return;
    dockPos = clampDockPos(dockPos);
    dock.style.right = `${dockPos.right}px`;
    dock.style.top = `${dockPos.top}px`;
  }

  function formatBytesShort(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function shortStreamLabel(url, fallbackExt = "") {
    try {
      const u = new URL(url);
      const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
      if (seg && seg.length >= 3) return seg.length > 42 ? seg.slice(0, 39) + "..." : seg;
      return `${u.hostname}${fallbackExt ? "." + fallbackExt : ""}`;
    } catch {
      return url.slice(0, 40);
    }
  }

  function shortHost(url) {
    try {
      return new URL(url).hostname;
    } catch {
      return "";
    }
  }

  function syncDrawerWidth() {
    if (!shadow) return;
    const bar = shadow.getElementById("bar");
    const drawer = shadow.getElementById("drawer");
    if (!bar || !drawer) return;
    const rect = bar.getBoundingClientRect();
    if (rect.width > 0) {
      drawer.style.width = `${rect.width}px`;
    }
  }

  function revealTaskInManager(task) {
    if (!task) return;
    const category = task.media_hint === "file" ? "file" : task.mode || (task.audio_only ? "audio" : task.as_gif ? "image" : "video");
    sendMsg({
      type: "UNIDL_REVEAL_TASK",
      id: task.id,
      source: task.source,
      downloadId: task.downloadId,
      category,
      filePath: Array.isArray(task.files) ? task.files[0] || "" : ""
    }).then((resp) => {
      if (!resp?.ok) {
        showToast("无法打开文件", resp?.error || "文件可能已被移动或删除", "err", 3600);
      } else if (resp?.warning) {
        showToast("已打开下载目录", resp.warning, "ok", 3400);
      }
    });
  }

  function showToast(title, detail, kind = "ok", duration = 3400, onClick = null) {
    if (!shadow) return;
    const el = shadow.getElementById("toast");
    const dot = shadow.getElementById("toast-dot");
    shadow.getElementById("toast-title").textContent = title;
    shadow.getElementById("toast-sub").textContent = detail || "";
    dot.className = `toast-dot ${kind === "err" ? "err" : kind === "busy" ? "busy" : ""}`;
    el.classList.toggle("clickable", typeof onClick === "function");
    el.onclick =
      typeof onClick === "function"
        ? () => {
            el.classList.remove("show");
            onClick();
          }
        : null;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    if (duration > 0) {
      toastTimer = setTimeout(() => {
        el.classList.remove("show");
        el.onclick = null;
      }, duration);
    }
  }

  function sendMsg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: "扩展无响应" });
        }
      });
    });
  }

  async function triggerDownload(payload, badgeLabel) {
    const modeLabel = MODE_META[payload.mode]?.label || "媒体";
    showToast(`正在处理 · ${modeLabel}`, badgeLabel || "正在解析并启动下载...", "busy", 0);
    const resp = await sendMsg({ type: "UNIDL_DROP_DOWNLOAD", payload });
    if (resp.canceled) return showToast("已取消任务", "", "ok", 2200);
    if (resp.ok) {
      const clickHandler = resp.revealTask ? () => revealTaskInManager(resp.revealTask) : null;
      showToast(
        resp.label || `已开始下载 · ${modeLabel}`,
        resp.detail || `共 ${resp.count || 1} 个文件`,
        "ok",
        clickHandler ? 5000 : 3200,
        clickHandler
      );
      refreshState();
    } else {
      showToast(`${modeLabel}下载提示`, resp.error || "未能下载该目标", "err", 4800);
    }
  }

  function taskAction(action, label, task = {}) {
    const btn = el("button", { type: "button", className: "text-btn task-action", text: label, title: label });
    btn.onclick = async (ev) => {
      ev.stopPropagation(); // The row itself arms cancellation.
      btn.disabled = true;
      if (task.id) cancelArmUntil.delete(task.id);
      else cancelArmUntil.clear();
      const res = await sendMsg({ type: "UNIDL_TASK_ACTION", id: task.id, source: task.source, action });
      if (!res.ok) showToast("操作失败", res.error, "err", 3800);
      else if (res.detail) showToast(label, res.detail, "ok", action === "refresh" ? 6000 : 2200);
      await refreshState();
      btn.disabled = false;
    };
    return btn;
  }

  function renderState(state) {
    if (!shadow || !state?.ok) return;
    lastState = state;
    // A delayed task poll may carry an old theme. Storage events own live changes.

    const isBoost = state.engineMode === "boost";
    const unavailable = state.engineMode === "unavailable";
    const dot = shadow.getElementById("mode-dot");
    dot.className = `mode-dot ${isBoost ? "boost" : ""}`;
    dot.title = isBoost
      ? `本地加速已自动连接 (udl v${state.daemon?.version || ""})`
      : unavailable ? state.connectionError : `独立模式（零配置浏览器内置引擎 · 已嗅探 ${state.sniffedCount || 0} 条流）`;

    const badge = shadow.getElementById("active-badge");
    if (state.activeCount > 0) {
      badge.textContent = String(state.activeCount);
      badge.classList.add("show");
    } else {
      badge.classList.remove("show");
    }

    const chip = shadow.getElementById("status-chip");
    chip.className = `status-chip ${isBoost ? "boost" : "standalone"}`;
    chip.textContent = isBoost
      ? `● 本地加速 v${state.daemon?.version || ""}`
      : unavailable ? "● 服务未连接" : `● 独立模式 · 嗅探 ${state.sniffedCount || 0} 流`;
    chip.title = state.connectionError || "";

    // Version mismatch / remote update alert
    const alertInfo = state.versionMismatch || state.remoteUpdate || null;
    const alertEl = shadow.getElementById("ver-alert");
    const alertTxt = shadow.getElementById("ver-alert-text");
    const alertAction = shadow.getElementById("ver-alert-action");
    const alertDot = shadow.getElementById("update-dot");
    const showAlert = Boolean(alertInfo && !alertInfo.dismissed && alertInfo.key !== dismissedAlertKey);
    alertDot.classList.toggle("show", showAlert && !state.activeCount);
    alertEl.classList.toggle("show", showAlert);
    if (showAlert) {
      const open = alertInfo.action ? async () => {
        const result = await sendMsg({ type: "UNIDL_OPEN_UPDATE", action: alertInfo.action });
        if (!result.ok) showToast("请手动打开", result.error, "err", 7000);
      } : null;
      alertTxt.textContent = alertInfo.message;
      alertAction.hidden = !open;
      alertAction.textContent = alertInfo.label;
      alertAction.onclick = open;
      if (alertInfo.announce && !shadow.getElementById("toast").classList.contains("show")) {
        const title = alertInfo.kind === "reload" ? "插件文件已就绪"
          : alertInfo.kind === "daemon_outdated" ? "本机服务版本较旧" : "插件有可用更新";
        showToast(open ? title + " · " + alertInfo.label : title, alertInfo.message, "ok", 6200, open);
      }
    }

    // Render sniffed streams list for current page (pure DOM, zero innerHTML)
    const streams = Array.isArray(state.sniffedStreams) ? state.sniffedStreams : [];
    const sniffSec = shadow.getElementById("sniff-section");
    const sniffCountEl = shadow.getElementById("sniff-count");
    const sniffList = shadow.getElementById("sniff-list");
    if (sniffSec && sniffList && sniffCountEl) {
      sniffSec.classList.toggle("show", streams.length > 0);
      sniffCountEl.textContent = String(streams.length);
      sniffList.classList.toggle("collapsed", !sniffExpanded);
      sniffList.replaceChildren();
      for (const s of streams.slice(0, 12)) {
        const kindLabel = s.kind === "hls" ? "HLS" : (s.ext || s.kind || "MEDIA").toUpperCase().slice(0, 5);
        const sizeStr = formatBytesShort(s.size);
        const hostStr = shortHost(s.url);
        const metaStr = [sizeStr || (s.kind === "hls" ? "M3U8 流" : "直链"), hostStr].filter(Boolean).join(" · ");

        const dlBtn = el("button", { className: "mini-btn primary", type: "button", text: "下载" });
        dlBtn.onclick = async () => {
          const mode = s.kind === "audio" ? "audio" : s.kind === "gif" ? "image" : "video";
          showToast("开始下载嗅探流", shortStreamLabel(s.url, s.ext), "busy", 0);
          const res = await sendMsg({
            type: "UNIDL_DOWNLOAD_SNIFFED",
            stream: s,
            mode,
            pageUrl: location.href,
            title: document.title
          });
          if (res?.canceled) return showToast("已取消任务", "", "ok", 2200);
          if (res?.ok) {
            showToast(res.label || "已开始下载", res.detail || shortStreamLabel(s.url, s.ext), "ok", 3200);
            refreshState();
          } else {
            showToast("嗅探流下载失败", res?.error || "未能下载该媒体流", "err", 4200);
          }
        };

        const acts = [dlBtn];
        if (s.kind === "video" || s.kind === "hls") {
          const audBtn = el("button", { className: "mini-btn", type: "button", text: "音频", title: "仅提取音轨" });
          audBtn.onclick = async () => {
            showToast("正在提取音频", shortStreamLabel(s.url, s.ext), "busy", 0);
            const res = await sendMsg({
              type: "UNIDL_DOWNLOAD_SNIFFED",
              stream: s,
              mode: "audio",
              pageUrl: location.href,
              title: document.title
            });
            if (res?.canceled) return showToast("已取消任务", "", "ok", 2200);
            if (res?.ok) {
              showToast(res.label || "已开始提取音频", res.detail || "", "ok", 3200);
              refreshState();
            } else {
              showToast("提取音频失败", res?.error || "请检查流类型", "err", 4200);
            }
          };
          acts.push(audBtn);
        }

        const copyBtn = el("button", { className: "mini-btn", type: "button", text: "复制", title: "复制媒体流直链" });
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(s.url);
            showToast("已复制媒体流链接", shortStreamLabel(s.url, s.ext), "ok", 2200);
          } catch {
            showToast("复制失败", "请确认页面允许剪贴板访问", "err", 2600);
          }
        };
        acts.push(copyBtn);

        const item = el("div", { className: "sniff-item", title: s.url }, [
          el("span", { className: `sniff-kind ${s.kind || "video"}`, text: kindLabel }),
          el("div", { className: "sniff-info" }, [
            el("div", { className: "sniff-name", text: shortStreamLabel(s.url, s.ext) }),
            el("div", { className: "sniff-meta", text: metaStr })
          ]),
          el("div", { className: "sniff-acts" }, acts)
        ]);
        sniffList.appendChild(item);
      }
    }

    // Sync mode preference segments
    const pref = state.settings?.modePref || "auto";
    shadow.querySelectorAll(".seg[data-pref]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.pref === pref);
    });

    // Render recent tasks (pure DOM APIs, zero innerHTML for Trusted Types compatibility)
    const listEl = shadow.getElementById("task-list");
    listEl.replaceChildren();
    const tasks = state.tasks || [];
    const bulk = shadow.getElementById("task-bulk");
    bulk.replaceChildren();
    if (tasks.filter(t => t.can_pause).length > 1) bulk.append(taskAction("pause-all", "全部暂停"));
    if (tasks.filter(t => t.can_resume).length > 1) bulk.append(taskAction("resume-all", "全部继续"));
    if (!tasks.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "拖到媒体或帖子，看到高亮后松手下载";
      listEl.appendChild(empty);
      return;
    }
    const now = Date.now();
    for (const [k, exp] of cancelArmUntil) {
      if (exp <= now) cancelArmUntil.delete(k);
    }
    const statusText = { queued: "排队", running: "下载中", pausing: "暂停中", paused: "已暂停", done: "完成", failed: "失败", canceled: "已取消" };
    for (const t of tasks.slice(0, 8)) {
      const isActive = ["queued", "running", "pausing", "paused"].includes(t.status);
      const isDone = t.status === "done";
      const isArmed = isActive && (cancelArmUntil.get(t.id) || 0) > Date.now();

      const row = document.createElement("div");
      row.className = `task-item${isDone || isActive ? " clickable" : ""}${isDone ? " done" : ""}${isArmed ? " armed" : ""}`;
      if (isDone) {
        row.title = "点击打开文件管理器查看文件";
      } else if (isActive) {
        row.title = isArmed ? "再次点击以取消此任务" : "点击两次取消此任务";
      }

      const top = document.createElement("div");
      top.className = "task-top";
      const name = document.createElement("div");
      name.className = "task-name";
      const file = t.media_hint === "file" || t.mode === "file";
      name.textContent = t.title || (file ? shortStreamLabel(t.url || "", "文件") : t.url) || (file ? "文件" : "媒体");
      name.title = t.url || "";
      const st = document.createElement("span");
      st.className = `task-st ${isArmed ? "armed" : t.status || "running"}`;
      const pct = isActive && t.status !== "queued" && typeof t.progress === "number" ? ` ${Math.round(t.progress)}%` : "";
      st.textContent = isArmed ? "再点取消" : (statusText[t.status] || t.status) + pct;
      top.appendChild(name);
      top.appendChild(st);
      if (t.can_pause) top.append(taskAction("pause", "暂停", t));
      if (t.can_resume) top.append(taskAction("resume", "继续", t));
      if (t.can_retry && !t.refresh_pending) top.append(taskAction("retry", "重试", t));
      if (t.can_refresh || t.refresh_pending) top.append(taskAction("refresh", t.refresh_pending ? "取消换链" : "换链接", t));

      const sub = document.createElement("div");
      sub.className = "task-sub";
      const srcTag = file ? "文件" : t.source === "boost" ? "本地加速" : "独立模式";
      if (t.refresh_pending) {
        sub.textContent = file ? "请在 30 秒内再次点击同一文件的链接" : "请在 30 秒内回到原页面，重新拖到同一媒体";
      } else if (t.status === "failed") {
        sub.textContent = t.error || "失败";
      } else if (isDone) {
        sub.textContent = `${srcTag} · 点击在文件管理器中查看`;
      } else if (isActive) {
        sub.textContent = isArmed
          ? "已选中，再次点击立即取消"
          : t.message || `${srcTag} · ${t.engine_used || "auto"} · 点两次取消`;
      } else {
        sub.textContent = `${srcTag} · ${t.engine_used || "auto"}${t.message ? " · " + t.message : ""}`;
      }

      sub.title = isActive ? sub.textContent + " · 点击两次取消任务" : sub.textContent;
      if (isDone) {
        row.onclick = () => revealTaskInManager(t);
      } else if (isActive) {
        row.onclick = async () => {
          const until = cancelArmUntil.get(t.id) || 0;
          if (until > Date.now()) {
            cancelArmUntil.delete(t.id);
            const res = await sendMsg({ type: "UNIDL_CANCEL_TASK", id: t.id, source: t.source });
            if (res.ok) showToast("已取消任务", t.title || t.url || "", "ok", 2200);
            else showToast("未能取消任务", res.error, "err", 3200);
            refreshState();
          } else {
            cancelArmUntil.set(t.id, Date.now() + 2600);
            if (lastState) renderState(lastState);
            setTimeout(() => {
              if ((cancelArmUntil.get(t.id) || 0) <= Date.now()) {
                cancelArmUntil.delete(t.id);
                if (isOpen && lastState) renderState(lastState);
              }
            }, 2650);
          }
        };
      }
      row.appendChild(top);
      row.appendChild(sub);
      listEl.appendChild(row);
    }
  }

  async function refreshState(force = false) {
    if (!isOpen) return;
    const current = shadow;
    const state = await sendMsg({ type: "UNIDL_GET_STATE", force });
    if (state?.ok && current === shadow) renderState(state);
  }

  // -------------------------------------------------------------------------
  // Drag-to-Element Controller
  // -------------------------------------------------------------------------

  // A short, tapered stroke. Sample at most once per paint. Expiration is
  // independent of hit testing so a stationary pointer costs no extra DOM reads.
  function makeTrail(root, x, y) {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;
    const count = 15, lifetime = 185;
    const trace = svgIcon("0 0 1 1", 1, Array.from({ length: count }, () => ["path", {}]));
    trace.setAttribute("class", "drag-trail");
    trace.setAttribute("aria-hidden", "true");
    root.appendChild(trace);
    const points = [{ x, y, t: performance.now() }];
    let frame = 0;
    function paint() {
      frame = 0;
      const cutoff = performance.now() - lifetime;
      while (points.length && points[0].t <= cutoff) points.shift();
      for (let i = 0; i < count; i++) {
        const path = trace.children[i];
        const a = points[i], b = points[i + 1];
        if (!b) {
          path.removeAttribute("d");
          continue;
        }
        const prev = points[i - 1] || a;
        const end = i + 2 === points.length ? b : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const k = Math.min(1, (b.t - cutoff) / lifetime) * Math.sqrt((i + 1) / (points.length - 1));
        path.setAttribute("d", "M" + (prev.x + a.x) / 2 + " " + (prev.y + a.y) / 2 +
          " Q" + a.x + " " + a.y + " " + end.x + " " + end.y);
        path.setAttribute("stroke-width", String(1 + 4 * k));
        path.setAttribute("opacity", String(0.87 * k));
      }
      if (points.length > 1) frame = requestAnimationFrame(paint);
    }
    return {
      move(x, y) {
        points.push({ x, y, t: performance.now() });
        if (points.length > count + 1) points.shift();
        if (!frame) frame = requestAnimationFrame(paint);
      },
      stop() {
        if (frame) cancelAnimationFrame(frame);
        trace.remove();
      }
    };
  }

  function setupActionPillDrag(pill) {
    const mode = pill.dataset.mode;
    const meta = MODE_META[mode];

    pill.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || cancelActiveDrag) return;
      ev.preventDefault();
      ev.stopPropagation();

      const startX = ev.clientX;
      const startY = ev.clientY;
      let dragging = false;
      let currentTarget = null;
      let rafId = null;
      let lastX = startX;
      let lastY = startY;

      const dock = shadow.getElementById("dock");
      const cancelLabel = shadow.getElementById("cancel-label");
      const ghost = shadow.getElementById("ghost");
      const detail = shadow.getElementById("ghost-detail");
      const action = shadow.getElementById("ghost-action");
      const root = shadow.getElementById("root");
      let trail = null;
      let previewWidth = 0, previewHeight = 0, tagWidth = 0;
      const hl = shadow.getElementById("highlight");
      const hlTag = shadow.getElementById("hl-tag");
      const tip = shadow.getElementById("tip");
      if (tip) tip.classList.add("hidden");

      const positionPreview = (description) => {
        const hint = meta.label + (description ? " · 松手下载" : " · 拖到媒体或帖子");
        if (!previewWidth || detail.textContent !== description || action.textContent !== hint) {
          ghost.classList.toggle("waiting", !description);
          detail.textContent = description;
          action.textContent = hint;
          previewWidth = ghost.offsetWidth;
          previewHeight = ghost.offsetHeight;
        }
        const place = (point, extent, limit) => Math.max(8, Math.min(limit - extent - 8,
          point + extent + 24 <= limit ? point + 16 : point - extent - 14));
        const x = place(lastX, previewWidth, innerWidth), y = place(lastY, previewHeight, innerHeight);
        ghost.style.transform = "translate3d(" + x + "px," + y + "px,0)";
      };

      const updateHighlight = () => {
        rafId = null;
        if (!dragging) return;
        currentTarget = null;
        const bounds = dock.getBoundingClientRect();
        const overDock = lastX >= bounds.left && lastX <= bounds.right &&
                         lastY >= bounds.top && lastY <= bounds.bottom;
        dock.classList.toggle("over-cancel", overDock);
        ghost.classList.toggle("show", !overDock);
        const label = overDock ? "松手取消" : "拖动到此处取消";
        if (cancelLabel.textContent !== label) cancelLabel.textContent = label;
        if (overDock) {
          hl.classList.remove("show");
          return;
        }
        const resolved = resolveTargetAtPoint(lastX, lastY, mode);
        if (!resolved?.rect || resolved.rect.width < 2 || resolved.rect.height < 2) {
          hl.classList.remove("show");
          positionPreview("");
          return;
        }

        currentTarget = resolved;
        const r = resolved.rect;
        const left = Math.max(0, r.left), top = Math.max(0, r.top);
        const bottom = Math.min(innerHeight, r.top + r.height);
        hl.style.left = left + "px";
        hl.style.top = top + "px";
        hl.style.width = Math.min(innerWidth - left, r.left + r.width - left) + "px";
        hl.style.height = (bottom - top) + "px";
        hlTag.classList.toggle("below", top < 38 && bottom <= innerHeight - 38);
        hlTag.classList.toggle("inside", top < 38 && bottom > innerHeight - 38);
        hl.classList.remove("pulse");
        hl.classList.add("show");
        if (!tagWidth || hlTag.textContent !== resolved.badge) {
          hlTag.textContent = resolved.badge;
          tagWidth = hlTag.offsetWidth;
        }
        hlTag.style.left = Math.min(Math.max(8 - left, 0), innerWidth - 8 - left - tagWidth) + "px";
        positionPreview(describeDrop(resolved, lastState?.engineMode));
      };

      const cleanup = () => {
        if (rafId !== null) cancelAnimationFrame(rafId);
        trail?.stop();
        cancelActiveDrag = null;
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("blur", cancelDrag);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("contextmenu", onCancel, true);
        dock.classList.remove("dragging-action", "over-cancel");
        cancelLabel.textContent = "拖动到此处取消";
        ghost.classList.remove("show");
        if (pill.hasPointerCapture?.(ev.pointerId)) pill.releasePointerCapture(ev.pointerId);
      };

      const cancelDrag = () => {
        dragging = false;
        currentTarget = null;
        hl.classList.remove("show");
        cleanup();
      };

      const beginDrag = () => {
        dragging = true;
        root.style.setProperty("--drag", meta.color);
        root.style.setProperty("--drag-light", meta.light);
        shadow.getElementById("ghost-icon").replaceChildren(pill.querySelector("svg").cloneNode(true));
        dock.classList.add("dragging-action");
        hl.classList.remove("pulse", "show");
      };
      const onMove = (mev) => {
        if (mev.pointerId !== ev.pointerId) return;
        lastX = mev.clientX;
        lastY = mev.clientY;
        if (!dragging) {
          if (Math.hypot(lastX - startX, lastY - startY) < 6) return;
          beginDrag();
          trail = makeTrail(root, startX, startY);
          // Keep pointer-up on the original button even when crossing an iframe.
          if (ev.isTrusted) {
            try { pill.setPointerCapture(ev.pointerId); } catch { /* pointer already released */ }
          }
        }
        if (rafId === null) rafId = requestAnimationFrame(() => {
          trail?.move(lastX, lastY);
          updateHighlight();
        });
      };

      const onUp = (uev) => {
        if (uev.pointerId !== ev.pointerId) return;
        uev.preventDefault();
        uev.stopPropagation();
        // The release can beat the scheduled frame, including a drag back to the bar.
        if (rafId !== null) cancelAnimationFrame(rafId);
        lastX = uev.clientX;
        lastY = uev.clientY;
        if (!dragging && Math.hypot(lastX - startX, lastY - startY) >= 6) beginDrag();
        try {
          if (dragging) updateHighlight();
        } finally {
          cleanup();
        }
        const dropTarget = currentTarget;

        if (!dragging) {
          // Quick click fallback -> download current page's media for this mode
          hl.classList.remove("show");
          triggerDownload(
            { mode, targetKind: "page", url: location.href, pageUrl: location.href, title: document.title },
            `当前页 ${meta.label}`
          );
          return;
        }

        if (!dropTarget) {
          hl.classList.remove("show");
          return;
        }

        // Visual drop confirmation pulse
        hl.classList.add("pulse");
        setTimeout(() => { if (hl.classList.contains("pulse")) hl.classList.remove("show", "pulse"); }, 250);

        try {
          const payload = finalizePayload(dropTarget);
          if (payload) triggerDownload(payload, dropTarget.badge);
        } catch (err) {
          showToast(`${meta.label}捕获失败`, err.message || String(err), "err", 4200);
        }
      };

      const onCancel = (cev) => {
        if (cev.type === "pointercancel" && cev.pointerId !== ev.pointerId) return;
        if (cev.type === "contextmenu") cev.preventDefault();
        cancelDrag();
      };

      const onKey = (kev) => {
        if (kev.key === "Escape") {
          kev.preventDefault();
          cancelDrag();
        }
      };

      cancelActiveDrag = cancelDrag;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("blur", cancelDrag);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("contextmenu", onCancel, true);
    });
  }

  function setupGripDrag(grip) {
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startRight = dockPos.right;
      const startTop = dockPos.top;

      const onMove = (mev) => {
        const dx = mev.clientX - startX;
        const dy = mev.clientY - startY;
        dockPos = clampDockPos({ right: startRight - dx, top: startTop + dy });
        applyDockPosition();
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        const saved = { right: Math.round(dockPos.right), top: Math.round(dockPos.top) };
        chrome.storage?.local?.set({ dockPos: saved }).catch?.(() => {});
      };
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
    });
  }

  // -------------------------------------------------------------------------
  // Pure DOM / SVG Helpers (Zero innerHTML -> 100% Trusted Types CSP Safe)
  // -------------------------------------------------------------------------

  const SVG_NS = "http://www.w3.org/2000/svg";

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function svgIcon(viewBox, size, shapes, strokeWidth = "2", filled = false) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", filled ? "currentColor" : "none");
    if (!filled) {
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", String(strokeWidth));
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
    }
    for (const [tag, attrs] of shapes) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      svg.appendChild(n);
    }
    return svg;
  }

  // -------------------------------------------------------------------------
  // Mount / Unmount Dock
  // -------------------------------------------------------------------------

  function mountDock({ theme, dockPos: initialPos }) {
    if (hostEl && hostEl.isConnected) return;
    if (hostEl && !hostEl.isConnected) unmountDock();

    let themeReady = ["light", "dark", "auto"].includes(theme);
    if (themeReady) currentThemePref = theme;
    if (initialPos) dockPos = initialPos;
    const newHost = document.createElement("uni-dl-dock");
    newHost.id = HOST_ID;
    newHost.style.cssText =
      "position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;";

    // Legacy toggles without a preference must not paint in the system theme first.
    if (!themeReady) newHost.style.setProperty("visibility", "hidden", "important");
    const newShadow = newHost.attachShadow({ mode: "closed" });
    const styleEl = document.createElement("style");
    styleEl.textContent = DOCK_STYLES;
    newShadow.appendChild(styleEl);

    const gripSvg = svgIcon(
      "0 0 16 16",
      12,
      [
        ["circle", { cx: 5, cy: 4, r: 1.3 }],
        ["circle", { cx: 11, cy: 4, r: 1.3 }],
        ["circle", { cx: 5, cy: 8, r: 1.3 }],
        ["circle", { cx: 11, cy: 8, r: 1.3 }],
        ["circle", { cx: 5, cy: 12, r: 1.3 }],
        ["circle", { cx: 11, cy: 12, r: 1.3 }]
      ],
      "0",
      true
    );
    gripSvg.setAttribute("opacity", "0.65");

    const videoSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["rect", { x: 2.5, y: 5, width: 19, height: 14, rx: 2.5 }],
        ["polygon", { points: "10 9 15.5 12 10 15 10 9", fill: "currentColor", stroke: "none" }]
      ],
      "2.1"
    );

    const audioSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["path", { d: "M9 18V5l12-2v13" }],
        ["circle", { cx: 6, cy: 18, r: 3 }],
        ["circle", { cx: 18, cy: 16, r: 3 }]
      ],
      "2.1"
    );

    const imageSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["rect", { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }],
        ["circle", { cx: 8.5, cy: 9.5, r: 1.5 }],
        ["path", { d: "M21 15.5 16 10.5 6 20" }]
      ],
      "2.1"
    );

    const drawerSvg = svgIcon("0 0 24 24", 14, [["path", { d: "M4 7h16M4 12h16M4 17h10" }]], "2");
    const closeSvg = svgIcon("0 0 24 24", 14, [["path", { d: "M18 6 6 18M6 6l12 12" }]], "2.1");
    const dirSvg = svgIcon(
      "0 0 24 24",
      14,
      [["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }]],
      "1.9"
    );
    const gearSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["circle", { cx: 12, cy: 12, r: 3 }],
        [
          "path",
          {
            d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          }
        ]
      ],
      "1.9"
    );

    const root = el("div", { id: "root", className: "root", dataset: { theme: detectTheme(currentThemePref) } }, [
      el("div", { id: "highlight", className: "highlight" }, [el("span", { id: "hl-tag", className: "hl-tag" })]),
      el("div", { id: "ghost", className: "ghost" }, [
        el("span", { id: "ghost-icon", className: "ghost-icon" }),
        el("span", { className: "ghost-copy" }, [
          el("span", { id: "ghost-detail" }),
          el("span", { id: "ghost-action" })
        ])
      ]),
      el("div", { id: "dock", className: "dock" }, [
        el("div", { className: "cancel-zone" }, [
          svgIcon("0 0 24 24", 16, [
            ["circle", { cx: 12, cy: 12, r: 9 }],
            ["path", { d: "M9 9l6 6m0-6-6 6" }]
          ], "2"),
          el("span", { id: "cancel-label", text: "拖动到此处取消" })
        ]),
        el("div", { id: "bar", className: "bar" }, [
          el("div", { id: "grip", className: "grip", title: "按住移动工具条" }, [
            gripSvg,
            el("span", { id: "mode-dot", className: "mode-dot", title: "检测模式中..." })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "video" }, title: "按住拖动到视频/卡片上松手下载 · 单击下载当前页" }, [
            videoSvg,
            el("span", { text: "视频" })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "audio" }, title: "按住拖动到视频/音频上提取音轨 · 单击提取当前页" }, [
            audioSvg,
            el("span", { text: "音频" })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "image" }, title: "按住拖动到图片/动图/Canvas/SVG/图集上下载" }, [
            imageSvg,
            el("span", { text: "泛图片" })
          ]),
          el("span", { className: "sep" }),
          el("button", { id: "btn-theme", className: "icon-btn", type: "button", title: "切换暗夜模式" }, [
            createThemeIcon(detectTheme(currentThemePref))
          ]),
          el("button", { id: "btn-drawer", className: "icon-btn", type: "button", title: "队列、嗅探流、批量粘贴与引擎切换" }, [
            drawerSvg,
            el("span", { id: "active-badge", className: "badge-num" }),
            el("span", { id: "update-dot", className: "alert-dot" })
          ]),
          el("button", { id: "btn-close", className: "icon-btn", type: "button", title: "收起（点击扩展图标或 Alt+Shift+D 重新唤起）" }, [
            closeSvg
          ])
        ]),
        el("div", { id: "tip", className: "tip", text: "拖到媒体或帖子，看到高亮后松手下载" }),
        el("div", { id: "drawer", className: "drawer" }, [
          el("div", { className: "drawer-head" }, [
            el("span", { id: "status-chip", className: "status-chip", text: "● 检测中..." }),
            el("div", { className: "mini-actions" }, [
              el("button", { id: "btn-open-dir", className: "icon-btn", type: "button", title: "打开下载文件夹" }, [dirSvg]),
              el("button", { id: "btn-open-panel", className: "icon-btn", type: "button", title: "打开完整管理面板与设置" }, [gearSvg])
            ])
          ]),
          el("div", { id: "ver-alert", className: "ver-alert" }, [
            el("span", { id: "ver-alert-text", className: "ver-alert-text" }),
            el("button", { id: "ver-alert-action", className: "ver-alert-action", type: "button" }),
            el("button", { id: "btn-dismiss-alert", className: "ver-alert-close", type: "button", title: "忽略本次提醒", text: "×" })
          ]),
          el("div", { className: "seg-bar", role: "tablist", "aria-label": "下载引擎模式" }, [
            el("button", { className: "seg active", type: "button", dataset: { pref: "auto" }, text: "自动切换" }),
            el("button", { className: "seg", type: "button", dataset: { pref: "standalone" }, text: "纯浏览器" }),
            el("button", { className: "seg", type: "button", dataset: { pref: "local" }, text: "本机加速" })
          ]),
          el("div", { className: "batch-box" }, [
            el("textarea", { id: "batch-text", placeholder: "批量粘贴链接或抖音/小红书/B站分享文案..." }),
            el("div", { className: "batch-row" }, [
              el("button", { id: "btn-batch-video", className: "btn primary", type: "button", text: "批量下载" }),
              el("button", { id: "btn-batch-audio", className: "btn", type: "button", text: "仅音频" })
            ])
          ]),
          el("div", { id: "sniff-section", className: "sniff-section" }, [
            el("div", { className: "tasks-head" }, [
              el("button", { id: "btn-sniff-toggle", className: "sniff-toggle", type: "button" }, [
                el("span", { text: "本页已嗅探流" }),
                el("span", { id: "sniff-count", className: "sniff-pill", text: "0" })
              ]),
              el("button", { id: "btn-clear-sniff", className: "text-btn", type: "button", text: "清空" })
            ]),
            el("div", { id: "sniff-list", className: "sniff-list" })
          ]),
          el("div", { className: "tasks-head" }, [
            el("span", { text: "最近任务" }),
            el("span", { id: "task-bulk", className: "mini-actions" }),
            el("button", { id: "btn-clear", className: "text-btn", type: "button", text: "清空已完成" })
          ]),
          el("div", { id: "task-list", className: "task-list" })
        ])
      ]),
      el("div", { id: "toast", className: "toast" }, [
        el("span", { id: "toast-dot", className: "toast-dot" }),
        el("div", { className: "toast-body" }, [
          el("div", { id: "toast-title", className: "toast-title" }),
          el("div", { id: "toast-sub", className: "toast-sub" })
        ])
      ])
    ]);

    newShadow.appendChild(root);
    (document.documentElement || document.body).appendChild(newHost);
    hostEl = newHost;
    shadow = newShadow;
    applyDockPosition();

    // Wire draggable action buttons
    shadow.querySelectorAll(".pill[data-mode]").forEach(setupActionPillDrag);
    setupGripDrag(shadow.getElementById("grip"));

    shadow.getElementById("btn-close").onclick = () => unmountDock();

    shadow.getElementById("btn-theme").onclick = async () => {
      const next = detectTheme(currentThemePref) === "dark" ? "light" : "dark";
      applyTheme(next);
      await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { theme: next } });
    };

    shadow.getElementById("btn-drawer").onclick = () => {
      drawerOpen = !drawerOpen;
      if (drawerOpen) syncDrawerWidth();
      shadow.getElementById("drawer").classList.toggle("open", drawerOpen);
      shadow.getElementById("btn-drawer").classList.toggle("active", drawerOpen);
      shadow.getElementById("tip")?.classList.add("hidden");
      if (drawerOpen) {
        syncDrawerWidth();
        refreshState(true);
      }
    };

    shadow.querySelectorAll(".seg[data-pref]").forEach((btn) => {
      btn.onclick = async () => {
        const pref = btn.dataset.pref;
        await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { modePref: pref } });
        refreshState(true);
      };
    });

    shadow.getElementById("btn-open-dir").onclick = async () => {
      const res = await sendMsg({ type: "UNIDL_OPEN_DIR" });
      if (!res?.ok) {
        showToast("打开文件夹失败", res?.error || "请检查本机服务或下载目录设置", "err", 3600);
      } else if (res?.warning) {
        showToast("已打开下载页", res.warning, "ok", 2800);
      }
    };
    shadow.getElementById("btn-open-panel").onclick = () => sendMsg({ type: "UNIDL_OPEN_PANEL" });
    shadow.getElementById("btn-clear").onclick = async () => {
      const res = await sendMsg({ type: "UNIDL_CLEAR_TASKS" });
      if (!res.ok) showToast("清理失败", res.error, "err", 3200);
      refreshState();
    };
    shadow.getElementById("btn-dismiss-alert").onclick = () => {
      const alertInfo = lastState?.versionMismatch || lastState?.remoteUpdate;
      if (alertInfo?.key) {
        dismissedAlertKey = alertInfo.key;
        sendMsg({ type: "UNIDL_DISMISS_UPDATE", key: dismissedAlertKey });
      }
      shadow.getElementById("ver-alert")?.classList.remove("show");
      shadow.getElementById("update-dot")?.classList.remove("show");
    };
    shadow.getElementById("btn-sniff-toggle").onclick = () => {
      sniffExpanded = !sniffExpanded;
      shadow.getElementById("sniff-list")?.classList.toggle("collapsed", !sniffExpanded);
    };
    shadow.getElementById("btn-clear-sniff").onclick = async () => {
      await sendMsg({ type: "UNIDL_CLEAR_SNIFFED" });
      refreshState(false);
    };

    const submitBatch = async (mode) => {
      const ta = shadow.getElementById("batch-text");
      const text = (ta.value || "").trim();
      if (!text) {
        showToast("请先粘贴链接", "支持多行链接或整段分享文案", "err", 2600);
        return;
      }
      showToast("正在提交批量任务...", "", "busy", 0);
      const res = await sendMsg({ type: "UNIDL_BATCH", payload: { text, mode } });
      if (res.canceled) return showToast("已取消任务", "", "ok", 2200);
      if (res.ok) {
        ta.value = "";
        showToast("批量任务已开始", res.detail || `共 ${res.count || 0} 条`, "ok");
        refreshState();
      } else {
        showToast("批量提交失败", res.error || "请检查链接或本机服务", "err", 4200);
      }
    };

    shadow.getElementById("btn-batch-video").onclick = () => submitBatch("video");
    shadow.getElementById("btn-batch-audio").onclick = () => submitBatch("audio");

    isOpen = true;
    applyTheme(currentThemePref);
    syncDrawerWidth();
    if (typeof ResizeObserver !== "undefined" && !barResizeObserver) {
      const barEl = shadow.getElementById("bar");
      if (barEl) {
        barResizeObserver = new ResizeObserver(() => syncDrawerWidth());
        barResizeObserver.observe(barEl);
      }
    }
    if (window.matchMedia && !systemThemeListener) {
      systemThemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
      systemThemeListener = () => {
        if (currentThemePref === "auto") applyTheme("auto");
      };
      systemThemeMedia.addEventListener?.("change", systemThemeListener);
    }
    if (chrome.storage?.onChanged && !storageChangeListener) {
      storageChangeListener = (changes, area) => {
        if (area !== "local") return;
        if (changes.updateNoticeKey || changes.dismissedUpdate) refreshState(false);
        if (changes.theme) {
          themeReady = true;
          applyTheme(changes.theme.newValue || "auto");
        }
        if (changes.dockPos?.newValue) {
          dockPos = clampDockPos(changes.dockPos.newValue);
          applyDockPosition();
        }
      };
      chrome.storage.onChanged.addListener(storageChangeListener);
    }
    if (!resizeListener) {
      resizeListener = () => applyDockPosition();
      window.addEventListener("resize", resizeListener);
    }
    if (!themeReady) {
      (async () => {
        try {
          const saved = await chrome.storage.local.get({ theme: "auto", dockPos });
          if (hostEl !== newHost) return;
          if (!themeReady) applyTheme(saved.theme || "auto");
          if (saved.dockPos) {
            dockPos = clampDockPos(saved.dockPos);
            applyDockPosition();
          }
        } catch {
          // Keep the previous preference if local storage is unavailable.
        } finally {
          newHost.style.setProperty("visibility", "visible", "important");
        }
      })();
    }
    refreshState(true);
    pollTimer = setInterval(() => {
      if (drawerOpen || (lastState?.activeCount || 0) > 0) refreshState(false);
    }, 2200);
  }

  function unmountDock() {
    cancelActiveDrag?.();
    isOpen = false;
    drawerOpen = false;
    if (barResizeObserver) {
      barResizeObserver.disconnect();
      barResizeObserver = null;
    }
    if (resizeListener) {
      window.removeEventListener("resize", resizeListener);
      resizeListener = null;
    }
    if (systemThemeMedia && systemThemeListener) {
      systemThemeMedia.removeEventListener?.("change", systemThemeListener);
      systemThemeMedia = null;
      systemThemeListener = null;
    }
    if (storageChangeListener && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(storageChangeListener);
      storageChangeListener = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      shadow = null;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "UNIDL_TOGGLE_DOCK") {
      try {
        if (isOpen && hostEl?.isConnected) {
          unmountDock();
        } else {
          mountDock(msg);
        }
        sendResponse({ ok: true, open: isOpen });
      } catch (err) {
        unmountDock();
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
      return false;
    }
    if (msg?.type === "UNIDL_TASK_FINISHED" && msg.task && isOpen && shadow) {
      const t = msg.task;
      if (t.status === "done") {
        const file = typeof t.files?.[0] === "string" ? t.files[0].split(/[\\/]/).pop() : "";
        const result = t.files?.length > 1 ? (t.title || "媒体文件") + " · 共 " + t.files.length + " 个文件" : file || t.title;
        showToast("下载完成 · 点击定位文件", result || "媒体文件", "ok", 5200, () => revealTaskInManager(t));
      } else if (t.status === "failed") {
        showToast("下载失败", t.error || t.title || "请查看任务列表", "err", 4800);
      }
      refreshState(false);
      return false;
    }
    return false;
  });
})();
