// Only inspect the matching site's DOM. Short links and arbitrary pages
// use the normal media/link path without claiming a surrounding social card.
UniDLDock.cards = (() => {
  const { twitter, pixiv } = UniDLDock;
  const { findFirstHref, toAbsHttp, isSinglePostPage } = UniDLDock.media;
  const rules = [
    [/(?:^|\.)(?:x|twitter)\.com$/, twitter.card],
    [/(?:^|\.)(?:ies)?douyin\.com$/, douyin],
    [/(?:^|\.)(?:xiaohongshu|rednote)\.com$/, xiaohongshu],
    [/(?:^|\.)bilibili\.com$/, bilibili],
    [/(?:^|\.)youtube\.com$/, youtube],
    [/(?:^|\.)tiktok\.com$/, tiktok],
    [/(?:^|\.)instagram\.com$/, instagram],
    [/(?:^|\.)kuaishou\.com$/, kuaishou],
    [/(?:^|\.)reddit\.com$/, reddit],
    [/(?:^|\.)weibo\.(?:com|cn)$/, weibo],
    [/(?:^|\.)pixiv\.net$/, pixiv.card]
  ];

  function douyin(start, baseHref) {
    const card = start.closest('[data-e2e="feed-active-video"], [data-e2e="scroll-list"] li, .video-card, li');
    const vidNode = start.closest("[data-e2e-vid]") || card?.querySelector("[data-e2e-vid]");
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
    return null;
  }

  function xiaohongshu(start, baseHref) {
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
    return null;
  }

  function bilibili(start, baseHref) {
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
    return null;
  }

  function youtube(start, baseHref) {
    const card = start.closest(
      "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytm-shorts-lockup-view-model"
    );
    const u = findFirstHref(card, ['a[href*="/watch?v="]', 'a[href*="/shorts/"]'], /\/(?:watch\?v=|shorts\/)/, baseHref);
    if (u) return { url: u, el: card, tag: "YouTube 视频" };
    return null;
  }

  function tiktok(start, baseHref) {
    const card = start.closest('[data-e2e="recommend-list-item-container"], [data-e2e="user-post-item"], article');
    const u = findFirstHref(card, ['a[href*="/video/"]', 'a[href*="/photo/"]'], /\/(?:video|photo)\/\d+/, baseHref);
    if (u) return { url: u, el: card, tag: "TikTok 作品" };
    return null;
  }

  function instagram(start, baseHref) {
    const art = start.closest("article");
    const u = findFirstHref(art, ['a[href*="/p/"]', 'a[href*="/reel/"]', 'a[href*="/tv/"]'], /\/(?:p|reel|tv)\/[\w-]+/, baseHref);
    if (u) return { url: u, el: art, tag: "Instagram 帖子" };
    return null;
  }

  function kuaishou(start, baseHref) {
    const card = start.closest(".video-card, .photo-card, li");
    const u = findFirstHref(card, ['a[href*="/short-video/"]'], /\/short-video\/\w+/, baseHref);
    if (u) return { url: u, el: card, tag: "快手作品" };
    return null;
  }

  function reddit(start, baseHref) {
    const post = start.closest("shreddit-post");
    if (post) {
      const perm = toAbsHttp(post.getAttribute("permalink"), baseHref);
      if (perm) return { url: perm, el: post, tag: "Reddit 帖子" };
    }
    const u = findFirstHref(start.closest("article"), ['a[href*="/comments/"]'], /\/comments\//, baseHref);
    if (u) return { url: u, el: start.closest("article"), tag: "Reddit 帖子" };
    return null;
  }

  function weibo(start, baseHref) {
    const card = start.closest("article, .wbpro-feed-content");
    const u = findFirstHref(card, ['a[href*="/detail/"]', 'a[class*="time"]'], /weibo\.(?:com|cn)\//, baseHref);
    if (u) return { url: u, el: card, tag: "微博" };
    return null;
  }

  const PLAYER_SELECTOR =
    'xg-video-container, .xgplayer, .bpx-player-container, .html5-video-player, .video-container, .player, [data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="gifPlayer"]';
  const GALLERY_SELECTOR =
    'article, [role="article"], figure, .post, .card, [class$="-card"], [class*="-card "], [class*="gallery" i], [class*="album" i], .photo-grid, .image-grid';
  const VIDEO_SLOT =
    '[data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="gifPlayer"], .xgplayer, .Gif, .giphy-gif';
  const PHOTO_SLOT =
    '[data-testid="tweetPhoto"], a[href*="/photo/"], .woo-picture-main, .pic-item, .picture-item, .swiper-slide, .img-container, ._aagv, .PostContent-imageWrapper';

  function isPostLink({ href, hostname, pathname, searchParams }) {
    return isSinglePostPage(href) || /^\/(?:embed|photo|live)\/[\w-]+/i.test(pathname)
      || (/(?:^|\.)weibo\.(?:com|cn)$/i.test(hostname) && pathname.startsWith("/detail/"))
      || (/(?:^|\.)vimeo\.com$/i.test(hostname) && /^\/\d+/.test(pathname))
      || (pathname === "/watch" && searchParams.has("v"))
      || (/^(?:youtu\.be|b23\.tv|v\.douyin\.com|v\.kuaishou\.com|xhslink\.(?:com|cn)|v[tm]\.tiktok\.com)$/i.test(hostname) && pathname.length > 1);
  }

  function isVideoCard(card) {
    return !!card.el.querySelector("video, audio, [data-testid=videoPlayer], [data-testid=videoComponent]") ||
      /\/(?:watch\?v=|video\/|shorts\/|bangumi\/play\/|short-video\/|reel\/|tv\/)/i.test(card.url);
  }

  function overlayImage(start) {
    // Instagram's transparent shield sits next to the wrapper containing the image.
    if (start.classList.contains("_aagw")) return start.parentElement?.querySelector("img");
    return null;
  }

  function resolveSocialCard(start, loc) {
    if (!start) return null;
    const host = loc.hostname.toLowerCase();
    for (const [pattern, resolve] of rules) {
      if (pattern.test(host)) return resolve(start, loc.href);
    }
    return null;
  }

  return { resolveSocialCard, isPostLink, isVideoCard, overlayImage, PLAYER_SELECTOR, GALLERY_SELECTOR, VIDEO_SLOT, PHOTO_SLOT };
})();
