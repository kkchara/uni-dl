/* uni-dl v0.3.0 Dual-Mode Service Worker
 * - Standalone Mode: zero-setup in-browser media sniffing, social parsing, MP4->AAC audio extraction, HLS merge, & anti-hotlink downloads.
 * - Local Boost Mode: zero-friction auto-connect to local `udl serve` / `udl-daemon` (no manual Token copy-paste needed).
 */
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

const DEFAULT_SETTINGS = {
  endpoint: "http://127.0.0.1:17890",
  token: "",
  modePref: "auto", // auto (local boost if online, else standalone) | standalone | local
  sendCookies: true,
  theme: "auto",
  dockPinned: false
};

const MAX_SNIFFED_PER_TAB = 30;
const MAX_LOCAL_TASKS = 30;

// In-memory runtime caches (lightweight, bounded)
const tabStreams = new Map(); // tabId -> Array<StreamInfo>
const pendingReferers = new Map(); // requestId -> referer
const activeBlobUrls = new Map(); // downloadId -> blobUrl
const dnrCleanupByDownload = new Map(); // downloadId -> ruleId
let nextDnrRuleId = 3000;
let offscreenIdleTimer = null;
let daemonCache = { checkedAt: 0, online: false, autoAuth: false, version: "", needsToken: false, downloadDir: "" };
let standaloneTasks = [];

// Load persisted standalone history lazily on startup
chrome.storage.local.get({ standaloneTasks: [] }).then((d) => {
  if (Array.isArray(d.standaloneTasks)) standaloneTasks = d.standaloneTasks.slice(0, MAX_LOCAL_TASKS);
}).catch(() => {});

// Clear any stale popup cached from v0.2.1 and register action click listener FIRST
// so clicking the toolbar icon can never be blocked by optional API failures below.
function clearStalePopup() {
  try {
    chrome.action.setPopup({ popup: "" }).catch?.(() => {});
  } catch {
    // Ignore
  }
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

async function getSettings() {
  const s = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    endpoint: (s.endpoint || DEFAULT_SETTINGS.endpoint).replace(/\/+$/, ""),
    token: (s.token || "").trim(),
    modePref: ["auto", "standalone", "local"].includes(s.modePref) ? s.modePref : "auto",
    sendCookies: s.sendCookies !== false,
    theme: s.theme || "auto",
    dockPinned: Boolean(s.dockPinned)
  };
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

function flashBadge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
  setTimeout(() => {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
  }, 3200);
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

try {
  chrome.webRequest.onSendHeaders.addListener(
    (details) => {
      if (details.tabId < 0) return;
      const ref = details.requestHeaders?.find((h) => h.name.toLowerCase() === "referer")?.value;
      if (ref) {
        pendingReferers.set(details.requestId, ref);
        if (pendingReferers.size > 400) {
          const firstKey = pendingReferers.keys().next().value;
          pendingReferers.delete(firstKey);
        }
      }
    },
    { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
    ["requestHeaders", "extraHeaders"]
  );
} catch (err) {
  console.warn("[uni-dl] webRequest.onSendHeaders unavailable:", err);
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
    },
    { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
    ["responseHeaders"]
  );
} catch (err) {
  console.warn("[uni-dl] webRequest.onHeadersReceived unavailable:", err);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    // Clear stale streams when top-level page navigates to a different path
    tabStreams.delete(tabId);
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
  if (!force && now - daemonCache.checkedAt < 10000) {
    return daemonCache;
  }
  const settings = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 450);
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

async function canUseLocalBoost(settings) {
  if (settings.modePref === "standalone") return false;
  const health = await probeLocalDaemon();
  return health.online && !health.needsToken;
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
    throw new Error(data.error || `本机服务返回 HTTP ${resp.status}`);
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
// On-Demand Offscreen Document (0 MB idle RAM)
// ---------------------------------------------------------------------------

async function ensureOffscreen() {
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

async function callOffscreen(payload) {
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
    if (task) updateStandaloneTask(task.id, { status: "done", progress: 100, message: "浏览器下载完成" });
    const blobUrl = activeBlobUrls.get(id);
    if (blobUrl) {
      activeBlobUrls.delete(id);
      chrome.runtime.sendMessage({ target: "unidl-offscreen", action: "revoke", blobUrl }).catch(() => {});
      scheduleOffscreenClose();
    }
    const ruleId = dnrCleanupByDownload.get(id);
    if (ruleId) {
      dnrCleanupByDownload.delete(id);
      removeHeaderRule(ruleId);
    }
  } else if (delta.state?.current === "interrupted") {
    if (task) {
      updateStandaloneTask(task.id, {
        status: delta.error?.current === "USER_CANCELED" ? "canceled" : "failed",
        error: delta.error?.current || "下载中断"
      });
    }
    const blobUrl = activeBlobUrls.get(id);
    if (blobUrl) {
      activeBlobUrls.delete(id);
      chrome.runtime.sendMessage({ target: "unidl-offscreen", action: "revoke", blobUrl }).catch(() => {});
    }
    const ruleId = dnrCleanupByDownload.get(id);
    if (ruleId) {
      dnrCleanupByDownload.delete(id);
      removeHeaderRule(ruleId);
    }
  }
});

async function triggerBrowserDownload({ url, filename, referer, userAgent, blobUrl, taskId }) {
  const safePath = `uni-dl/${filename}`;
  let ruleId = null;
  if (!blobUrl && isHttpUrl(url)) {
    const hdrs = {};
    if (referer && isHttpUrl(referer)) hdrs.referer = referer;
    if (userAgent) hdrs["user-agent"] = userAgent;
    if (Object.keys(hdrs).length) {
      ruleId = await addTempHeaderRule(url, hdrs);
    }
  }

  try {
    const downloadId = await chrome.downloads.download({
      url: blobUrl || url,
      filename: safePath,
      conflictAction: "uniquify",
      saveAs: false
    });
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
      updateStandaloneTask(taskId, { downloadId, status: "running", message: `已交给浏览器下载 · ${filename}` });
    }
    return downloadId;
  } catch (err) {
    if (ruleId) await removeHeaderRule(ruleId);
    if (blobUrl) {
      chrome.runtime.sendMessage({ target: "unidl-offscreen", action: "revoke", blobUrl }).catch(() => {});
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

async function executeStandaloneItem(item, titleBase, idx, total, mode, pageUrl) {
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
      await triggerBrowserDownload({ blobUrl: merged.blobUrl, filename, taskId: task.id });
      return { ok: true, count: 1, engine: "standalone-hls", detail: `${merged.segmentCount} 分片合并完成` };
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
      await triggerBrowserDownload({ blobUrl: extracted.blobUrl, filename, taskId: task.id });
      return { ok: true, count: 1, engine: "standalone-aac", detail: `已无损提取 .${extracted.ext} 音轨` };
    } catch (err) {
      if (item.fallbackAudioUrl && isHttpUrl(item.fallbackAudioUrl)) {
        const ext = guessExtFromUrl(item.fallbackAudioUrl, "mp3");
        const filename = `${titleBase}${numSuffix}.${ext}`;
        await triggerBrowserDownload({ url: item.fallbackAudioUrl, filename, referer, taskId: task.id });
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
      taskId: task.id
    });
    return { ok: true, count: 1, engine: "standalone", detail: filename };
  } catch (err) {
    updateStandaloneTask(task.id, { status: "failed", error: err.message });
    throw err;
  }
}

async function runStandaloneDownload(payload, tabId) {
  const mode = payload.mode || "video"; // video | audio | image
  const pageUrl = payload.pageUrl || "";
  const titleBase = sanitizeFilename(payload.filenameHint || payload.title || "media", 56, "media");

  // 1. Browser-only DOM captures (Canvas PNG / inline SVG / data: URL)
  if (payload.targetKind === "svg" && payload.svgText) {
    const task = recordStandaloneTask({ title: `${titleBase}.svg`, url: pageUrl, engine: "standalone-svg", mode: "image" });
    const blobRes = await callOffscreen({ action: "createBlob", text: payload.svgText, mime: "image/svg+xml;charset=utf-8" });
    await triggerBrowserDownload({ blobUrl: blobRes.blobUrl, filename: `${titleBase}.svg`, taskId: task.id });
    return { ok: true, modeUsed: "standalone", count: 1, label: "SVG 矢量图", detail: `${titleBase}.svg` };
  }

  if ((payload.targetKind === "canvas" || payload.targetKind === "data-url") && payload.dataUrl) {
    const extMatch = payload.dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml|avif)/i);
    const ext = extMatch ? extMatch[1].toLowerCase().replace("jpeg", "jpg").replace("svg+xml", "svg") : "png";
    const task = recordStandaloneTask({ title: `${titleBase}.${ext}`, url: pageUrl, engine: "standalone-dom", mode: "image" });
    const blobRes = await callOffscreen({ action: "createBlob", dataUrl: payload.dataUrl });
    await triggerBrowserDownload({ blobUrl: blobRes.blobUrl, filename: `${titleBase}.${ext}`, taskId: task.id });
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
      pageUrl
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: "原图 / 动图", detail: res.detail };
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
        pageUrl
      );
    }
    return { ok: true, modeUsed: "standalone", count: cleanUrls.length, label: `图集 ${cleanUrls.length} 张`, detail: "已通过浏览器独立下载" };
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
        referer: pageUrl
      },
      titleBase,
      0,
      1,
      mode,
      pageUrl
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
      pageUrl || targetUrl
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

async function handleDropAction(payload, tabId) {
  const settings = await getSettings();
  const mode = payload.mode || "video"; // video | audio | image

  // Pure DOM captures (canvas / inline svg / data: image) always execute instantly in browser
  if (["canvas", "svg", "data-url"].includes(payload.targetKind)) {
    return runStandaloneDownload(payload, tabId);
  }

  const localReady = await canUseLocalBoost(settings);

  // Direct single image or multi-image DOM capture: instant in standalone unless user forced local-only
  if (
    (payload.targetKind === "direct-image" || payload.targetKind === "gallery-urls") &&
    settings.modePref !== "local"
  ) {
    // Unless user wants local daemon to unify storage dir? Even better: direct images go straight to Downloads/uni-dl/ with zero delay!
    return runStandaloneDownload(payload, tabId);
  }

  // Decide whether to route to Local Boost (`udl-daemon`)
  if (localReady) {
    const targetUrl = isHttpUrl(payload.url) ? payload.url : payload.pageUrl;
    if (isHttpUrl(targetUrl)) {
      const asGif = mode === "image" && Boolean(payload.isGifHint || payload.targetKind === "gif-video");
      const mediaHint =
        payload.targetKind === "direct-image"
          ? "image"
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
          quality: payload.quality || "best",
          audio_only: mode === "audio",
          as_gif: asGif
        });
        const plan = res.tasks?.[0]?.engine_plan?.join(" → ") || "auto";
        return {
          ok: true,
          modeUsed: "boost",
          count: res.count || 1,
          label: `本地加速 · ${mode === "audio" ? "MP3 音频" : asGif ? "转 GIF" : mode === "image" ? "泛图片" : "视频"}`,
          detail: `路由 ${plan}`
        };
      } catch (localErr) {
        if (settings.modePref === "local") throw localErr;
        // Seamless fallback to Standalone if local daemon failed mid-flight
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
  const localReady = await canUseLocalBoost(settings);
  const text = (payload.text || "").trim();
  if (!text) throw new Error("请先粘贴至少一条链接或分享文案");

  if (localReady) {
    const res = await sendToLocalDaemon({
      text,
      quality: payload.quality || "best",
      audio_only: payload.mode === "audio",
      as_gif: payload.mode === "gif",
      skipCookies: true
    });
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

      if (localReady) {
        try {
          const r = await fetch(`${settings.endpoint}/api/tasks`, { headers: buildLocalHeaders(settings) });
          if (r.ok) {
            const td = await r.json();
            localTasks = (td.tasks || []).map((t) => ({ ...t, source: "boost" }));
            activeCount = td.active_count || 0;
            daemon.downloadDir = td.download_dir || "";
          }
        } catch {
          // Ignore transient poll failure
        }
      }

      const extActive = standaloneTasks.filter((t) => t.status === "running").length;
      const mergedTasks = [...standaloneTasks, ...localTasks]
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
        .slice(0, 25);

      sendResponse({
        ok: true,
        engineMode: localReady ? "boost" : "standalone",
        daemon,
        settings,
        sniffedCount: tabId ? (tabStreams.get(tabId) || []).length : 0,
        activeCount: activeCount + extActive,
        tasks: mergedTasks
      });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_DROP_DOWNLOAD") {
    handleDropAction(msg.payload || {}, tabId)
      .then((res) => {
        flashBadge(`+${res.count || 1}`, res.modeUsed === "boost" ? "#10b981" : "#2563eb");
        sendResponse(res);
      })
      .catch((err) => {
        flashBadge("!", "#ef4444");
        sendResponse({ ok: false, error: err?.message || "下载失败" });
      });
    return true;
  }

  if (msg.type === "UNIDL_BATCH") {
    handleBatchAction(msg.payload || {}, tabId)
      .then((res) => {
        flashBadge(`+${res.count || 1}`, res.modeUsed === "boost" ? "#10b981" : "#2563eb");
        sendResponse(res);
      })
      .catch((err) => {
        flashBadge("!", "#ef4444");
        sendResponse({ ok: false, error: err?.message || "批量下载失败" });
      });
    return true;
  }

  if (msg.type === "UNIDL_SAVE_SETTINGS") {
    (async () => {
      await chrome.storage.local.set(msg.settings || {});
      const daemon = await probeLocalDaemon(true);
      const settings = await getSettings();
      sendResponse({ ok: true, daemon, settings });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_OPEN_DIR") {
    (async () => {
      const settings = await getSettings();
      const daemon = await probeLocalDaemon();
      if (daemon.online && !daemon.needsToken) {
        const r = await fetch(`${settings.endpoint}/api/open-dir`, {
          method: "POST",
          headers: buildLocalHeaders(settings)
        });
        if (r.ok) {
          sendResponse({ ok: true });
          return;
        }
      }
      chrome.downloads.showDefaultFolder();
      sendResponse({ ok: true });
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

  if (msg.type === "UNIDL_OPEN_PANEL") {
    chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
