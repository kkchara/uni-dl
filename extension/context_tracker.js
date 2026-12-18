/* Lightweight passive right-click tracker for uni-dl.
 * Resolves real HTTP(S) permalinks or underlying <video>/<img> URLs even when
 * players use MSE blob: URLs or place transparent overlays above media elements.
 */
(() => {
  if (window.__UNIDL_CONTEXT_TRACKER__) return;
  window.__UNIDL_CONTEXT_TRACKER__ = true;

  let lastContext = { x: -1, y: -1, target: null, ts: 0 };

  document.addEventListener(
    "contextmenu",
    (ev) => {
      lastContext = {
        x: ev.clientX,
        y: ev.clientY,
        target: ev.target,
        ts: Date.now()
      };
    },
    true
  );

  function isHttpUrl(u) {
    return typeof u === "string" && /^https?:\/\//i.test(u.trim());
  }

  function toAbsHttp(raw) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^(?:blob:|data:|javascript:|about:|mailto:)/i.test(trimmed)) {
      return "";
    }
    try {
      const abs = new URL(trimmed, location.href).href;
      return isHttpUrl(abs) ? abs : "";
    } catch {
      return "";
    }
  }

  function bestFromSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return "";
    let bestUrl = "";
    let bestScore = -1;
    for (const part of srcset.split(",")) {
      const tokens = part.trim().split(/\s+/);
      const u = toAbsHttp(tokens[0]);
      if (!u) continue;
      let score = 0;
      const desc = tokens[1] || "";
      const m = desc.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
      if (m) {
        score = parseFloat(m[1]) * (m[2].toLowerCase() === "x" ? 1000 : 1);
      }
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = u;
      }
    }
    return bestUrl;
  }

  function bgImageUrl(el) {
    if (!el || el.nodeType !== 1) return "";
    try {
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
      return m ? m[1] : "";
    } catch {
      return "";
    }
  }

  function mediaUrlFromElement(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName;
    if (tag === "VIDEO" || tag === "AUDIO") {
      const direct = toAbsHttp(el.currentSrc) || toAbsHttp(el.src) || toAbsHttp(el.getAttribute("src"));
      if (direct) return { url: direct, kind: tag === "AUDIO" ? "audio" : "video" };
      for (const s of el.querySelectorAll("source[src]")) {
        const u = toAbsHttp(s.src) || toAbsHttp(s.getAttribute("src"));
        if (u) return { url: u, kind: tag === "AUDIO" ? "audio" : "video" };
      }
    }
    if (tag === "IMG") {
      const u = bestFromSrcset(el.srcset) || toAbsHttp(el.currentSrc) || toAbsHttp(el.src);
      if (u) return { url: u, kind: "image" };
    }
    if (tag === "PICTURE") {
      for (const s of el.querySelectorAll("source[srcset]")) {
        const u = bestFromSrcset(s.srcset);
        if (u) return { url: u, kind: "image" };
      }
      const img = el.querySelector("img");
      if (img) return mediaUrlFromElement(img);
    }
    return null;
  }

  function hitStack() {
    const stack = [];
    if (lastContext.x >= 0 && lastContext.y >= 0 && Date.now() - lastContext.ts < 30000) {
      try {
        stack.push(...document.elementsFromPoint(lastContext.x, lastContext.y));
      } catch {
        // Ignore
      }
    }
    if (lastContext.target && !stack.includes(lastContext.target)) {
      stack.unshift(lastContext.target);
    }
    return stack;
  }

  function findUnderlyingImage() {
    const stack = hitStack();
    for (const el of stack) {
      const hit = mediaUrlFromElement(el);
      if (hit && hit.kind === "image") return hit.url;
      // Check immediate child img (common when wrapper div covers an img)
      if (el.nodeType === 1 && el.tagName !== "BODY" && el.tagName !== "HTML") {
        const childImg = el.querySelector && el.querySelector(":scope > img, :scope > picture > img");
        if (childImg) {
          const ch = mediaUrlFromElement(childImg);
          if (ch && ch.kind === "image") return ch.url;
        }
        const bg = bgImageUrl(el);
        if (bg) return bg;
      }
    }
    return "";
  }

  function findUnderlyingVideoOrAudio() {
    const stack = hitStack();
    for (const el of stack) {
      const hit = mediaUrlFromElement(el);
      if (hit && (hit.kind === "video" || hit.kind === "audio")) return hit;
    }
    // Also check nearest video container around target
    const start = lastContext.target && lastContext.target.nodeType === 1 ? lastContext.target : null;
    if (start) {
      const container = start.closest(
        "xg-video-container, [data-e2e='feed-active-video'], .video-container, .player, article, section"
      );
      if (container) {
        const vid = container.querySelector("video, audio");
        if (vid) {
          const hit = mediaUrlFromElement(vid);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  function findFirstHref(root, selectors, pattern) {
    if (!root || !root.querySelectorAll) return "";
    for (const sel of selectors) {
      for (const a of root.querySelectorAll(sel)) {
        const u = toAbsHttp(a.getAttribute("href") || a.href);
        if (u && (!pattern || pattern.test(u))) return u;
      }
    }
    return "";
  }

  function resolveFeedCardPermalink() {
    const host = location.hostname.toLowerCase();
    const start = lastContext.target && lastContext.target.nodeType === 1 ? lastContext.target : null;

    // 1. X / Twitter
    if (/(?:^|\.)(?:x|twitter)\.com$/.test(host) && start) {
      const art = start.closest("article");
      const u = findFirstHref(art, ['a[href*="/status/"]'], /\/status\/\d+(?:$|[/?#])/);
      if (u) return u.replace(/\/(?:photo|video|analytics|quotes|retweets|likes).*$/, "");
    }

    // 2. Douyin (homepage recommend feed, search grid, profile modal, active slide)
    if (/(?:^|\.)(?:ies)?douyin\.com$/.test(host)) {
      const vidNode =
        (start && start.closest("[data-e2e-vid]")) ||
        document.querySelector('[data-e2e="feed-active-video"][data-e2e-vid]') ||
        document.querySelector('[data-e2e="feed-active-video"] [data-e2e-vid]');
      const vid = vidNode && vidNode.getAttribute("data-e2e-vid");
      if (vid && /^\d{15,22}$/.test(vid)) {
        return `https://www.douyin.com/video/${vid}`;
      }
      if (start) {
        const card = start.closest('[data-e2e="feed-active-video"], [data-e2e="scroll-list"] li, .video-card, li');
        const link = findFirstHref(card, ['a[href*="/video/"]', 'a[href*="/note/"]'], /\/(?:video|note)\/\d+/);
        if (link) return link;
      }
      // URL already carries modal_id or video/note ID
      const m = location.href.match(/[?&](?:modal_id|aweme_id)=(\d{15,22})/);
      if (m) return `https://www.douyin.com/video/${m[1]}`;
    }

    // 3. Xiaohongshu / RedNote
    if (/(?:^|\.)(?:xiaohongshu|rednote)\.com$/.test(host) && start) {
      const card = start.closest("section.note-item, .note-item, .feeds-page section");
      const u = findFirstHref(
        card,
        ['a[href*="/explore/"]', 'a[href*="/discovery/item/"]'],
        /\/(?:explore|discovery\/item)\/[\da-f]{24}/i
      );
      if (u) return u;
    }

    // 4. Bilibili
    if (/(?:^|\.)bilibili\.com$/.test(host) && start) {
      const card = start.closest(
        ".bili-video-card, .feed-card, .video-page-card-small, .small-item, .bili-dyn-item, .card-box"
      );
      const u = findFirstHref(
        card,
        ['a[href*="/video/BV"]', 'a[href*="/bangumi/play/"]'],
        /\/(?:video\/BV1[0-9A-Za-z]{9}|bangumi\/play\/(?:ep|ss)\d+)/
      );
      if (u) return u;
    }

    // 5. YouTube
    if (/(?:^|\.)youtube\.com$/.test(host) && start) {
      const card = start.closest(
        "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytm-shorts-lockup-view-model"
      );
      const u = findFirstHref(card, ['a[href*="/watch?v="]', 'a[href*="/shorts/"]'], /\/(?:watch\?v=|shorts\/)/);
      if (u) return u;
    }

    // 6. TikTok
    if (/(?:^|\.)tiktok\.com$/.test(host) && start) {
      const card = start.closest('[data-e2e="recommend-list-item-container"], [data-e2e="user-post-item"], article');
      const u = findFirstHref(card, ['a[href*="/video/"]', 'a[href*="/photo/"]'], /\/(?:video|photo)\/\d+/);
      if (u) return u;
    }

    // 7. Instagram
    if (/(?:^|\.)instagram\.com$/.test(host) && start) {
      const art = start.closest("article");
      const u = findFirstHref(art, ['a[href*="/p/"]', 'a[href*="/reel/"]', 'a[href*="/tv/"]'], /\/(?:p|reel|tv)\/[\w-]+/);
      if (u) return u;
    }

    // 8. Kuaishou
    if (/(?:^|\.)kuaishou\.com$/.test(host) && start) {
      const card = start.closest(".video-card, .photo-card, li");
      const u = findFirstHref(card, ['a[href*="/short-video/"]'], /\/short-video\/\w+/);
      if (u) return u;
    }

    // 9. Reddit
    if (/(?:^|\.)reddit\.com$/.test(host) && start) {
      const post = start.closest("shreddit-post");
      if (post) {
        const perm = toAbsHttp(post.getAttribute("permalink"));
        if (perm) return perm;
      }
      const u = findFirstHref(start.closest("article"), ['a[href*="/comments/"]'], /\/comments\//);
      if (u) return u;
    }

    // 10. Weibo
    if (/(?:^|\.)weibo\.(?:com|cn)$/.test(host) && start) {
      const card = start.closest("article, .wbpro-feed-content");
      const u = findFirstHref(card, ['a[href*="/detail/"]', 'a[class*="time"]'], /weibo\.(?:com|cn)\//);
      if (u) return u;
    }

    return "";
  }

  function isSinglePostPage(url) {
    return /\/(?:watch\?v=|shorts\/|video\/|note\/|slides\/|status\/|explore\/[\da-f]{24}|discovery\/item\/|short-video\/|p\/[\w-]+|reel\/[\w-]+|artworks\/\d+|bangumi\/play\/|comments\/)/i.test(
      url
    ) || /[?&](?:modal_id|aweme_id)=\d+/i.test(url);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "UNIDL_RESOLVE_CONTEXT") return false;
    const intent = msg.intent || "auto";

    if (intent === "image") {
      const imgUrl = findUnderlyingImage();
      if (imgUrl) {
        sendResponse({ ok: true, url: imgUrl, mediaHint: "image", title: document.title || "" });
        return false;
      }
      const cardUrl = resolveFeedCardPermalink();
      if (cardUrl) {
        sendResponse({ ok: true, url: cardUrl, mediaHint: "page", title: document.title || "" });
        return false;
      }
      sendResponse({ ok: false });
      return false;
    }

    // Video / Audio / GIF / Auto intent
    const cardUrl = resolveFeedCardPermalink();
    if (cardUrl) {
      sendResponse({ ok: true, url: cardUrl, mediaHint: "page", title: document.title || "" });
      return false;
    }

    // On a dedicated single-post/video page, prefer the page URL over MSE blob or muted video segments
    if (isSinglePostPage(location.href)) {
      sendResponse({ ok: true, url: location.href, mediaHint: "page", title: document.title || "" });
      return false;
    }

    // Direct non-blob <video>/<audio> under cursor (works even through overlays)
    const mediaHit = findUnderlyingVideoOrAudio();
    if (mediaHit) {
      sendResponse({ ok: true, url: mediaHit.url, mediaHint: mediaHit.kind, title: document.title || "" });
      return false;
    }

    sendResponse({ ok: true, url: location.href, mediaHint: "page", title: document.title || "" });
    return false;
  });
})();
