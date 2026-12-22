// Keep timers and badge priority private to one background instance.
export const STATIC_ICONS = { 16: "icons/icon16.png", 48: "icons/icon48.png", 128: "icons/icon128.png" };

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderDynamicIcon(kind, lastActiveMode, frameIdx = 0) {
  const canOffscreen = typeof OffscreenCanvas !== "undefined";
  const canDomCanvas = typeof document !== "undefined" && typeof document.createElement === "function";
  if (!canOffscreen && !canDomCanvas) return null;
  const out = {};
  for (const size of [16, 32]) {
    const canvas = canOffscreen
      ? new OffscreenCanvas(size, size)
      : Object.assign(document.createElement("canvas"), { width: size, height: size });
    const ctx = canvas.getContext("2d");
    const s = size / 32;
    ctx.clearRect(0, 0, size, size);

    const bgColor =
      kind === "done"
        ? "#059669"
        : kind === "error"
          ? "#dc2626"
          : lastActiveMode === "boost"
            ? "#059669"
            : "#2563eb";

    // Crisp rounded tile background
    drawRoundedRect(ctx, 2 * s, 2 * s, 28 * s, 28 * s, 7 * s);
    ctx.fillStyle = bgColor;
    ctx.fill();

    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#ffffff";

    if (kind === "downloading") {
      // Subtle rotating progress ring around the inner perimeter
      const angle = (frameIdx % 12) * ((Math.PI * 2) / 12) - Math.PI / 2;
      ctx.beginPath();
      ctx.strokeStyle = "rgba(255,255,255,0.28)";
      ctx.lineWidth = 2.2 * s;
      ctx.arc(16 * s, 16 * s, 11.2 * s, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.4 * s;
      ctx.arc(16 * s, 16 * s, 11.2 * s, angle, angle + Math.PI * 0.72);
      ctx.stroke();

      // Animated gliding downward download arrow inside the ring
      const phase = (frameIdx % 8) / 8;
      const dy = (Math.sin(phase * Math.PI * 2) * 2.2) * s;
      ctx.beginPath();
      ctx.lineWidth = 2.6 * s;
      ctx.moveTo(16 * s, 9.5 * s + dy);
      ctx.lineTo(16 * s, 18.8 * s + dy);
      ctx.moveTo(11.6 * s, 14.8 * s + dy);
      ctx.lineTo(16 * s, 19.4 * s + dy);
      ctx.lineTo(20.4 * s, 14.8 * s + dy);
      ctx.stroke();

      // Solid tray bar at bottom
      ctx.beginPath();
      ctx.lineWidth = 2.4 * s;
      ctx.moveTo(11 * s, 22.8 * s);
      ctx.lineTo(21 * s, 22.8 * s);
      ctx.stroke();
    } else if (kind === "done") {
      // Crisp white checkmark
      ctx.beginPath();
      ctx.lineWidth = 3.2 * s;
      ctx.moveTo(9.5 * s, 16.5 * s);
      ctx.lineTo(14.2 * s, 21.2 * s);
      ctx.lineTo(22.8 * s, 11.2 * s);
      ctx.stroke();
    } else if (kind === "error") {
      // Crisp white exclamation mark
      ctx.beginPath();
      ctx.lineWidth = 3.2 * s;
      ctx.moveTo(16 * s, 9.5 * s);
      ctx.lineTo(16 * s, 17.8 * s);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(16 * s, 22.4 * s, 1.9 * s, 0, Math.PI * 2);
      ctx.fill();
    }

    out[size] = ctx.getImageData(0, 0, size, size);
  }
  return out;
}

export function createToolbar(getTotalActiveDownloads, hasUpdate) {
  let lastActiveMode = "standalone"; // standalone | boost
  let iconAnimTimer = null;
  let iconAnimFrame = 0;
  let iconResetTimer = null;

  function renderUpdateBadge() {
    if (getTotalActiveDownloads() || iconResetTimer) return;
    const show = hasUpdate();
    if (show) chrome.action.setBadgeBackgroundColor({ color: "#b45309" })?.catch?.(() => {});
    chrome.action.setBadgeText({ text: show ? "↑" : "" })?.catch?.(() => {});
  }

  function restoreStaticIcon() {
    if (iconResetTimer) {
      clearTimeout(iconResetTimer);
      iconResetTimer = null;
    }
    try {
      chrome.action.setIcon({ path: STATIC_ICONS })?.catch?.(() => {});
      renderUpdateBadge();
    } catch {
      // Ignore
    }
  }

  function stopIconAnimation() {
    if (iconAnimTimer) {
      clearInterval(iconAnimTimer);
      iconAnimTimer = null;
    }
  }

  function flashToolbarOutcome(ok) {
    if (getTotalActiveDownloads() > 0) return;
    stopIconAnimation();
    if (iconResetTimer) clearTimeout(iconResetTimer);
    const imageData = renderDynamicIcon(ok ? "done" : "error", lastActiveMode);
    try {
      if (imageData) chrome.action.setIcon({ imageData })?.catch?.(() => {});
      chrome.action.setBadgeBackgroundColor({ color: ok ? "#059669" : "#dc2626" })?.catch?.(() => {});
      chrome.action.setBadgeText({ text: ok ? "✓" : "!" })?.catch?.(() => {});
    } catch {
      // Ignore
    }
    iconResetTimer = setTimeout(() => {
      iconResetTimer = null;
      if (getTotalActiveDownloads() === 0) restoreStaticIcon();
    }, ok ? 2400 : 3000);
  }

  function syncToolbarAnimation(modeHint = "") {
    if (modeHint) lastActiveMode = modeHint;
    const total = getTotalActiveDownloads();
    if (total > 0) {
      if (iconResetTimer) {
        clearTimeout(iconResetTimer);
        iconResetTimer = null;
      }
      try {
        chrome.action.setBadgeBackgroundColor({ color: "#111827" })?.catch?.(() => {});
        chrome.action.setBadgeText({ text: String(Math.min(99, total)) })?.catch?.(() => {});
      } catch {
        // Ignore
      }
      if (!iconAnimTimer) {
        const tick = () => {
          const imageData = renderDynamicIcon("downloading", lastActiveMode, iconAnimFrame++);
          if (imageData) {
            try {
              chrome.action.setIcon({ imageData })?.catch?.(() => {});
            } catch {
              // Ignore
            }
          }
        };
        tick();
        iconAnimTimer = setInterval(tick, 130);
      }
    } else {
      stopIconAnimation();
      // Always clear any lingering numeric badge when active count reaches 0
      // unless a brief done/error flash timer is currently displaying ✓ / !.
      if (!iconResetTimer) {
        restoreStaticIcon();
      }
    }
  }

  return { renderUpdateBadge, restoreStaticIcon, flashToolbarOutcome, syncToolbarAnimation };
}
