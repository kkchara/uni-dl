// Preserve the artwork identity even when a preview links to another work.
UniDLDock.pixiv = (() => {
  const { findFirstHref, toAbsHttp, getRectWithOffset, pointInRect } = UniDLDock.media;

  function card(start, baseHref) {
    const card = start.closest("li, figure, section");
    const u = findFirstHref(card, ['a[href*="/artworks/"]'], /\/artworks\/\d+/, baseHref);
    if (u) return { url: u, el: card, tag: "Pixiv 作品" };
    return null;
  }

  // Pixiv renders Ugoira on a canvas. Reading its pixels would capture just
  // the current frame (and can fail entirely for a cross-origin canvas).
  function playerAtPoint(stack, loc, ox, oy, x, y) {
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

  function identifyImage(hit, loc) {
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

  return { card, playerAtPoint, identifyImage };
})();
