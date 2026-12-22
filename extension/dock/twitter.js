// X players can represent an individual frame, an animation or a whole post.
UniDLDock.twitter = (() => {
  const {
    findFirstHref, toAbsHttp, bestFromSrcset, extractBgImageUrl, getRectWithOffset, pointInRect,
    directMediaSrc, isAnimationSource, ANIMATION_MARKER, frameResult, singleGifResult, groupLabel
  } = UniDLDock.media;

  function card(start, baseHref) {
    const art = start.closest("article");
    const u = findFirstHref(art, ['a[href*="/status/"]'], /\/status\/\d+(?:$|[/?#])/, baseHref);
    if (u) {
      const clean = u.replace(/\/(?:photo|video|analytics|quotes|retweets|likes).*$/, "");
      return { url: clean, el: art, tag: "X 推文", tweet: true };
    }
    return null;
  }

  function tweetGifFromPoster(poster) {
    const m = poster?.match(/^https?:\/\/pbs\.twimg\.com\/tweet_video_thumb\/([\w-]+)(?=[.?:#]|$)/i);
    if (m) return `https://video.twimg.com/tweet_video/${m[1]}.mp4`;
    return "";
  }

  function mediaId(el) {
    return el.poster?.match(/^https?:\/\/pbs\.twimg\.com\/(?:ext_tw_video|amplify_video|tweet_video)_thumb\/([\w-]+)(?:[./?#]|$)/i)?.[1];
  }

  function indexedVideo(mediaEl, baseHref, ox, oy, x, y) {
    const slot = mediaEl.closest('[data-testid="videoComponent"], [data-testid="gifPlayer"], [data-testid="tweetPhoto"]');
    const link = mediaEl.closest('a[href*="/video/"]') ||
      Array.from(slot?.querySelectorAll('a[href*="/video/"]') || [])
        .find(a => pointInRect(getRectWithOffset(a, ox, oy), x, y, 0));
    const indexed = toAbsHttp(link?.getAttribute("href"), baseHref);
    if (/^https?:\/\/(?:[\w-]+\.)*(?:x|twitter)\.com\/(?:[^/?#]+\/)*status\/\d+\/video\/\d+(?:[/?#]|$)/i.test(indexed)) return indexed;
    return "";
  }

  function gifAtPoint(stack, loc, ox, oy, x, y) {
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
    let playerRect = null, player = null;
    const marked = !!(stack[0].closest(ANIMATION_MARKER) || slot?.querySelector(ANIMATION_MARKER));
    for (const el of candidates) {
      const r = getRectWithOffset(el, ox, oy);
      if (!pointInRect(r, x, y, 0)) continue;
      if (el.tagName === "VIDEO") {
        const url = directMediaSrc(el, loc.href);
        const poster = el.poster || el.getAttribute("poster");
        const animation = tweetGifFromPoster(poster);
        if (animation) return singleGifResult(r, animation, loc.href, el);
        if (url && (isAnimationSource(url) || marked)) {
          return singleGifResult(r, url, loc.href, el);
        }
        if (url || (!marked && /^https?:\/\/pbs\.twimg\.com\/(?:ext_tw_video_thumb|amplify_video_thumb)\//i.test(poster))) {
          return frameResult(el, r, loc.href);
        }
        player = el;
        playerRect = r;
      } else {
        const poster = el.tagName === "IMG" ? el.currentSrc || el.src || bestFromSrcset(el.srcset, loc.href)
                                             : extractBgImageUrl(el, loc.href);
        const url = tweetGifFromPoster(poster);
        if (url) posterHit = singleGifResult(r, url, loc.href);
      }
    }
    if (posterHit) return posterHit;
    if (!playerRect && slot && !slot.querySelector("video") &&
        (marked || stack[0].closest('a[href*="/status/"][href*="/video/"]'))) {
      playerRect = getRectWithOffset(slot, ox, oy);
    }
    if (!playerRect) return null;

    // An unstarted or blob-backed player may expose only the 1-based position
    // in /status/<tweet>/video/<n>. Carry it through to the media resolver.
    const link = stack[0].closest('a[href*="/video/"]') ||
      Array.from(slot?.querySelectorAll('a[href*="/video/"]') || [])
        .find(a => pointInRect(getRectWithOffset(a, ox, oy), x, y, 0));
    const href = toAbsHttp(link?.getAttribute("href"), loc.href) ||
      card(stack[0], loc.href)?.url || loc.href;
    const match = href.match(/^(https?:\/\/(?:[\w-]+\.)*(?:x|twitter)\.com\/(?:[^/?#]+\/)*status\/\d+)(?:\/video\/(\d+))?(?:[/?#]|$)/i);
    if (!match) return null;
    const identity = { url: match[1], twitterMediaIndex: Number(match[2]) || undefined };
    if (!marked) {
      // A blob alone cannot tell an X GIF from an ordinary X video. Resolve
      // metadata only on release and never switch to an unrelated post item.
      return { ...frameResult(player, playerRect, loc.href), badge: "X 媒体", tweetProbe: identity };
    }
    return {
      rect: playerRect, badge: "单个动图",
      payload: { mode: "image", targetKind: "gif-video", isGifHint: true, ...identity,
                 pageUrl: loc.href, title: document.title }
    };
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

  return { card, mediaId, indexedVideo, gifAtPoint, tweetGifFromPoster, tweetSummary };
})();
