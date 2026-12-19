/* uni-dl v0.3.0 Dual-Mode Service Worker
 * - Standalone Mode: zero-setup in-browser media sniffing, social parsing, MP4->AAC audio extraction, HLS merge, & anti-hotlink downloads.
 * - Local Boost Mode: zero-friction auto-connect to local `udl serve` / `udl-daemon` (no manual Token copy-paste needed).
 */
import { revokeBlobUrl, runMediaAction } from "./media_worker.js";
import {
  detectPlatform,
  extractBilibiliStandalone,
  extractDouyinStandalone,
  extractGenericStandalone,
  extractKuaishouStandalone,
  extractTwitterStandalone,
  extractXhsStandalone,
  guessExtFromUrl,
  isHttpUrl,
  sanitizeFilename,
  upgradeImageUrl
} from "./standalone.js";

const EXT_VERSION = chrome.runtime.getManifest?.().version || "";
const REMOTE_RELEASE_API = "https://api.github.com/repos/kkchara/uni-dl/releases/latest";
const REMOTE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const HAS_OFFSCREEN_API = typeof chrome.offscreen !== "undefined" && typeof chrome.offscreen.createDocument === "function";

const DEFAULT_SETTINGS = {
  endpoint: "http://127.0.0.1:17890",
  token: "",
  modePref: "auto", // auto (local boost if online, else standalone) | standalone | local
  sendCookies: true,
  silentBrowserDownload: true,
  theme: "auto",
  dockPinned: false,
  dockPos: { right: 20, top: 16 },
  standaloneVideoDir: "uni-dl/video",
  standaloneAudioDir: "uni-dl/audio",
  standaloneImageDir: "uni-dl/image"
};

const MAX_SNIFFED_PER_TAB = 30;
const MAX_LOCAL_TASKS = 30;
const STATIC_ICONS = { 16: "icons/icon16.png", 48: "icons/icon48.png", 128: "icons/icon128.png" };

// In-memory runtime caches (lightweight, bounded)
const tabStreams = new Map(); // tabId -> Array<StreamInfo>
const tabMeta = new Map(); // tabId -> { title, url }
let lastActiveWebTabId = 0;
const pendingReferers = new Map(); // requestId -> referer
const activeBlobUrls = new Map(); // downloadId -> blobUrl
const activeDownloadIds = new Set(); // active chrome.downloads IDs
const dnrCleanupByDownload = new Map(); // downloadId -> ruleId
const taskOriginTabs = new Map(); // taskId -> tabId
const watchedLocalTaskIds = new Set(); // boost taskIds we want completion toasts for
const notifiedTaskIds = new Set(); // dedupe completion toasts
let downloadUiSuppressed = false;
let nextDnrRuleId = 3000;
let offscreenIdleTimer = null;
let remoteReleaseCache = { checkedAt: 0, latest: "", url: "" };
let remoteCheckInFlight = false;
let daemonCache = {
  checkedAt: 0,
  online: false,
  autoAuth: false,
  version: "",
  needsToken: false,
  downloadDir: "",
  videoDir: "",
  audioDir: "",
  imageDir: ""
};
let standaloneTasks = [];

// Toolbar Icon Animation State (0% CPU when idle)
let inFlightStandaloneJobs = 0;
let localDaemonActiveCount = 0;
let lastActiveMode = "standalone"; // standalone | boost
let iconAnimTimer = null;
let iconAnimFrame = 0;
let iconResetTimer = null;
let localWatchTimer = null;

// Load persisted standalone history & release check cache lazily on startup
chrome.storage.local.get({ standaloneTasks: [], remoteReleaseCache: null }).then((d) => {
  if (Array.isArray(d.standaloneTasks)) standaloneTasks = d.standaloneTasks.slice(0, MAX_LOCAL_TASKS);
  if (d.remoteReleaseCache && typeof d.remoteReleaseCache === "object") {
    remoteReleaseCache = {
      checkedAt: Number(d.remoteReleaseCache.checkedAt) || 0,
      latest: String(d.remoteReleaseCache.latest || ""),
      url: String(d.remoteReleaseCache.url || "")
    };
  }
}).catch(() => {});

function compareVersions(a, b) {
  const toNums = (v) =>
    String(v || "")
      .trim()
      .replace(/^[vV]/, "")
      .split(/[.-]/)
      .map((p) => {
        const m = p.match(/^\d+/);
        return m ? Number(m[0]) : 0;
      });
  const pa = toNums(a);
  const pb = toNums(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function buildVersionMismatch(daemon) {
  if (!daemon?.online || !daemon.version || !EXT_VERSION) return null;
  const cmp = compareVersions(daemon.version, EXT_VERSION);
  if (cmp === 0) return null;
  if (cmp > 0) {
    return {
      kind: "ext_outdated",
      extVersion: EXT_VERSION,
      daemonVersion: daemon.version,
      message: `本机服务已升级至 v${daemon.version}，当前浏览器插件仍为 v${EXT_VERSION}，请刷新扩展或运行 udl update --ext`
    };
  }
  return {
    kind: "daemon_outdated",
    extVersion: EXT_VERSION,
    daemonVersion: daemon.version,
    message: `浏览器插件为 v${EXT_VERSION}，本机后台服务仍为 v${daemon.version}，请重启或运行 udl update`
  };
}

function triggerRemoteReleaseCheckIfStale() {
  const now = Date.now();
  if (remoteCheckInFlight || now - remoteReleaseCache.checkedAt < REMOTE_CHECK_INTERVAL_MS) return;
  remoteCheckInFlight = true;
  fetch(REMOTE_RELEASE_API, { headers: { Accept: "application/vnd.github+json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data) return;
      const latest = String(data.tag_name || "").replace(/^[vV]/, "");
      const url = String(data.html_url || "https://github.com/kkchara/uni-dl/releases");
      if (latest) {
        remoteReleaseCache = { checkedAt: Date.now(), latest, url };
        chrome.storage.local.set({ remoteReleaseCache }).catch?.(() => {});
      }
    })
    .catch(() => {
      remoteReleaseCache.checkedAt = Date.now() - REMOTE_CHECK_INTERVAL_MS + 15 * 60 * 1000;
    })
    .finally(() => {
      remoteCheckInFlight = false;
    });
}

function getRemoteUpdateNotice() {
  triggerRemoteReleaseCheckIfStale();
  if (!remoteReleaseCache.latest || !EXT_VERSION) return null;
  if (compareVersions(remoteReleaseCache.latest, EXT_VERSION) <= 0) return null;
  return {
    latest: remoteReleaseCache.latest,
    extVersion: EXT_VERSION,
    url: remoteReleaseCache.url || "https://github.com/kkchara/uni-dl/releases",
    message: `发现 uni-dl 新版本 v${remoteReleaseCache.latest}（当前插件 v${EXT_VERSION}）`
  };
}

// Clear any stale popup cached from v0.2.1 and register action click listener FIRST
// so clicking the toolbar icon can never be blocked by optional API failures below.
function clearStalePopup() {
  try {
    chrome.action.setPopup({ popup: "" }).catch?.(() => {});
  } catch {
    // Ignore
  }
  // Wipe any stale badge or animated icon persisted across service worker restart
  try {
    chrome.action.setBadgeText({ text: "" }).catch?.(() => {});
    chrome.action.setIcon({ path: STATIC_ICONS }).catch?.(() => {});
  } catch {
    // Ignore
  }
  restoreBrowserDownloadUi();
}

function suppressBrowserDownloadUi() {
  if (typeof chrome.downloads?.setUiOptions !== "function") return;
  try {
    chrome.downloads.setUiOptions({ enabled: false })?.catch?.(() => {});
    downloadUiSuppressed = true;
  } catch {
    // Ignore when unsupported or controlled by another extension
  }
}

function restoreBrowserDownloadUi() {
  if (!downloadUiSuppressed && activeDownloadIds.size > 0) return;
  if (typeof chrome.downloads?.setUiOptions !== "function") return;
  if (activeDownloadIds.size > 0) return;
  try {
    chrome.downloads.setUiOptions({ enabled: true })?.catch?.(() => {});
    downloadUiSuppressed = false;
  } catch {
    downloadUiSuppressed = false;
  }
}

function rememberTaskOrigin(taskId, tabId) {
  if (!taskId || !tabId) return;
  taskOriginTabs.set(taskId, tabId);
  if (taskOriginTabs.size > 120) {
    const firstKey = taskOriginTabs.keys().next().value;
    taskOriginTabs.delete(firstKey);
  }
}

function notifyTaskOutcome(task) {
  if (!task?.id || notifiedTaskIds.has(task.id)) return;
  notifiedTaskIds.add(task.id);
  if (notifiedTaskIds.size > 200) {
    const firstKey = notifiedTaskIds.keys().next().value;
    notifiedTaskIds.delete(firstKey);
  }
  const originTabId = taskOriginTabs.get(task.id) || lastActiveWebTabId;
  taskOriginTabs.delete(task.id);
  if (!originTabId) return;
  const payload = {
    type: "UNIDL_TASK_FINISHED",
    task: {
      id: task.id,
      source: task.source || "standalone",
      status: task.status || "done",
      title: task.title || task.url || "媒体文件",
      error: task.error || "",
      downloadId: task.downloadId || null,
      files: Array.isArray(task.files) ? task.files : [],
      mode: task.mode || (task.audio_only ? "audio" : task.as_gif ? "image" : "video")
    }
  };
  chrome.tabs.sendMessage(originTabId, payload).catch?.(() => {});
}
clearStalePopup();
chrome.runtime.onInstalled.addListener(() => {
  clearStalePopup();
});
chrome.runtime.onStartup.addListener(() => {
  clearStalePopup();
});
chrome.action.onClicked.addListener((tab) => {
  toggleDockOnTab(tab).catch((err) => {
    console.error("[uni-dl] toggleDockOnTab failed:", err);
    chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") }).catch(() => {});
  });
});

function sanitizeRelativeSubdir(raw, fallback) {
  let clean = String(raw || "")
    .replace(/^[a-zA-Z]:/, "")
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, "").trim())
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return clean || fallback;
}

async function getSettings() {
  const s = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    endpoint: (s.endpoint || DEFAULT_SETTINGS.endpoint).replace(/\/+$/, ""),
    token: (s.token || "").trim(),
    modePref: ["auto", "standalone", "local"].includes(s.modePref) ? s.modePref : "auto",
    sendCookies: s.sendCookies !== false,
    silentBrowserDownload: s.silentBrowserDownload !== false,
    theme: s.theme || "auto",
    dockPinned: Boolean(s.dockPinned),
    dockPos:
      s.dockPos && typeof s.dockPos.right === "number" && typeof s.dockPos.top === "number"
        ? { right: s.dockPos.right, top: s.dockPos.top }
        : { right: 20, top: 16 },
    standaloneVideoDir: sanitizeRelativeSubdir(s.standaloneVideoDir, DEFAULT_SETTINGS.standaloneVideoDir),
    standaloneAudioDir: sanitizeRelativeSubdir(s.standaloneAudioDir, DEFAULT_SETTINGS.standaloneAudioDir),
    standaloneImageDir: sanitizeRelativeSubdir(s.standaloneImageDir, DEFAULT_SETTINGS.standaloneImageDir)
  };
}

function getStandaloneSubdir(settings, mode) {
  if (mode === "audio") return settings.standaloneAudioDir || "uni-dl/audio";
  if (mode === "image") return settings.standaloneImageDir || "uni-dl/image";
  return settings.standaloneVideoDir || "uni-dl/video";
}

function saveStandaloneTasks() {
  standaloneTasks = standaloneTasks.slice(0, MAX_LOCAL_TASKS);
  chrome.storage.local.set({ standaloneTasks }).catch(() => {});
}

function recordStandaloneTask(task) {
  const id = `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const entry = {
    id,
    source: "standalone",
    status: task.status || "running",
    title: task.title || task.url || "媒体文件",
    url: task.url || "",
    engine_used: task.engine || "standalone",
    mode: task.mode || "video",
    message: task.message || "",
    error: task.error || "",
    progress: task.progress ?? null,
    downloadId: task.downloadId || null,
    created_at: Date.now()
  };
  standaloneTasks.unshift(entry);
  saveStandaloneTasks();
  return entry;
}

function updateStandaloneTask(id, patch) {
  const item = standaloneTasks.find((t) => t.id === id);
  if (!item) return;
  Object.assign(item, patch);
  saveStandaloneTasks();
}

// ---------------------------------------------------------------------------
// Animated Toolbar Icon Controller (OffscreenCanvas -> 16/32 HiDPI ImageData)
// ---------------------------------------------------------------------------

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderDynamicIcon(kind, frameIdx = 0) {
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

function getTotalActiveDownloads() {
  return inFlightStandaloneJobs + activeDownloadIds.size + localDaemonActiveCount;
}

function restoreStaticIcon() {
  if (iconResetTimer) {
    clearTimeout(iconResetTimer);
    iconResetTimer = null;
  }
  try {
    chrome.action.setIcon({ path: STATIC_ICONS })?.catch?.(() => {});
    chrome.action.setBadgeText({ text: "" })?.catch?.(() => {});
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
  const imageData = renderDynamicIcon(ok ? "done" : "error");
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
        const imageData = renderDynamicIcon("downloading", iconAnimFrame++);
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

async function reconcileActiveBrowserDownloads() {
  if (!activeDownloadIds.size) return;
  try {
    const inProgress = await chrome.downloads.search({ state: "in_progress" });
    const liveIds = new Set(inProgress.map((d) => d.id));
    let changed = false;
    for (const id of [...activeDownloadIds]) {
      if (!liveIds.has(id)) {
        activeDownloadIds.delete(id);
        changed = true;
        // Also reconcile persisted task row if onChanged fired before add()
        const task = standaloneTasks.find((t) => t.downloadId === id && t.status === "running");
        if (task) {
          const [info] = await chrome.downloads.search({ id }).catch(() => []);
          if (info?.state === "complete") {
            updateStandaloneTask(task.id, { status: "done", progress: 100, message: "下载完成" });
            notifyTaskOutcome({ ...task, status: "done" });
          } else if (info?.state === "interrupted") {
            const st = info.error === "USER_CANCELED" ? "canceled" : "failed";
            updateStandaloneTask(task.id, {
              status: st,
              error: info.error || "下载中断"
            });
            if (st === "failed") notifyTaskOutcome({ ...task, status: "failed", error: info.error || "下载中断" });
          }
        }
      }
    }
    if (changed) {
      syncToolbarAnimation();
      restoreBrowserDownloadUi();
    }
  } catch {
    // Ignore
  }
}

function startLocalTaskWatcher() {
  if (localWatchTimer) return;
  localWatchTimer = setInterval(async () => {
    try {
      const settings = await getSettings();
      const r = await fetch(`${settings.endpoint}/api/tasks`, { headers: buildLocalHeaders(settings) });
      if (!r.ok) throw new Error("poll failed");
      const td = await r.json();
      const tasks = Array.isArray(td.tasks) ? td.tasks : [];
      for (const t of tasks) {
        if (!watchedLocalTaskIds.has(t.id)) continue;
        if (t.status === "done" || t.status === "failed") {
          watchedLocalTaskIds.delete(t.id);
          notifyTaskOutcome({ ...t, source: "boost" });
        } else if (t.status === "canceled") {
          watchedLocalTaskIds.delete(t.id);
          taskOriginTabs.delete(t.id);
        }
      }
      const prev = localDaemonActiveCount;
      localDaemonActiveCount = td.active_count || 0;
      if (localDaemonActiveCount > 0) {
        syncToolbarAnimation("boost");
      } else {
        clearInterval(localWatchTimer);
        localWatchTimer = null;
        syncToolbarAnimation();
        if (prev > 0) {
          const latest = tasks[0];
          flashToolbarOutcome(!latest || latest.status !== "failed");
        }
      }
    } catch {
      clearInterval(localWatchTimer);
      localWatchTimer = null;
      localDaemonActiveCount = 0;
      syncToolbarAnimation();
      if (getTotalActiveDownloads() === 0) restoreStaticIcon();
    }
  }, 1200);
}

// ---------------------------------------------------------------------------
// Passive webRequest Stream Sniffer (non-blocking, bounded memory)
// ---------------------------------------------------------------------------

function classifyStream(url, contentType) {
  const ct = (contentType || "").toLowerCase();
  const cleanUrl = (url || "").toLowerCase();

  // Skip tiny HLS/DASH transport segments and tracking pixels
  if (/\.(?:ts|m4s|key|vtt|srt)(?:[?#]|$)/i.test(cleanUrl) && !/bilibili|bilivideo|akamaized/i.test(cleanUrl)) {
    return null;
  }
  if (/\.m3u8(?:[?#]|$)/i.test(cleanUrl) || ct.includes("mpegurl")) {
    return { kind: "hls", ext: "ts" };
  }
  if (ct.startsWith("audio/") || /\.(?:mp3|m4a|aac|ogg|opus|flac|wav)(?:[?#]|$)/i.test(cleanUrl)) {
    return { kind: "audio", ext: guessExtFromUrl(url, ct.includes("mpeg") ? "mp3" : "m4a") };
  }
  if (ct.startsWith("video/") || /\.(?:mp4|webm|mov|m4v|flv)(?:[?#]|$)/i.test(cleanUrl)) {
    return { kind: "video", ext: guessExtFromUrl(url, ct.includes("webm") ? "webm" : "mp4") };
  }
  if (ct === "image/gif" || /\.gif(?:[?#]|$)/i.test(cleanUrl)) {
    return { kind: "gif", ext: "gif" };
  }
  return null;
}

const onSendHeadersListener = (details) => {
  if (details.tabId < 0) return;
  const ref = details.requestHeaders?.find((h) => h.name.toLowerCase() === "referer")?.value;
  if (ref) {
    pendingReferers.set(details.requestId, ref);
    if (pendingReferers.size > 400) {
      const firstKey = pendingReferers.keys().next().value;
      pendingReferers.delete(firstKey);
    }
  }
};
try {
  // Chrome/Edge require "extraHeaders" to see Referer; Firefox rejects "extraHeaders" so fall back cleanly.
  chrome.webRequest.onSendHeaders.addListener(
    onSendHeadersListener,
    { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
    ["requestHeaders", "extraHeaders"]
  );
} catch {
  try {
    chrome.webRequest.onSendHeaders.addListener(
      onSendHeadersListener,
      { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
      ["requestHeaders"]
    );
  } catch (err) {
    console.warn("[uni-dl] webRequest.onSendHeaders unavailable:", err);
  }
}

try {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 400) return;
      const hdrs = details.responseHeaders || [];
      const ct = hdrs.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
      const clRaw = hdrs.find((h) => h.name.toLowerCase() === "content-length")?.value || "";
      const crRaw = hdrs.find((h) => h.name.toLowerCase() === "content-range")?.value || "";

      const info = classifyStream(details.url, ct);
      if (!info) return;

      // Parse full size from Content-Range (`bytes 0-65535/12345678`) or Content-Length
      let size = Number(clRaw) || 0;
      const crMatch = crRaw.match(/\/(\d+)$/);
      if (crMatch) size = Number(crMatch[1]) || size;

      // Skip tiny < 40 KB video probes/ads (keep playlists and gifs)
      if ((info.kind === "video" || info.kind === "audio") && size > 0 && size < 40 * 1024) return;

      const referer = pendingReferers.get(details.requestId) || details.initiator || "";
      pendingReferers.delete(details.requestId);

      const list = tabStreams.get(details.tabId) || [];
      const existingIdx = list.findIndex((x) => x.url === details.url);
      const entry = {
        url: details.url,
        kind: info.kind,
        ext: info.ext,
        mime: ct.split(";")[0].trim(),
        size,
        referer,
        ts: Date.now()
      };
      if (existingIdx >= 0) {
        list[existingIdx] = { ...list[existingIdx], ...entry, size: Math.max(list[existingIdx].size || 0, size) };
      } else {
        list.unshift(entry);
        if (list.length > MAX_SNIFFED_PER_TAB) list.length = MAX_SNIFFED_PER_TAB;
      }
      tabStreams.set(details.tabId, list);
      lastActiveWebTabId = details.tabId;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
    ["responseHeaders"]
  );
} catch (err) {
  console.warn("[uni-dl] webRequest.onHeadersReceived unavailable:", err);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
  tabMeta.delete(tabId);
  if (lastActiveWebTabId === tabId) lastActiveWebTabId = 0;
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then((tab) => {
    if (tab && /^https?:\/\//i.test(tab.url || "")) {
      lastActiveWebTabId = tabId;
      tabMeta.set(tabId, { title: tab.title || "", url: tab.url || "" });
    }
  }).catch?.(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    // Clear stale streams when top-level page navigates to a different path
    tabStreams.delete(tabId);
    if (/^https?:\/\//i.test(changeInfo.url)) {
      lastActiveWebTabId = tabId;
    }
  }
  if (tab && /^https?:\/\//i.test(tab.url || "")) {
    tabMeta.set(tabId, { title: tab.title || "", url: tab.url || "" });
  }
});

// ---------------------------------------------------------------------------
// Local Boost Daemon Auto-Detection & Zero-Friction Handshake
// ---------------------------------------------------------------------------

function buildLocalHeaders(settings, extra = {}) {
  const headers = {
    "X-UniDL-Client": "uni-dl-extension",
    ...extra
  };
  if (settings.token) {
    headers["Authorization"] = `Bearer ${settings.token}`;
  }
  return headers;
}

async function probeLocalDaemon(force = false) {
  const now = Date.now();
  const cacheTtl = daemonCache.online ? 8000 : 2000;
  if (!force && now - daemonCache.checkedAt < cacheTtl) {
    return daemonCache;
  }
  const settings = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const resp = await fetch(`${settings.endpoint}/api/health`, {
      signal: controller.signal,
      headers: buildLocalHeaders(settings)
    });
    clearTimeout(timer);
    if (!resp.ok) throw new Error("not ok");
    const data = await resp.json();
    const autoAuth = Boolean(data.extension_auto_auth);
    const needsToken = !autoAuth && Boolean(data.auth_required) && !settings.token;
    daemonCache = {
      checkedAt: now,
      online: true,
      autoAuth,
      needsToken,
      version: data.version || "",
      downloadDir: ""
    };
  } catch {
    clearTimeout(timer);
    daemonCache = {
      checkedAt: now,
      online: false,
      autoAuth: false,
      needsToken: false,
      version: "",
      downloadDir: ""
    };
  }
  return daemonCache;
}

async function canUseLocalBoost(settings, forceOnMiss = false) {
  if (settings.modePref === "standalone") return false;
  let health = await probeLocalDaemon(false);
  if (forceOnMiss && !health.online) {
    health = await probeLocalDaemon(true);
  }
  return health.online && !health.needsToken;
}

function isDaemonUnreachableError(err) {
  if (!err) return false;
  if (err.isHttpError) return false;
  const msg = String(err.message || err);
  return err.name === "TypeError" || err.name === "AbortError" || /failed to fetch|networkerror|err_connection|abort/i.test(msg);
}

async function collectCookies(targetUrl, pageUrl) {
  const urls = new Set();
  if (isHttpUrl(targetUrl)) urls.add(targetUrl);
  if (isHttpUrl(pageUrl)) urls.add(pageUrl);
  const seen = new Set();
  const out = [];
  for (const u of urls) {
    try {
      const list = await chrome.cookies.getAll({ url: u });
      for (const c of list) {
        const key = `${c.domain}|${c.path}|${c.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          domain: c.domain,
          hostOnly: Boolean(c.hostOnly),
          path: c.path,
          secure: Boolean(c.secure),
          expirationDate: c.expirationDate || 0,
          name: c.name,
          value: c.value
        });
      }
    } catch {
      // Ignore restricted URLs
    }
  }
  return out;
}

async function sendToLocalDaemon(payload) {
  const settings = await getSettings();
  let cookies = [];
  if (settings.sendCookies && !payload.skipCookies) {
    const primaryUrl = payload.url || (Array.isArray(payload.urls) ? payload.urls[0] : "");
    cookies = await collectCookies(primaryUrl, payload.referer || "");
  }
  const body = {
    ...payload,
    user_agent: navigator.userAgent,
    cookies
  };
  delete body.skipCookies;

  const resp = await fetch(`${settings.endpoint}/api/download`, {
    method: "POST",
    headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
    body: JSON.stringify(body)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    const err = new Error(data.error || `本机服务返回 HTTP ${resp.status}`);
    err.isHttpError = true;
    err.status = resp.status;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// DNR Request Header Injection (Anti-Hotlink Referer & Mobile UA)
// ---------------------------------------------------------------------------

function allocRuleId() {
  const id = nextDnrRuleId++;
  if (nextDnrRuleId > 3095) nextDnrRuleId = 3000;
  return id;
}

async function addTempHeaderRule(url, headersObj) {
  if (!isHttpUrl(url) || !headersObj) return null;
  const entries = Object.entries(headersObj).filter(([, v]) => Boolean(v));
  if (!entries.length) return null;
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  const ruleId = allocRuleId();
  const requestHeaders = entries.map(([header, value]) => ({
    header,
    operation: "set",
    value: String(value)
  }));
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders },
          condition: {
            requestDomains: [host],
            resourceTypes: ["other", "media", "image", "xmlhttprequest"]
          }
        }
      ]
    });
    return ruleId;
  } catch {
    return null;
  }
}

async function removeHeaderRule(ruleId) {
  if (!ruleId) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch {
    // Ignore
  }
}

async function fetchTextWithHeaders(url, headersObj) {
  const ruleId = await addTempHeaderRule(url, headersObj);
  try {
    const resp = await fetch(url, { credentials: "include", redirect: "follow" });
    const text = await resp.text();
    return { finalUrl: resp.url || url, status: resp.status, text };
  } finally {
    await removeHeaderRule(ruleId);
  }
}

// ---------------------------------------------------------------------------
// On-Demand Offscreen Document (Chrome 0 MB idle RAM) / Direct Worker (Firefox)
// ---------------------------------------------------------------------------

async function ensureOffscreen() {
  if (!HAS_OFFSCREEN_API) return;
  if (offscreenIdleTimer) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
  }
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (existing.length > 0) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Create temporary Blob URLs for lossless MP4 audio extraction and HLS stream merging"
    });
  } catch (err) {
    if (!String(err?.message || "").includes("single offscreen document")) {
      throw err;
    }
  }
}

function scheduleOffscreenClose() {
  if (!HAS_OFFSCREEN_API) return;
  if (offscreenIdleTimer) clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = setTimeout(async () => {
    if (activeBlobUrls.size > 0) {
      scheduleOffscreenClose();
      return;
    }
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }, 15000);
}

function releaseBlobUrl(blobUrl) {
  if (!blobUrl) return;
  if (HAS_OFFSCREEN_API) {
    chrome.runtime.sendMessage({ target: "unidl-offscreen", action: "revoke", blobUrl }).catch?.(() => {});
    scheduleOffscreenClose();
  } else {
    revokeBlobUrl(blobUrl);
  }
}

async function callOffscreen(payload) {
  if (!HAS_OFFSCREEN_API) {
    const res = await runMediaAction(payload);
    if (!res?.ok) throw new Error(res?.error || "浏览器离线媒体处理失败");
    return res;
  }
  await ensureOffscreen();
  const resp = await chrome.runtime.sendMessage({ target: "unidl-offscreen", ...payload });
  scheduleOffscreenClose();
  if (!resp?.ok) {
    throw new Error(resp?.error || "浏览器离线媒体处理失败");
  }
  return resp;
}

// ---------------------------------------------------------------------------
// Native Browser Download Tracking & Cleanup
// ---------------------------------------------------------------------------

chrome.downloads.onChanged.addListener((delta) => {
  const id = delta.id;
  const task = standaloneTasks.find((t) => t.downloadId === id);

  if (delta.state?.current === "complete") {
    const wasTracked = activeDownloadIds.delete(id);
    if (task) {
      updateStandaloneTask(task.id, { status: "done", progress: 100, message: "下载完成" });
      notifyTaskOutcome({ ...task, status: "done" });
    }
    const blobUrl = activeBlobUrls.get(id);
    if (blobUrl) {
      activeBlobUrls.delete(id);
      releaseBlobUrl(blobUrl);
    }
    const ruleId = dnrCleanupByDownload.get(id);
    if (ruleId) {
      dnrCleanupByDownload.delete(id);
      removeHeaderRule(ruleId);
    }
    if (wasTracked) {
      syncToolbarAnimation();
      restoreBrowserDownloadUi();
      if (getTotalActiveDownloads() === 0) flashToolbarOutcome(true);
    }
  } else if (delta.state?.current === "interrupted") {
    const wasTracked = activeDownloadIds.delete(id);
    const canceled = delta.error?.current === "USER_CANCELED";
    if (task) {
      updateStandaloneTask(task.id, {
        status: canceled ? "canceled" : "failed",
        error: delta.error?.current || "下载中断"
      });
      if (!canceled) {
        notifyTaskOutcome({ ...task, status: "failed", error: delta.error?.current || "下载中断" });
      }
    }
    const blobUrl = activeBlobUrls.get(id);
    if (blobUrl) {
      activeBlobUrls.delete(id);
      releaseBlobUrl(blobUrl);
    }
    const ruleId = dnrCleanupByDownload.get(id);
    if (ruleId) {
      dnrCleanupByDownload.delete(id);
      removeHeaderRule(ruleId);
    }
    if (wasTracked) {
      syncToolbarAnimation();
      restoreBrowserDownloadUi();
      if (getTotalActiveDownloads() === 0) {
        if (canceled) restoreStaticIcon();
        else flashToolbarOutcome(false);
      }
    }
  }
});

async function triggerBrowserDownload({ url, filename, referer, userAgent, blobUrl, taskId, mode = "video", tabId = 0 }) {
  const settings = await getSettings();
  const subdir = getStandaloneSubdir(settings, mode);
  const safePath = `${subdir}/${filename}`;
  if (taskId && tabId) rememberTaskOrigin(taskId, tabId);
  let ruleId = null;
  if (!blobUrl && isHttpUrl(url)) {
    const hdrs = {};
    if (referer && isHttpUrl(referer)) hdrs.referer = referer;
    if (userAgent) hdrs["user-agent"] = userAgent;
    if (Object.keys(hdrs).length) {
      ruleId = await addTempHeaderRule(url, hdrs);
    }
  }

  if (settings.silentBrowserDownload) {
    suppressBrowserDownloadUi();
  }

  try {
    const downloadId = await chrome.downloads.download({
      url: blobUrl || url,
      filename: safePath,
      conflictAction: "uniquify",
      saveAs: false
    });
    activeDownloadIds.add(downloadId);
    syncToolbarAnimation("standalone");
    // Guard against the race where a tiny cached/blob download finishes BEFORE add() ran
    chrome.downloads.search({ id: downloadId }).then((items) => {
      const info = items?.[0];
      if (!info || info.state !== "in_progress") {
        const removed = activeDownloadIds.delete(downloadId);
        const curTask = standaloneTasks.find((t) => t.id === taskId);
        if (taskId && info?.state === "complete") {
          updateStandaloneTask(taskId, { downloadId, status: "done", progress: 100, message: "下载完成" });
          if (curTask) notifyTaskOutcome({ ...curTask, downloadId, status: "done" });
        } else if (taskId && info?.state === "interrupted") {
          const st = info.error === "USER_CANCELED" ? "canceled" : "failed";
          updateStandaloneTask(taskId, {
            downloadId,
            status: st,
            error: info.error || "下载中断"
          });
          if (curTask && st === "failed") notifyTaskOutcome({ ...curTask, downloadId, status: "failed", error: info.error || "下载中断" });
        }
        if (removed) {
          syncToolbarAnimation();
          restoreBrowserDownloadUi();
          if (getTotalActiveDownloads() === 0 && info?.state === "complete") {
            flashToolbarOutcome(true);
          }
        }
      }
    }).catch(() => {});
    if (blobUrl) activeBlobUrls.set(downloadId, blobUrl);
    if (ruleId) {
      dnrCleanupByDownload.set(downloadId, ruleId);
      setTimeout(() => {
        if (dnrCleanupByDownload.get(downloadId) === ruleId) {
          dnrCleanupByDownload.delete(downloadId);
          removeHeaderRule(ruleId);
        }
      }, 90000);
    }
    if (taskId) {
      updateStandaloneTask(taskId, { downloadId, status: "running", message: `下载中 · ${safePath}` });
    }
    return downloadId;
  } catch (err) {
    restoreBrowserDownloadUi();
    if (ruleId) await removeHeaderRule(ruleId);
    if (blobUrl) {
      releaseBlobUrl(blobUrl);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Live Page State Inspector (world: MAIN) for XHS / Bilibili / Kuaishou
// ---------------------------------------------------------------------------

async function readLivePageState(tabId, platform) {
  if (!tabId) return null;
  if (!["xiaohongshu", "bilibili", "kuaishou"].includes(platform)) return null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [platform],
      func: (plat) => {
        try {
          if (plat === "xiaohongshu" && window.__INITIAL_STATE__) {
            return JSON.parse(JSON.stringify(window.__INITIAL_STATE__));
          }
          if (plat === "bilibili" && window.__playinfo__) {
            return { playinfo: JSON.parse(JSON.stringify(window.__playinfo__)) };
          }
          if (plat === "kuaishou" && window.__APOLLO_STATE__) {
            return JSON.parse(JSON.stringify(window.__APOLLO_STATE__));
          }
        } catch {
          return null;
        }
        return null;
      }
    });
    return res?.[0]?.result || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Standalone Execution Pipeline
// ---------------------------------------------------------------------------

async function executeStandaloneItem(item, titleBase, idx, total, mode, pageUrl, tabId = 0) {
  const numSuffix = total > 1 ? `_${String(idx + 1).padStart(2, "0")}` : "";
  const referer = item.referer || pageUrl || "";

  if (item.kind === "hls") {
    const task = recordStandaloneTask({
      title: `${titleBase}${numSuffix}`,
      url: item.url,
      engine: "standalone-hls",
      mode,
      message: "正在拉取并合并 HLS 流分片..."
    });
    const ruleId = await addTempHeaderRule(item.url, { referer, "user-agent": item.userAgent });
    try {
      const merged = await callOffscreen({ action: "mergeHls", url: item.url });
      const filename = `${titleBase}${numSuffix}.${merged.ext || "ts"}`;
      await triggerBrowserDownload({ blobUrl: merged.blobUrl, filename, taskId: task.id, mode, tabId });
      return { ok: true, count: 1, engine: "standalone-hls", detail: `${merged.segmentCount} 分片合并完成` };
    } catch (err) {
      updateStandaloneTask(task.id, { status: "failed", error: err.message });
      throw err;
    } finally {
      await removeHeaderRule(ruleId);
    }
  }

  if (item.convertToGif) {
    const task = recordStandaloneTask({
      title: `${titleBase}${numSuffix}.gif`,
      url: item.url,
      engine: "standalone-gif",
      mode: "image",
      message: "正在浏览器内编码为真实 GIF 动图..."
    });
    const ruleId = await addTempHeaderRule(item.url, { referer, "user-agent": item.userAgent });
    try {
      const converted = await callOffscreen({ action: "convertToGif", url: item.url });
      const filename = `${titleBase}${numSuffix}.gif`;
      await triggerBrowserDownload({ blobUrl: converted.blobUrl, filename, taskId: task.id, mode: "image", tabId });
      return { ok: true, count: 1, engine: "standalone-gif", detail: `${filename} (${converted.frameCount} 帧)` };
    } catch (err) {
      updateStandaloneTask(task.id, { status: "failed", error: err.message });
      throw err;
    } finally {
      await removeHeaderRule(ruleId);
    }
  }

  if (item.extractAudio) {
    const task = recordStandaloneTask({
      title: `${titleBase}${numSuffix}`,
      url: item.url,
      engine: "standalone-aac",
      mode: "audio",
      message: "正在浏览器内无损分离音频轨道..."
    });
    const ruleId = await addTempHeaderRule(item.url, { referer, "user-agent": item.userAgent });
    try {
      const extracted = await callOffscreen({ action: "extractAudio", url: item.url });
      const filename = `${titleBase}${numSuffix}.${extracted.ext || "aac"}`;
      await triggerBrowserDownload({ blobUrl: extracted.blobUrl, filename, taskId: task.id, mode: "audio", tabId });
      return { ok: true, count: 1, engine: "standalone-aac", detail: `已无损提取 .${extracted.ext} 音轨` };
    } catch (err) {
      if (item.fallbackAudioUrl && isHttpUrl(item.fallbackAudioUrl)) {
        const ext = guessExtFromUrl(item.fallbackAudioUrl, "mp3");
        const filename = `${titleBase}${numSuffix}.${ext}`;
        await triggerBrowserDownload({ url: item.fallbackAudioUrl, filename, referer, taskId: task.id, mode: "audio", tabId });
        return { ok: true, count: 1, engine: "standalone-audio", detail: `已下载背景音乐 (.${ext})` };
      }
      updateStandaloneTask(task.id, { status: "failed", error: err.message });
      throw err;
    } finally {
      await removeHeaderRule(ruleId);
    }
  }

  // Standard direct media download (image / gif / video / audio)
  const ext = item.ext || guessExtFromUrl(item.url, mode === "image" ? "jpg" : mode === "audio" ? "m4a" : "mp4");
  const filename = `${titleBase}${numSuffix}.${ext}`;
  const task = recordStandaloneTask({
    title: filename,
    url: item.url,
    engine: "standalone",
    mode,
    message: "正在下载..."
  });
  try {
    await triggerBrowserDownload({
      url: item.url,
      filename,
      referer,
      userAgent: item.userAgent,
      taskId: task.id,
      mode,
      tabId
    });
    return { ok: true, count: 1, engine: "standalone", detail: filename };
  } catch (err) {
    updateStandaloneTask(task.id, { status: "failed", error: err.message });
    throw err;
  }
}

async function runStandaloneDownload(payload, tabId) {
  inFlightStandaloneJobs++;
  syncToolbarAnimation("standalone");
  try {
    return await _runStandaloneDownloadInner(payload, tabId);
  } finally {
    inFlightStandaloneJobs = Math.max(0, inFlightStandaloneJobs - 1);
    syncToolbarAnimation();
  }
}

async function _runStandaloneDownloadInner(payload, tabId) {
  const mode = payload.mode || "video"; // video | audio | image
  const pageUrl = payload.pageUrl || "";
  const titleBase = sanitizeFilename(payload.filenameHint || payload.title || "media", 56, "media");

  // 1. Browser-only DOM captures (Canvas PNG / inline SVG / data: URL)
  if (payload.targetKind === "svg" && payload.svgText) {
    const task = recordStandaloneTask({ title: `${titleBase}.svg`, url: pageUrl, engine: "standalone-svg", mode: "image" });
    const blobRes = await callOffscreen({ action: "createBlob", text: payload.svgText, mime: "image/svg+xml;charset=utf-8" });
    await triggerBrowserDownload({ blobUrl: blobRes.blobUrl, filename: `${titleBase}.svg`, taskId: task.id, mode: "image", tabId });
    return { ok: true, modeUsed: "standalone", count: 1, label: "SVG 矢量图", detail: `${titleBase}.svg` };
  }

  if ((payload.targetKind === "canvas" || payload.targetKind === "data-url") && payload.dataUrl) {
    const extMatch = payload.dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml|avif)/i);
    const ext = extMatch ? extMatch[1].toLowerCase().replace("jpeg", "jpg").replace("svg+xml", "svg") : "png";
    const task = recordStandaloneTask({ title: `${titleBase}.${ext}`, url: pageUrl, engine: "standalone-dom", mode: "image" });
    const blobRes = await callOffscreen({ action: "createBlob", dataUrl: payload.dataUrl });
    await triggerBrowserDownload({ blobUrl: blobRes.blobUrl, filename: `${titleBase}.${ext}`, taskId: task.id, mode: "image", tabId });
    return { ok: true, modeUsed: "standalone", count: 1, label: payload.targetKind === "canvas" ? "Canvas 图像" : "内嵌图片", detail: `${titleBase}.${ext}` };
  }

  // 2. Direct single image or gallery array resolved from DOM
  if (payload.targetKind === "direct-image" && isHttpUrl(payload.url)) {
    const orig = upgradeImageUrl(payload.url);
    const res = await executeStandaloneItem(
      { url: orig, ext: guessExtFromUrl(orig, "jpg"), kind: "image", referer: pageUrl },
      titleBase,
      0,
      1,
      "image",
      pageUrl,
      tabId
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: "单图原图", detail: res.detail };
  }

  if (payload.targetKind === "gallery-urls" && Array.isArray(payload.urls) && payload.urls.length) {
    const cleanUrls = [...new Set(payload.urls.filter(isHttpUrl).map(upgradeImageUrl))].slice(0, 30);
    for (let i = 0; i < cleanUrls.length; i++) {
      await executeStandaloneItem(
        { url: cleanUrls[i], ext: guessExtFromUrl(cleanUrls[i], "jpg"), kind: "image", referer: pageUrl },
        titleBase,
        i,
        cleanUrls.length,
        "image",
        pageUrl,
        tabId
      );
    }
    return { ok: true, modeUsed: "standalone", count: cleanUrls.length, label: `图集 ${cleanUrls.length} 张`, detail: "已通过浏览器独立下载" };
  }

  // 2b. Single direct GIF <video> (e.g. Twitter tweet_video/*.mp4) -> convert ONLY this clip to real .gif!
  if (payload.targetKind === "gif-video" && payload.isSingleDirect && isHttpUrl(payload.url)) {
    const isAlreadyGif = /\.gif(?:[?#]|$)/i.test(payload.url);
    const res = await executeStandaloneItem(
      {
        url: payload.url,
        ext: "gif",
        kind: isAlreadyGif ? "image" : "video",
        convertToGif: !isAlreadyGif,
        referer: pageUrl
      },
      titleBase,
      0,
      1,
      "image",
      pageUrl,
      tabId
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: "独立动图 GIF", detail: res.detail };
  }

  // 3. Direct non-blob <video>/<audio> URL resolved from element
  if (payload.targetKind === "media-url" && isHttpUrl(payload.url)) {
    const isHls = /\.m3u8(?:[?#]|$)/i.test(payload.url);
    const isAud = /\.(?:mp3|m4a|aac|ogg|opus|flac|wav)(?:[?#]|$)/i.test(payload.url);
    const res = await executeStandaloneItem(
      {
        url: payload.url,
        ext: isHls ? "ts" : guessExtFromUrl(payload.url, isAud ? "m4a" : "mp4"),
        kind: isHls ? "hls" : isAud ? "audio" : "video",
        extractAudio: mode === "audio" && !isAud,
        convertToGif: mode === "image" && !isHls && !isAud,
        referer: pageUrl
      },
      titleBase,
      0,
      1,
      mode,
      pageUrl,
      tabId
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: mode === "audio" ? "独立提取音频" : "独立直链下载", detail: res.detail };
  }

  // 4. Platform-specific & generic page extractors
  const targetUrl = isHttpUrl(payload.url) ? payload.url : pageUrl;
  if (!isHttpUrl(targetUrl)) {
    throw new Error("未能在拖放目标中识别出有效的媒体或链接");
  }

  const platform = detectPlatform(targetUrl);
  const sniffed = tabId ? tabStreams.get(tabId) || [] : [];
  const helpers = { fetchTextWithHeaders };
  const liveState =
    tabId && pageUrl && detectPlatform(pageUrl) === platform ? await readLivePageState(tabId, platform) : null;

  let extracted = null;
  if (platform === "douyin") {
    try {
      extracted = await extractDouyinStandalone(targetUrl, mode, helpers);
    } catch (dyErr) {
      // Fallback to sniffed stream on live Douyin tab if share page rate-limited
      const sniffedFallback = await extractGenericStandalone(targetUrl, mode, sniffed, payload.title).catch(() => null);
      if (sniffedFallback) {
        extracted = sniffedFallback;
      } else {
        throw dyErr;
      }
    }
  } else if (platform === "xiaohongshu") {
    extracted = await extractXhsStandalone(targetUrl, mode, liveState, helpers);
  } else if (platform === "kuaishou") {
    extracted = await extractKuaishouStandalone(targetUrl, mode, liveState, helpers);
  } else if (platform === "twitter") {
    extracted = await extractTwitterStandalone(targetUrl, mode, sniffed);
  } else if (platform === "bilibili") {
    extracted = await extractBilibiliStandalone(targetUrl, mode, liveState, payload.title);
  } else {
    extracted = await extractGenericStandalone(targetUrl, mode, sniffed, payload.title);
  }

  if (!extracted?.items?.length) {
    throw new Error("未能从目标元素解析出可下载的媒体");
  }

  let totalCount = 0;
  let lastDetail = "";
  for (let i = 0; i < extracted.items.length; i++) {
    const r = await executeStandaloneItem(
      extracted.items[i],
      extracted.title || titleBase,
      i,
      extracted.items.length,
      mode,
      pageUrl || targetUrl,
      tabId
    );
    totalCount += r.count;
    lastDetail = r.detail;
  }

  return {
    ok: true,
    modeUsed: "standalone",
    count: totalCount,
    label: `独立模式 · ${extracted.platform}`,
    detail: totalCount > 1 ? `已开始下载 ${totalCount} 个文件` : lastDetail
  };
}

// ---------------------------------------------------------------------------
// Unified Dual-Mode Drop Dispatcher
// ---------------------------------------------------------------------------

async function saveDomDataToLocalDaemon(payload, settings) {
  const resp = await fetch(`${settings.endpoint}/api/save-data`, {
    method: "POST",
    headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      category: "image",
      title: payload.filenameHint || payload.title || "capture",
      page_url: payload.pageUrl || "",
      svg_text: payload.svgText || "",
      data_url: payload.dataUrl || ""
    })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.isHttpError = true;
    err.status = resp.status;
    throw err;
  }
  return data;
}

function trackSubmittedLocalTasks(tasks, tabId) {
  if (!Array.isArray(tasks)) return;
  for (const t of tasks) {
    if (!t?.id) continue;
    watchedLocalTaskIds.add(t.id);
    if (tabId) rememberTaskOrigin(t.id, tabId);
  }
}

async function handleDropAction(payload, tabId) {
  const settings = await getSettings();
  const mode = payload.mode || "video"; // video | audio | image
  const localReady = await canUseLocalBoost(settings, true);

  // Pure DOM captures (canvas / inline svg / data: image):
  // If local daemon is connected, save directly into custom image_dir; else save via Standalone.
  if (["canvas", "svg", "data-url"].includes(payload.targetKind)) {
    if (localReady && settings.modePref !== "standalone") {
      try {
        const saved = await saveDomDataToLocalDaemon(payload, settings);
        flashToolbarOutcome(true);
        const taskObj = saved.task
          ? { ...saved.task, source: "boost" }
          : { id: `dom_${Date.now()}`, source: "boost", status: "done", title: saved.filename || "capture", files: saved.path ? [saved.path] : [], mode: "image" };
        return {
          ok: true,
          modeUsed: "boost",
          count: 1,
          label: payload.targetKind === "svg" ? "SVG 已保存 · 点击查看" : "图像已保存 · 点击查看",
          detail: saved.filename || saved.path,
          revealTask: taskObj
        };
      } catch (localErr) {
        if (settings.modePref === "local" || !isDaemonUnreachableError(localErr)) throw localErr;
        daemonCache.online = false;
      }
    }
    return runStandaloneDownload(payload, tabId);
  }

  // Decide whether to route to Local Boost (`udl-daemon`)
  if (localReady) {
    // Multi-image DOM gallery capture -> submit upgraded URLs directly to image_dir
    if (payload.targetKind === "gallery-urls" && Array.isArray(payload.urls) && payload.urls.length) {
      const cleanUrls = [...new Set(payload.urls.filter(isHttpUrl).map(upgradeImageUrl))].slice(0, 30);
      try {
        const res = await sendToLocalDaemon({
          urls: cleanUrls,
          referer: payload.pageUrl || "",
          media_hint: "image",
          category: "image",
          as_gif: true
        });
        trackSubmittedLocalTasks(res.tasks, tabId);
        localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count || cleanUrls.length);
        syncToolbarAnimation("boost");
        startLocalTaskWatcher();
        return {
          ok: true,
          modeUsed: "boost",
          count: res.count || cleanUrls.length,
          label: `本地加速 · 区域图集 ${cleanUrls.length} 张`,
          detail: "已加入图片目录队列"
        };
      } catch (localErr) {
        if (settings.modePref === "local" || !isDaemonUnreachableError(localErr)) throw localErr;
        daemonCache.online = false;
      }
    }

    const rawTargetUrl = isHttpUrl(payload.url) ? payload.url : payload.pageUrl;
    const targetUrl = payload.targetKind === "direct-image" ? upgradeImageUrl(rawTargetUrl) : rawTargetUrl;
    if (isHttpUrl(targetUrl)) {
      // Whenever user dragged「泛图片」(mode === "image"), ALWAYS enable as_gif=true so
      // Twitter/X GIFs, Pixiv Ugoira, Imgur, Tenor, Giphy, and LivePhotos save as genuine .gif (never .mp4)
      // while static JPG/PNG/WebP images pass through untouched!
      const asGif = mode === "image";
      const mediaHint =
        payload.targetKind === "direct-image"
          ? "image"
          : payload.targetKind === "gif-video" && payload.isSingleDirect
            ? "video"
            : payload.targetKind === "media-url"
              ? mode === "audio"
                ? "audio"
                : "video"
              : "page";
      try {
        const res = await sendToLocalDaemon({
          url: targetUrl,
          referer: payload.pageUrl || targetUrl,
          title_hint: mediaHint === "page" ? payload.title || "" : "",
          media_hint: mediaHint,
          category: mode,
          quality: payload.quality || "best",
          audio_only: mode === "audio",
          as_gif: asGif
        });
        trackSubmittedLocalTasks(res.tasks, tabId);
        localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count || 1);
        syncToolbarAnimation("boost");
        startLocalTaskWatcher();
        const plan = res.tasks?.[0]?.engine_plan?.join(" → ") || "auto";
        const kindTag =
          mode === "audio"
            ? "MP3 音频"
            : payload.targetKind === "direct-image"
              ? "单图原图"
              : payload.targetKind === "gif-video"
                ? "动图 GIF"
                : mode === "image"
                  ? "图集 / GIF"
                  : "视频";
        return {
          ok: true,
          modeUsed: "boost",
          count: res.count || 1,
          label: `本地加速 · ${kindTag}`,
          detail: `路由 ${plan}`
        };
      } catch (localErr) {
        if (settings.modePref === "local" || !isDaemonUnreachableError(localErr)) throw localErr;
        daemonCache.online = false;
      }
    }
  }

  if (settings.modePref === "local" && !localReady) {
    throw new Error("当前已锁定「仅本地加速」模式，但未检测到本机 udl 后台服务（可切回自动模式或运行 udl serve --bg）");
  }

  return runStandaloneDownload(payload, tabId);
}

async function handleBatchAction(payload, tabId) {
  const settings = await getSettings();
  const localReady = await canUseLocalBoost(settings, true);
  const text = (payload.text || "").trim();
  if (!text) throw new Error("请先粘贴至少一条链接或分享文案");

  if (localReady) {
    const mode = payload.mode || "video";
    const category = mode === "audio" ? "audio" : mode === "gif" || mode === "image" ? "image" : "video";
    const res = await sendToLocalDaemon({
      text,
      category,
      quality: payload.quality || "best",
      audio_only: mode === "audio",
      as_gif: mode === "gif" || mode === "image",
      skipCookies: true
    });
    trackSubmittedLocalTasks(res.tasks, tabId);
    localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count || 1);
    syncToolbarAnimation("boost");
    startLocalTaskWatcher();
    return { ok: true, modeUsed: "boost", count: res.count || 0, detail: `已提交 ${res.count || 0} 条到本机队列` };
  }

  if (settings.modePref === "local") {
    throw new Error("未检测到本机 udl 服务，无法使用仅本地模式");
  }

  // Standalone batch extraction of HTTP(S) URLs
  const urls = [...new Set(text.match(/https?:\/\/[^\s"'<>，。；！）)】]+/gi) || [])];
  if (!urls.length) {
    throw new Error("未在文本中识别到 HTTP(S) 链接（解析裸 BV 号或迅雷链需要本机 udl 后台）");
  }

  let okCount = 0;
  const errors = [];
  for (const u of urls) {
    try {
      const r = await runStandaloneDownload({ mode: payload.mode || "video", targetKind: "permalink", url: u, pageUrl: u }, tabId);
      okCount += r.count || 1;
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (!okCount) {
    throw new Error(errors[0] || "批量独立下载未能成功解析链接");
  }
  return {
    ok: true,
    modeUsed: "standalone",
    count: okCount,
    detail: errors.length ? `成功 ${okCount} 个，${errors.length} 条需本地加速` : `独立模式已开始下载 ${okCount} 个文件`
  };
}

// ---------------------------------------------------------------------------
// Toolbar Icon Click & Shortcut -> Toggle In-Page 3-Button Drag Dock
// ---------------------------------------------------------------------------

async function toggleDockOnTab(tab) {
  let activeTab = tab;
  if (!activeTab?.id) {
    const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = queried;
  }
  const tabId = activeTab?.id;
  const url = activeTab?.url || "";
  if (!tabId || !/^https?:\/\//i.test(url)) {
    // Restricted browser page (chrome://, edge://, New Tab, Web Store) -> open full manager tab
    await chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") });
    return;
  }

  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: "UNIDL_TOGGLE_DOCK" });
    if (resp?.ok) return;
    throw new Error(resp?.error || "no valid response from dock");
  } catch {
    // Tab was open before extension install/reload -> inject dock.js on the fly!
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["dock.js"] });
      const resp2 = await chrome.tabs.sendMessage(tabId, { type: "UNIDL_TOGGLE_DOCK" });
      if (resp2?.ok) return;
      throw new Error(resp2?.error || "dock mount failed after inject");
    } catch (err) {
      console.warn("[uni-dl] falling back to panel.html:", err);
      await chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") });
    }
  }
}

// ---------------------------------------------------------------------------
// Unified Message Router (dock.js + panel.html)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || msg.target === "unidl-offscreen") return false;
  const tabId = msg.tabId || sender.tab?.id || 0;

  if (msg.type === "UNIDL_GET_STATE") {
    (async () => {
      const settings = await getSettings();
      const daemon = await probeLocalDaemon(Boolean(msg.force));
      const localReady = settings.modePref !== "standalone" && daemon.online && !daemon.needsToken;
      let localTasks = [];
      let activeCount = 0;

      await reconcileActiveBrowserDownloads();
      if (localReady) {
        try {
          const r = await fetch(`${settings.endpoint}/api/tasks`, { headers: buildLocalHeaders(settings) });
          if (r.ok) {
            const td = await r.json();
            localTasks = (td.tasks || []).map((t) => ({ ...t, source: "boost" }));
            activeCount = td.active_count || 0;
            localDaemonActiveCount = activeCount;
            daemon.downloadDir = td.download_dir || "";
            daemon.videoDir = td.video_dir || "";
            daemon.audioDir = td.audio_dir || "";
            daemon.imageDir = td.image_dir || "";
            if (activeCount > 0) {
              syncToolbarAnimation("boost");
              startLocalTaskWatcher();
            } else {
              syncToolbarAnimation();
            }
          }
        } catch {
          // Ignore transient poll failure
        }
      } else {
        localDaemonActiveCount = 0;
        syncToolbarAnimation();
      }

      const extActive = standaloneTasks.filter((t) => t.status === "running").length;
      const mergedTasks = [...standaloneTasks, ...localTasks]
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
        .slice(0, 25);

      const senderIsWeb = Boolean(sender.tab?.url && /^https?:\/\//i.test(sender.tab.url));
      const streamTabId = senderIsWeb ? tabId : (tabId && tabStreams.has(tabId) ? tabId : lastActiveWebTabId);
      const sniffedStreams = streamTabId ? (tabStreams.get(streamTabId) || []).slice(0, 20) : [];
      const meta = streamTabId ? tabMeta.get(streamTabId) || null : null;

      sendResponse({
        ok: true,
        extVersion: EXT_VERSION,
        engineMode: localReady ? "boost" : "standalone",
        daemon,
        versionMismatch: buildVersionMismatch(daemon),
        remoteUpdate: getRemoteUpdateNotice(),
        settings,
        sniffedTabId: streamTabId || 0,
        sniffedTabTitle: meta?.title || "",
        sniffedTabUrl: meta?.url || "",
        sniffedCount: sniffedStreams.length,
        sniffedStreams,
        activeCount: activeCount + extActive,
        tasks: mergedTasks
      });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_DROP_DOWNLOAD") {
    handleDropAction(msg.payload || {}, tabId)
      .then((res) => {
        sendResponse(res);
      })
      .catch((err) => {
        flashToolbarOutcome(false);
        sendResponse({ ok: false, error: err?.message || "下载失败" });
      });
    return true;
  }

  if (msg.type === "UNIDL_DOWNLOAD_SNIFFED") {
    const stream = msg.stream || {};
    const mode = msg.mode || (stream.kind === "audio" ? "audio" : stream.kind === "gif" ? "image" : "video");
    const pageUrl = msg.pageUrl || stream.referer || "";
    const payload = {
      mode,
      targetKind: stream.kind === "gif" ? "direct-image" : "media-url",
      url: stream.url || "",
      pageUrl,
      title: msg.title || ""
    };
    handleDropAction(payload, msg.tabId || tabId)
      .then((res) => sendResponse(res))
      .catch((err) => {
        flashToolbarOutcome(false);
        sendResponse({ ok: false, error: err?.message || "嗅探流下载失败" });
      });
    return true;
  }

  if (msg.type === "UNIDL_CLEAR_SNIFFED") {
    const targetTabId = msg.tabId || (sender.tab?.url && /^https?:\/\//i.test(sender.tab.url) ? tabId : lastActiveWebTabId);
    if (targetTabId) tabStreams.delete(targetTabId);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "UNIDL_BATCH") {
    handleBatchAction(msg.payload || {}, tabId)
      .then((res) => {
        sendResponse(res);
      })
      .catch((err) => {
        flashToolbarOutcome(false);
        sendResponse({ ok: false, error: err?.message || "批量下载失败" });
      });
    return true;
  }

  if (msg.type === "UNIDL_SAVE_SETTINGS") {
    (async () => {
      await chrome.storage.local.set(msg.settings || {});
      const daemon = await probeLocalDaemon(true);
      const settings = await getSettings();
      if (!settings.silentBrowserDownload) {
        downloadUiSuppressed = true;
        try {
          chrome.downloads?.setUiOptions?.({ enabled: true })?.catch?.(() => {});
        } catch {
          // Ignore
        }
        downloadUiSuppressed = false;
      }
      sendResponse({ ok: true, daemon, settings });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_SAVE_LOCAL_DIRS") {
    (async () => {
      const settings = await getSettings();
      const resp = await fetch(`${settings.endpoint}/api/config`, {
        method: "POST",
        headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
        body: JSON.stringify(msg.dirs || {})
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `保存本机目录失败 (HTTP ${resp.status})`);
      }
      daemonCache.downloadDir = data.download_dir || "";
      daemonCache.videoDir = data.video_dir || "";
      daemonCache.audioDir = data.audio_dir || "";
      daemonCache.imageDir = data.image_dir || "";
      sendResponse({ ok: true, dirs: data });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_PICK_LOCAL_DIR") {
    (async () => {
      const settings = await getSettings();
      const resp = await fetch(`${settings.endpoint}/api/pick-dir`, {
        method: "POST",
        headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
        body: JSON.stringify({ category: msg.category || "" })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `打开目录选择器失败 (HTTP ${resp.status})`);
      }
      sendResponse({ ok: true, path: data.path || "", canceled: Boolean(data.canceled) });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_OPEN_DIR") {
    (async () => {
      const settings = await getSettings();
      const daemon = await probeLocalDaemon();
      const category = msg.category || "";
      if (settings.modePref !== "standalone" && daemon.online && !daemon.needsToken) {
        const r = await fetch(`${settings.endpoint}/api/open-dir`, {
          method: "POST",
          headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
          body: JSON.stringify({ category })
        });
        const data = await r.json().catch(() => ({}));
        if (r.ok && data.ok !== false) {
          sendResponse({ ok: true, path: data.path || "" });
          return;
        }
        if (category || settings.modePref === "local") {
          sendResponse({ ok: false, error: data.error || `打开目录失败 (HTTP ${r.status})` });
          return;
        }
      }
      try {
        chrome.downloads.showDefaultFolder();
        sendResponse({ ok: true, mode: "browser" });
      } catch {
        try {
          await chrome.tabs.create({ url: "chrome://downloads/" });
          sendResponse({ ok: true, fallback: true, warning: "已打开浏览器下载管理页" });
        } catch {
          sendResponse({ ok: false, error: "当前浏览器不支持直接打开下载目录，请按 Ctrl+J 查看下载记录" });
        }
      }
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_CLEAR_TASKS") {
    (async () => {
      standaloneTasks = standaloneTasks.filter((t) => t.status === "running");
      saveStandaloneTasks();
      const settings = await getSettings();
      const daemon = await probeLocalDaemon();
      if (daemon.online && !daemon.needsToken) {
        await fetch(`${settings.endpoint}/api/tasks/clear`, {
          method: "POST",
          headers: buildLocalHeaders(settings)
        }).catch(() => {});
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_CANCEL_TASK") {
    (async () => {
      const { id, source, downloadId } = msg;
      if (source === "standalone") {
        if (downloadId) chrome.downloads.cancel(downloadId).catch(() => {});
        updateStandaloneTask(id, { status: "canceled", message: "已取消" });
      } else {
        const settings = await getSettings();
        await fetch(`${settings.endpoint}/api/tasks/${encodeURIComponent(id)}/cancel`, {
          method: "POST",
          headers: buildLocalHeaders(settings)
        }).catch(() => {});
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_REVEAL_TASK") {
    (async () => {
      const { id, source, downloadId, filePath, category } = msg;
      if (source === "standalone") {
        if (downloadId) {
          try {
            const items = await chrome.downloads.search({ id: downloadId });
            if (items?.[0]?.exists) {
              chrome.downloads.show(downloadId);
              sendResponse({ ok: true });
              return;
            }
          } catch {
            // Fall through to default folder
          }
        }
        try {
          chrome.downloads.showDefaultFolder();
          sendResponse({
            ok: true,
            fallback: Boolean(downloadId),
            warning: downloadId ? "原文件可能已移动或清理，已打开默认下载目录" : ""
          });
        } catch {
          try {
            await chrome.tabs.create({ url: "chrome://downloads/" });
            sendResponse({ ok: true, fallback: true, warning: "已打开浏览器下载管理页" });
          } catch {
            sendResponse({ ok: false, error: "未能打开下载目录，请按 Ctrl+J 查看浏览器下载记录" });
          }
        }
        return;
      }

      const settings = await getSettings();
      const resp = await fetch(`${settings.endpoint}/api/reveal-file`, {
        method: "POST",
        headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
        body: JSON.stringify({ task_id: id || "", path: filePath || "" })
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 404 && /Unknown endpoint/i.test(data.error || "")) {
        // Graceful fallback for older local daemons (< v0.4.3) that haven't been restarted yet
        const r2 = await fetch(`${settings.endpoint}/api/open-dir`, {
          method: "POST",
          headers: buildLocalHeaders(settings, { "Content-Type": "application/json" }),
          body: JSON.stringify({ category: category || "" })
        });
        const d2 = await r2.json().catch(() => ({}));
        if (r2.ok && d2.ok !== false) {
          sendResponse({
            ok: true,
            fallback: true,
            path: d2.path || "",
            warning: "本机 udl 服务版本较旧，已打开下载目录（重启 udl 可高亮具体文件）"
          });
          return;
        }
      }
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `无法在文件管理器中打开 (HTTP ${resp.status})`);
      }
      sendResponse({ ok: true, path: data.path });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_OPEN_PANEL") {
    chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
