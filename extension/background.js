/* uni-dl Dual-Mode Service Worker
 * - Standalone Mode: zero-setup in-browser media sniffing, social parsing, MP4->AAC audio extraction, HLS merge, & anti-hotlink downloads.
 * - Local Boost Mode: zero-friction auto-connect to local `udl serve` / `udl-daemon` (no manual Token copy-paste needed).
 */
import "./filename.js";
import { hostOf, publicPage, mediaKey, siteSettings, validateRule, sharedRead, describeMedia } from "./preferences.js";
import { libraryQuery, duplicate } from "./download_library.js";
import { createHeaderRules } from "./header_rules.js";
import { createToolbar, STATIC_ICONS } from "./toolbar.js";
import { GalleryQueue } from "./gallery.js";
import { revokeBlobUrl, runMediaAction } from "./media_worker.js";
import {
  detectPlatform,
  extractPixivUgoira,
  extractStandalone,
  pageStateReader,
  guessExtFromUrl,
  isHttpUrl,
  pickSniffedStream,
  streamSelectionError,
  resolvePixivImage,
  resolveTweetVideo,
  upgradeImageUrl
} from "./standalone.js";

const EXT_VERSION = chrome.runtime.getManifest?.().version || "";
const REMOTE_RELEASE_API = "https://api.github.com/repos/kkchara/uni-dl/releases/latest";
const RELEASE_PAGE = "https://github.com/kkchara/uni-dl/releases/latest";
const UPDATE_ALARM = "unidl-check-updates";
const UPDATE_MINUTES = 30;
const REMOTE_CHECK_INTERVAL_MS = UPDATE_MINUTES * 60 * 1000;
const FIREFOX = Boolean(chrome.runtime.getManifest?.().browser_specific_settings?.gecko ||
  chrome.runtime.getURL?.("/")?.startsWith("moz-extension://"));
const EXTENSIONS_PAGE = FIREFOX ? "about:debugging#/runtime/this-firefox"
  : /Edg\//.test(globalThis.navigator?.userAgent || "") ? "edge://extensions/" : "chrome://extensions/";
const HAS_OFFSCREEN_API = typeof chrome.offscreen !== "undefined" && typeof chrome.offscreen.createDocument === "function";

const filenames = globalThis.UniDLFilename;
const DEFAULT_SETTINGS = {
  endpoint: "http://127.0.0.1:17890",
  token: "",
  modePref: "auto", // auto (local boost if online, else standalone) | standalone | local
  sendCookies: true,
  captureFiles: false,
  siteRules: {}, historyLimit: 200,
  filenameTemplate: filenames.DEFAULT_TEMPLATE,
  silentBrowserDownload: true,
  theme: "auto",
  dockPinned: false,
  dockPos: { right: 20, top: 16 },
  standaloneVideoDir: "uni-dl/video",
  standaloneAudioDir: "uni-dl/audio",
  standaloneImageDir: "uni-dl/image"
};

const MAX_SNIFFED_PER_TAB = 30;
let historyLimit = 200;
let siteRules = {};
let stateRevision = 0;
const submitting = new Map();
function applyRules(rules) {
  siteRules = rules || {};
  for (const [id, meta] of tabMeta) {
    if (siteRules[hostOf(meta.url)]?.sniff === false) clearTabStreams(id);
  }
}
function sniffAllowed(details) {
  const page = tabMeta.get(details.tabId)?.url || details.documentUrl || details.initiator;
  return siteRules[hostOf(page)]?.sniff !== false;
}

// In-memory runtime caches (lightweight, bounded)
const tabStreams = new Map(); // tabId -> Array<StreamInfo>
const tabMeta = new Map(); // tabId -> { title, url }
let lastActiveWebTabId = 0;
const pendingRequests = new Map(); // Short-lived context, captured before SPA navigation.
const activeBlobUrls = new Map(); // downloadId -> blobUrl
const activeDownloadIds = new Set(); // active chrome.downloads IDs
const cancelingDownloadIds = new Set();
const dnrCleanupByDownload = new Map(); // downloadId -> ruleId
const taskOriginTabs = new Map(); // bounded, memory-only source information
const browserSamples = new WeakMap();
const browserRetries = new WeakMap(); // closures only, never persist credentials or frame lists
let refreshTarget = null; // one explicit, time-limited rebind at a time
const watchedLocalTaskIds = new Set(); // boost taskIds we want completion toasts for
const notifiedTaskIds = new Set(); // dedupe completion toasts
const { clearStaleHeaderRules, addTempHeaderRule, removeHeaderRule, fetchTextWithHeaders } = createHeaderRules();
let offscreenIdleTimer = null;
let offscreenOpening = null;
let offscreenClosing = null;
let remoteReleaseCache = { checkedAt: 0, latest: "" };
let remoteCheckInFlight = null;
let manifestCheckInFlight = null;
let fileVersion = "";
let fileCheckedAt = 0;
let updateNoticeKey = "";
let announcedUpdate = "";
let dismissedUpdate = "";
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
const { renderUpdateBadge, restoreStaticIcon, flashToolbarOutcome, syncToolbarAnimation } =
  createToolbar(getTotalActiveDownloads, () => updateNoticeKey && updateNoticeKey !== dismissedUpdate);
let localWatchTimer = null;
const galleries = new GalleryQueue(startGalleryMember, (row, tabId) => {
  notifiedTaskIds.delete(row.id);
  rememberTaskOrigin(row.id, tabId);
  notifyTaskOutcome(row);
});

// Register event listeners synchronously, then serialize task events behind hydration.
const runtimeReady = restoreRuntime().catch((err) => console.warn("[uni-dl] 恢复任务失败", err));
runtimeReady.then(() => {
  for (const group of galleries.groups.values()) galleries.pump(group);
  if ([...galleries.members.values()].some(({ slot }) => slot.source === "boost")) startLocalTaskWatcher();
});

async function restoreRuntime() {
  const d = await chrome.storage.local.get({
    siteRules: {}, historyLimit: 200, standaloneTasks: [], remoteReleaseCache: null, silentBrowserDownload: true,
    announcedUpdate: "", dismissedUpdate: "", updateNoticeKey: ""
  });
  applyRules(d.siteRules);
  historyLimit = d.historyLimit;
  announcedUpdate = d.announcedUpdate;
  dismissedUpdate = d.dismissedUpdate;
  if (typeof d.updateNoticeKey === "string" && d.updateNoticeKey.startsWith(EXT_VERSION + ":")) {
    updateNoticeKey = d.updateNoticeKey;
  }
  if (Array.isArray(d.standaloneTasks)) standaloneTasks = d.standaloneTasks;
  if (d.remoteReleaseCache && typeof d.remoteReleaseCache === "object") {
    remoteReleaseCache = {
      checkedAt: Number(d.remoteReleaseCache.checkedAt) || 0,
      latest: releaseVersion(d.remoteReleaseCache.latest)
    };
  }
  // Session rules may outlive the worker that created their cleanup timers.
  await clearStaleHeaderRules();
  let interrupted = false;
  for (const task of standaloneTasks) {
    if (!liveBrowserTask(task)) continue;
    if (task.downloadId == null) {
      Object.assign(task, { status: "failed", error: "扩展重启，媒体处理已中断，请重试" });
      interrupted = true;
      continue;
    }
    activeDownloadIds.add(task.downloadId);
    if (task.blobUrl) activeBlobUrls.set(task.downloadId, task.blobUrl);
  }
  if (interrupted) saveStandaloneTasks();
  await galleries.restore(standaloneTasks);
  if (activeDownloadIds.size) {
    await reconcileActiveBrowserDownloads();
    if (runningBrowserCount() && d.silentBrowserDownload) suppressBrowserDownloadUi();
    syncToolbarAnimation();
  }
  if (interrupted) scheduleOffscreenClose();
  if (updateNoticeKey) renderUpdateBadge();
}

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

function releaseVersion(raw) {
  const text = String(raw || "").trim().replace(/^[vV]/, "");
  return /^\d+(?:\.\d+){1,3}$/.test(text) ? text : "";
}

// Only the manifest served from this extension's own directory proves that
// reloading will pick up new files. The daemon may manage another installation.
async function checkManifest(force) {
  if (!chrome.runtime.getURL || (!force && Date.now() - fileCheckedAt < 15000)) return;
  if (!manifestCheckInFlight) {
    manifestCheckInFlight = (async () => {
      try {
        const r = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
        fileVersion = r.ok ? releaseVersion((await r.json()).version) : "";
      } catch {
        fileVersion = "";
      } finally {
        fileCheckedAt = Date.now();
      }
    })().finally(() => { manifestCheckInFlight = null; });
  }
  return manifestCheckInFlight;
}

function buildVersionMismatch(daemon) {
  if (!EXT_VERSION) return null;
  const service = daemon?.online ? releaseVersion(daemon.version) : "";
  const latest = remoteReleaseCache.latest;
  const notice = (kind, version, message, action = "") => ({
    key: [EXT_VERSION, kind, version].join(":"), kind, latest: version, extVersion: EXT_VERSION,
    daemonVersion: service, message, action,
    label: action === "release" ? "下载新版" : action === "manage" ? "管理扩展" : ""
  });
  const refresh = FIREFOX ? "在「此 Firefox」中重新载入 uni-dl" : "在扩展管理页点击 uni-dl 的「重新加载」";
  if (compareVersions(fileVersion, EXT_VERSION) > 0) {
    return notice("reload", fileVersion,
      "插件文件 v" + fileVersion + " 已就绪。请" + refresh + "，然后刷新网页。", "manage");
  }
  if (compareVersions(latest, EXT_VERSION) > 0) {
    const install = FIREFOX ? "下载 Firefox 版，解压至原目录" : "将新版解压到原插件目录";
    return notice("available", latest, "插件 v" + latest + " 可用。请" + install + "，再" + refresh + "。", "release");
  }
  if (service && compareVersions(service, EXT_VERSION) > 0) {
    return notice("ext_outdated", service, "服务 v" + service + "，插件 v" + EXT_VERSION +
      "。请确认加载了新版插件目录，再" + refresh + "。", "manage");
  }
  if (service && compareVersions(service, EXT_VERSION) < 0 && !daemon.updateStatus?.restart_pending) {
    return notice("daemon_outdated", service, "插件 v" + EXT_VERSION + "，本机服务 v" + service +
      "。请重启服务或运行 udl update。");
  }
  return null;
}

function publishUpdateNotice(daemon) {
  const notice = buildVersionMismatch(daemon);
  // Keep a passive indicator between worker lifetimes. Never interrupt
  // downloads or replace their progress and completion badges.
  const key = notice?.key || "";
  if (key !== updateNoticeKey) {
    updateNoticeKey = key;
    chrome.storage.local.set({ updateNoticeKey }).catch(() => {});
    renderUpdateBadge();
  }
  return notice;
}

async function fetchLatestRelease() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(REMOTE_RELEASE_API, {
      signal: controller.signal, credentials: "omit", cache: "no-cache",
      headers: { Accept: "application/vnd.github+json" }
    });
    if (!response.ok) return;
    const data = await response.json();
    const version = releaseVersion(data.tag_name);
    if (version && !data.draft && !data.prerelease) remoteReleaseCache.latest = version;
  } catch {
    // Keep the last known release offline. Retry at the next regular check.
  } finally {
    clearTimeout(timer);
    remoteReleaseCache.checkedAt = Date.now();
    await chrome.storage.local.set({ remoteReleaseCache }).catch(() => {});
    publishUpdateNotice(daemonCache);
  }
}

function checkRelease(daemon, scheduled = false) {
  const now = Date.now();
  const status = daemon?.updateStatus;
  const checkedAt = Number(status?.checked_at) * 1000;
  const latest = releaseVersion(status?.latest_version);
  // Reuse a recent GitHub check from the local daemon. The browser still
  // checks independently if the service is absent, older, or not polling.
  if (latest && checkedAt <= now && now - checkedAt < REMOTE_CHECK_INTERVAL_MS) {
    if (checkedAt > remoteReleaseCache.checkedAt || !remoteReleaseCache.latest) {
      remoteReleaseCache = { checkedAt, latest };
      chrome.storage.local.set({ remoteReleaseCache }).catch(() => {});
    }
    return;
  }
  const age = now - remoteReleaseCache.checkedAt;
  // The previous check may have taken a few seconds after the alarm fired.
  if (age >= 0 && age < REMOTE_CHECK_INTERVAL_MS - (scheduled ? 30000 : 0)) return;
  if (!remoteCheckInFlight) {
    remoteCheckInFlight = fetchLatestRelease().finally(() => { remoteCheckInFlight = null; });
  }
  return remoteCheckInFlight;
}

async function runUpdateCheck(scheduled = false) {
  const settings = await getSettings();
  const useLocal = settings.modePref !== "standalone" && endpointPolicy(settings.endpoint, settings.token).loopback;
  const daemon = useLocal ? await probeLocalDaemon(true, settings) : null;
  await Promise.all([checkManifest(true), checkRelease(daemon, scheduled)]);
  publishUpdateNotice(daemon);
}

async function ensureUpdateAlarm() {
  if (!chrome.alarms?.create) return;
  const alarm = await chrome.alarms.get(UPDATE_ALARM);
  if (alarm?.periodInMinutes !== UPDATE_MINUTES) {
    await chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: UPDATE_MINUTES, periodInMinutes: UPDATE_MINUTES });
  }
}

// Recreate a missing alarm after a browser restart, without postponing it
// each time Chromium starts a new MV3 worker.
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === UPDATE_ALARM) return runUpdateCheck(true).catch(() => {});
});
ensureUpdateAlarm().catch(() => {});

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
  } catch {
    // Ignore when unsupported or controlled by another extension
  }
}

function restoreBrowserDownloadUi() {
  if (typeof chrome.downloads?.setUiOptions !== "function") return;
  if (runningBrowserCount() > 0) return;
  try {
    chrome.downloads.setUiOptions({ enabled: true })?.catch?.(() => {});
  } catch {
    // Unsupported or controlled by another extension.
  }
}

function rememberTaskOrigin(taskId, tabId, origin = {}) {
  if (!taskId || !tabId) return;
  taskOriginTabs.set(taskId, { tabId, ...origin });
  if (taskOriginTabs.size > 120) {
    const firstKey = taskOriginTabs.keys().next().value;
    taskOriginTabs.delete(firstKey);
  }
}

function notifyTaskOutcome(task) {
  if (!task?.id || notifiedTaskIds.has(task.id) || galleries.members.has(task.id)) return;
  notifiedTaskIds.add(task.id);
  if (notifiedTaskIds.size > 200) {
    const firstKey = notifiedTaskIds.keys().next().value;
    notifiedTaskIds.delete(firstKey);
  }
  const originTabId = taskOriginTabs.get(task.id)?.tabId || lastActiveWebTabId;
  if (task.status !== "failed") taskOriginTabs.delete(task.id);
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
      mode: task.mode || (task.media_hint === "file" ? "file" : task.audio_only ? "audio" : task.as_gif ? "image" : "video")
    }
  };
  chrome.tabs.sendMessage(originTabId, payload).catch?.(() => {});
}
clearStalePopup();
function onBrowserStart() {
  clearStalePopup();
  return runUpdateCheck().then(renderUpdateBadge).catch(() => {});
}
// Loading an unpacked extension does not inject content scripts into existing
// tabs. Also check the guide that was open before installation in this profile.
chrome.runtime.onInstalled.addListener(() => {
  chrome.tabs.query({ url: ["http://127.0.0.1/setup/*", "http://localhost/setup/*"] })
    .then(tabs => Promise.all(tabs.map(reportSetup))).catch(() => {});
});
async function reportSetup(tab) {
  if (!tab?.id || !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/setup\/?$/.test(tab.url)) return;
  const settings = await getSettings();
  let status = "endpoint";
  const target = new URL(tab.url);
  if (settings.modePref === "standalone") status = "standalone";
  else if (endpointPolicy(settings.endpoint, settings.token).loopback &&
           new URL(settings.endpoint).port === target.port) {
    try {
      const response = await fetchDaemon(settings, "/api/setup-check", {
        method: "POST", signal: AbortSignal.timeout(3000)
      });
      const data = await response.json();
      status = response.ok && data.ok && data.app === "uni-dl" ? "connected" : "auth";
    } catch { status = "offline"; }
  }
  await chrome.scripting.executeScript({
    target: { tabId: tab.id }, args: [tab.url, status, EXT_VERSION],
    func: (expected, state, version) => {
      if (location.href !== expected || !document.querySelector("#unidl-setup")) return;
      document.documentElement.dataset.extension = version;
      document.documentElement.dataset.connection = state;
    }
  });
}
chrome.runtime.onInstalled.addListener(onBrowserStart);
chrome.runtime.onStartup.addListener(onBrowserStart);
chrome.action.onClicked.addListener((tab) => {
  toggleDockOnTab(tab).catch((err) => {
    console.error("[uni-dl] toggleDockOnTab failed:", err);
    openPanel().catch(() => {});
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
  await runtimeReady;
  const s = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    endpoint: (s.endpoint || DEFAULT_SETTINGS.endpoint).trim().replace(/\/+$/, ""),
    token: (s.token || "").trim(),
    modePref: ["auto", "standalone", "local"].includes(s.modePref) ? s.modePref : "auto",
    sendCookies: s.sendCookies !== false,
    captureFiles: s.captureFiles === true,
    siteRules: s.siteRules || {}, historyLimit: s.historyLimit,
    filenameTemplate: filenames.validate(s.filenameTemplate) ? filenames.DEFAULT_TEMPLATE : s.filenameTemplate.trim(),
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
  // Cap completed history without losing live tasks (and their cancel handles).
  let finished = 0;
  standaloneTasks = standaloneTasks.filter((t) => liveBrowserTask(t) || ++finished <= historyLimit);
  // Retrying uses the in-memory job. Do not keep signed query strings in history.
  const history = standaloneTasks.map(task => ({
    ...task,
    url: task.url?.split(/[?#]/, 1)[0] || "",
    title: isHttpUrl(task.title) ? task.title.split(/[?#]/, 1)[0] : task.title,
    error: task.error?.replace(/https?:\/\/\S+/gi, "[链接]") || ""
  }));
  chrome.storage.local.set({ standaloneTasks: history }).catch(() => {});
}

function recordStandaloneTask(task) {
  const id = `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const entry = {
    id,
    source: "standalone",
    media_key: task.prefs?.mediaKey || "", source_page: task.prefs?.sourcePage || "",
    status: task.status || "running",
    title: task.title || task.url || "媒体文件",
    url: task.member ? "" : task.url || "",
    engine_used: task.engine || "standalone",
    mode: task.mode || "video",
    message: task.message || "",
    error: task.error || "",
    progress: task.progress ?? null,
    downloadId: task.downloadId ?? null,
    created_at: Date.now()
  };
  standaloneTasks.unshift(entry);
  if (task.member) galleries.bind(task.member, entry, "standalone");
  saveStandaloneTasks();
  return entry;
}

function updateStandaloneTask(id, patch) {
  const item = standaloneTasks.find((t) => t.id === id);
  if (!item || !liveBrowserTask(item)) return;
  Object.assign(item, patch);
  if (item.error && galleries.members.has(id)) item.error = item.error.replace(/https?:\/\/\S+/gi, "[链接]");
  if (patch.status) galleries.observe(item);
  if (!liveBrowserTask(item)) {
    delete item.blobUrl;
    browserSamples.delete(item);
    if (item.status !== "failed") browserRetries.delete(item);
  }
  saveStandaloneTasks();
}

function assertTaskRunning(id) {
  if (!standaloneTasks.some((t) => t.id === id && t.status === "running")) {
    throw new DOMException("任务已取消", "AbortError");
  }
}

function getTotalActiveDownloads() {
  return inFlightStandaloneJobs + runningBrowserCount() + localDaemonActiveCount;
}

function liveBrowserTask(task) {
  return task?.status === "running" || task?.status === "paused";
}

function runningBrowserCount() {
  return standaloneTasks.filter(t => t.status === "running" && activeDownloadIds.has(t.downloadId)).length;
}

function browserTaskView(t) {
  const native = t.downloadId != null && !t.blobUrl;
  return {
    ...t,
    can_pause: native && t.status === "running" && !!chrome.downloads.pause,
    can_resume: native && t.status === "paused" && !!chrome.downloads.resume,
    can_retry: t.status === "failed" && browserRetries.has(t)
  };
}

function setBrowserPaused(task, paused) {
  if (!liveBrowserTask(task) || paused === (task.status === "paused")) return;
  browserSamples.delete(task);
  updateStandaloneTask(task.id, { status: paused ? "paused" : "running", message: paused ? "已暂停" : "正在下载…" });
  syncToolbarAnimation("standalone");
  if (paused) restoreBrowserDownloadUi();
  else getSettings().then(s => { if (s.silentBrowserDownload && runningBrowserCount()) suppressBrowserDownloadUi(); });
}

function recordBrowserProgress(item) {
  const task = standaloneTasks.find(t => t.downloadId === item.id && liveBrowserTask(t));
  if (!task) return;
  if (typeof item.paused === "boolean") setBrowserPaused(task, item.paused);
  if (task.status !== "running" || !(item.bytesReceived >= 0)) return;
  const now = Date.now(), bytes = item.bytesReceived, total = item.totalBytes;
  const last = browserSamples.get(task);
  if (last && now - last.at < 500) return;
  browserSamples.set(task, { at: now, bytes });
  const speed = last ? (bytes - last.bytes) * 1000 / (now - last.at) : 0;
  const size = n => n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
  task.progress = total > 0 ? Math.min(99.9, bytes * 100 / total) : null;
  // Samples are for the visible queue only. No per-tick writes to extension storage.
  task.message = size(bytes) + (total > 0 ? " / " + size(total) : "") +
    (speed > 0 ? " · " + size(speed) + "/s" : "") +
    (speed > 0 && total > bytes ? " · 剩 " + Math.ceil((total - bytes) / speed) + " 秒" : "");
}

// For native transfers the browser writes directly to disk. Validate the
// metadata it exposes, without re-requesting a potentially single-use URL.
function browserMediaError(item) {
  if (item?.state !== "complete") return "";
  const mime = (item.mime || "").split(";")[0].trim().toLowerCase();
  if (/^(?:text\/(?:html|json)|application\/(?:xhtml\+xml|(?:[\w.-]+\+)?json))$/.test(mime)) {
    return "服务器返回了网页或接口错误，请检查登录状态或更新链接";
  }
  if (item.fileSize === 0 && !(item.bytesReceived > 0)) return "下载结果是空文件，请重试";
  return "";
}

async function checkBrowserDownload(id, removedIsFinal, completed = false) {
  try {
    const [item] = await chrome.downloads.search({ id });
    const invalid = browserMediaError(item);
    if (invalid) return finishBrowserDownload(id, "interrupted", invalid);
    if (completed) return finishBrowserDownload(id, "complete");
    if (!item && !removedIsFinal) return;
    if (item?.state === "in_progress") recordBrowserProgress(item);
    else finishBrowserDownload(id, item?.state || "interrupted", item?.error || (!item ? "未找到浏览器下载记录" : ""));
  } catch {
    // The completion event remains authoritative when history is unavailable.
    if (completed) finishBrowserDownload(id, "complete");
  }
}

async function reconcileActiveBrowserDownloads() {
  if (!activeDownloadIds.size) return;
  const tracked = [...activeDownloadIds];
  try {
    const inProgress = await chrome.downloads.search({ state: "in_progress" });
    const liveIds = new Set();
    for (const item of inProgress) {
      if (!activeDownloadIds.has(item.id)) continue;
      liveIds.add(item.id);
      recordBrowserProgress(item);
    }
    await Promise.all(tracked.filter((id) => !liveIds.has(id)).map((id) => checkBrowserDownload(id, true)));
  } catch {
    // Retry when the downloads API is available again.
  }
}

const readTasks = sharedRead(readLocalTasks);
const reconcileOnce = sharedRead(reconcileActiveBrowserDownloads);
const readHealth = sharedRead(readDaemonHealth, 0);
function fetchLocalTasks(settings, passive = false) {
  const key = JSON.stringify([settings.endpoint, settings.token, stateRevision, galleries.watch(settings.endpoint)]);
  return readTasks(key, passive, settings);
}

async function readLocalTasks(settings) {
  const watch = galleries.watch(settings.endpoint);
  const response = await fetchDaemon(settings, "/api/tasks", watch.length
    ? { method: "POST", body: JSON.stringify({ watch }) } : {});
  if (!response.ok) return { response };
  const data = await response.json();
  if (watch.length && !Array.isArray(data.missing)) {
    // 0.5.10 returns active tasks and recent history only. Look up just the
    // older results in small waves while its automatic update is pending.
    const visible = new Set(data.tasks.map(t => t.id));
    const pending = watch.filter(id => !visible.has(id));
    data.missing = [];
    for (let i = 0; i < pending.length; i += 4) {
      await Promise.all(pending.slice(i, i + 4).map(async id => {
        const r = await fetchDaemon(settings, "/api/tasks/" + encodeURIComponent(id));
        if (r.status === 404) data.missing.push(id);
        else if (r.ok) {
          const { task } = await r.json();
          if (task?.id === id) data.tasks.push(task);
        }
      }));
    }
  }
  return { response, data };
}

function observeLocalTasks({ tasks = [], missing = [] }, settings) {
  for (const task of tasks) {
    // A failed signed URL is provisional until the watcher finishes its one
    // automatic renewal attempt. The UI also polls during that request.
    if (task.can_refresh && watchedLocalTaskIds.has(task.id)) continue;
    const member = galleries.members.get(task.id);
    if (member?.slot.job?.endpoint === settings.endpoint) galleries.observe(task);
  }
  // Do not infer success or offer to download a second copy after the user
  // clears a result that was still being watched by another browser/profile.
  for (const id of missing) {
    const member = galleries.members.get(id);
    if (member?.slot.job?.endpoint !== settings.endpoint || member.slot.source !== "boost") continue;
    galleries.observe({ id, status: "failed", error: "记录已清理，请在下载目录核对文件" });
    delete member.slot.job;
  }
}

function startLocalTaskWatcher() {
  if (localWatchTimer) return;
  let polling = false;
  localWatchTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const settings = await getSettings();
      if (settings.modePref === "standalone") {
        clearInterval(localWatchTimer);
        localWatchTimer = null;
        localDaemonActiveCount = 0;
        syncToolbarAnimation();
        return;
      }
      const { response: r, data: td } = await fetchLocalTasks(settings, true);
      if (!r.ok) throw new Error("poll failed");
      const tasks = Array.isArray(td.tasks) ? td.tasks : [];
      observeLocalTasks(td, settings);
      for (const t of tasks) {
        if (!watchedLocalTaskIds.has(t.id)) continue;
        if (t.can_refresh && await renewExpiredLink(settings, t)) {
          td.active_count = (td.active_count || 0) + 1;
          continue;
        }
        if (t.status === "done" || t.status === "failed") {
          watchedLocalTaskIds.delete(t.id);
          if (t.can_refresh) galleries.observe(t);
          notifyTaskOutcome({ ...t, source: "boost" });
        } else if (t.status === "paused") {
          watchedLocalTaskIds.delete(t.id);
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
        watchedLocalTaskIds.clear();
        syncToolbarAnimation();
        const latest = tasks.find(t => t.status === "done" || t.status === "failed");
        if (prev > 0 && latest && !tasks.some(t => t.status === "paused")) flashToolbarOutcome(latest.status !== "failed");
      }
    } catch {
      clearInterval(localWatchTimer);
      localWatchTimer = null;
      localDaemonActiveCount = 0;
      syncToolbarAnimation();
      if (getTotalActiveDownloads() === 0) restoreStaticIcon();
    } finally {
      polling = false;
    }
  }, 1200);
}

// ---------------------------------------------------------------------------
// Passive webRequest Stream Sniffer (non-blocking, bounded memory)
// ---------------------------------------------------------------------------

function classifyStream(url, contentType) {
  const ct = (contentType || "").toLowerCase().split(";")[0].trim();
  const cleanUrl = (url || "").toLowerCase();

  // Skip tiny HLS/DASH transport segments and tracking pixels
  if (/\.(?:ts|m4s|key|vtt|srt)(?:[?#]|$)/i.test(cleanUrl) && !/bilibili|bilivideo|akamaized/i.test(cleanUrl)) {
    return null;
  }
  if (/\.m3u8(?:[?#]|$)/i.test(cleanUrl) || ct.includes("mpegurl")) {
    return { kind: "hls", ext: "ts" };
  }
  if (ct.startsWith("audio/") || /\.(?:mp3|m4a|aac|ogg|opus|flac|wav)(?:[?#]|$)/i.test(cleanUrl)) {
    const types = { "audio/mpeg": "mp3", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac", "audio/wav": "wav" };
    return { kind: "audio", ext: guessExtFromUrl(url, types[ct] || "m4a") };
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
  if (details.tabId < 0 || !sniffAllowed(details)) return;
  const ref = details.requestHeaders?.find((h) => h.name.toLowerCase() === "referer")?.value;
  pendingRequests.set(details.requestId, {
    tabId: details.tabId, referer: ref || "", started: Date.now(),
    topUrl: tabMeta.get(details.tabId)?.url || ""
  });
  if (pendingRequests.size > 400) {
    pendingRequests.delete(pendingRequests.keys().next().value);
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
      const pending = pendingRequests.get(details.requestId);
      pendingRequests.delete(details.requestId);
      if (pending?.stale || !sniffAllowed(details) || details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return;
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

      const referer = pending?.referer || details.initiator || "";
      const frameId = details.frameId ?? 0;
      const topUrl = pending?.topUrl || tabMeta.get(details.tabId)?.url || "";
      const documentUrl = details.documentUrl || (frameId === 0 ? topUrl : pending?.referer) || "";
      const list = tabStreams.get(details.tabId) || [];
      const existingIdx = list.findIndex(x => x.url === details.url && x.frameId === frameId && x.documentUrl === documentUrl);
      const entry = {
        url: details.url,
        kind: info.kind,
        ext: info.ext,
        mime: ct.split(";")[0].trim(),
        size,
        referer, topUrl, documentUrl, frameId, started: pending?.started,
        ts: Date.now()
      };
      if (existingIdx >= 0) entry.size = Math.max(list.splice(existingIdx, 1)[0].size, size);
      list.unshift(entry);
      if (list.length > MAX_SNIFFED_PER_TAB) list.length = MAX_SNIFFED_PER_TAB;
      tabStreams.set(details.tabId, list);
      lastActiveWebTabId = details.tabId;
    },
    { urls: ["http://*/*", "https://*/*"], types: ["media", "xmlhttprequest", "other", "image"] },
    ["responseHeaders"]
  );
} catch (err) {
  console.warn("[uni-dl] webRequest.onHeadersReceived unavailable:", err);
}

function clearTabStreams(tabId) {
  tabStreams.delete(tabId);
  // A late network response must not repopulate the next page's drawer.
  for (const entry of pendingRequests.values()) if (entry.tabId === tabId) entry.stale = true;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabStreams(tabId);
  runtimeReady.then(() => galleries.endSelections(tabId));
  tabMeta.delete(tabId);
  if (refreshTarget?.tabId === tabId) refreshTarget = null;
  for (const [id, origin] of taskOriginTabs) if (origin.tabId === tabId) taskOriginTabs.delete(id);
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
  if (changeInfo.status === "complete" && tab?.url?.includes("/setup")) reportSetup(tab).catch(() => {});
  if (changeInfo.url || changeInfo.status === "loading") {
    clearTabStreams(tabId);
    runtimeReady.then(() => galleries.endSelections(tabId));
    if (/^https?:\/\//i.test(changeInfo.url)) {
      lastActiveWebTabId = tabId;
    }
  }
  const url = changeInfo.url || tab?.url;
  if (/^https?:\/\//i.test(url)) {
    tabMeta.set(tabId, { title: tab?.title || "", url });
  } else if (changeInfo.url) {
    tabMeta.delete(tabId);
  }
});

// ---------------------------------------------------------------------------
// Local Boost Daemon Auto-Detection & Zero-Friction Handshake
// ---------------------------------------------------------------------------

function endpointPolicy(endpoint, token) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { error: "请输入有效的服务地址" };
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { error: "服务地址须使用 HTTP 或 HTTPS，并且不能包含用户名、密码、查询参数或片段" };
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (!loopback && parsed.protocol !== "https:") return { error: "远程服务须使用 HTTPS，已停止连接" };
  if (!loopback && !token) return { error: "远程服务须手动填写 Token，已停止连接" };
  return { loopback };
}

function fetchDaemon(settings, path, { method = "GET", body, signal } = {}) {
  const { error, loopback } = endpointPolicy(settings.endpoint, settings.token);
  if (error) throw new Error(error);
  // Chrome can omit the extension Origin from GET. New local servers also
  // accept read-only POST for these queries and still verify the origin.
  if (method === "GET" && loopback && !settings.token && daemonCache.taskControls &&
      daemonCache.endpoint === settings.endpoint && /^\/api\/tasks(?:\/[a-f0-9]{12})?$/.test(path)) {
    method = "POST";
  }
  const headers = { "X-UniDL-Client": "uni-dl-extension" };
  if (body) headers["Content-Type"] = "application/json";
  if (settings.token && path !== "/api/health") headers.Authorization = `Bearer ${settings.token}`;
  return fetch(settings.endpoint + path, {
    method, body, signal, headers, credentials: "omit", redirect: "error", cache: "no-store"
  });
}

async function probeLocalDaemon(force = false, settings = null) {
  settings ||= await getSettings();
  if (settings.modePref === "standalone" && !force) return { online: false, version: "" };
  return readHealth(JSON.stringify([settings.endpoint, settings.token, force]), false, force, settings);
}

async function readDaemonHealth(force, settings) {
  const now = Date.now();
  const cacheTtl = daemonCache.online ? 8000 : 2000;
  if (!force && daemonCache.endpoint === settings.endpoint && now - daemonCache.checkedAt < cacheTtl) {
    return daemonCache;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  const base = { checkedAt: now, endpoint: settings.endpoint, downloadDir: "" };
  try {
    const resp = await fetchDaemon(settings, "/api/health", { signal: controller.signal });
    if (!resp.ok) throw new Error("服务不可用");
    const data = await resp.json();
    if (!data.ok || data.app !== "uni-dl") throw new Error("未识别到 uni-dl 服务");
    const autoAuth = Boolean(data.extension_auto_auth);
    const needsToken = !autoAuth && Boolean(data.auth_required) && !settings.token;
    const update = endpointPolicy(settings.endpoint, settings.token).loopback && data.update_status;
    const updateStatus = update ? {
      checked_at: update.checked_at, latest_version: update.latest_version,
      restart_pending: Boolean(update.restart_pending)
    } : null;
    daemonCache = { ...base, online: true, autoAuth, needsToken, version: data.version || "",
      taskControls: data.task_controls === true, options: data.download_options === true,
      directoryPicker: data.directory_picker === true, updateStatus };
  } catch {
    const { error } = endpointPolicy(settings.endpoint, settings.token);
    daemonCache = { ...base, online: false, autoAuth: false, needsToken: false, version: "", error };
  } finally {
    clearTimeout(timer);
  }
  return daemonCache;
}

async function canUseLocalBoost(settings, forceOnMiss = false) {
  if (settings.modePref === "standalone") return false;
  let health = await probeLocalDaemon(false, settings);
  if (forceOnMiss && !health.online && !health.error) health = await probeLocalDaemon(true, settings);
  if (health.error) throw new Error(health.error);
  if (settings.modePref === "local") {
    if (health.needsToken) throw new Error("仅本机加速需要有效的 Token，请检查高级设置");
    if (!health.online) throw new Error("当前已锁定「仅本机加速」模式，但未检测到本机 udl 后台服务（可切回自动模式或运行 udl serve --bg）");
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

async function localPost(settings, path, body, timeout = 8000) {
  const response = await fetchDaemon(settings, "/api/" + path, {
    method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(timeout)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error || "无法读取本机任务");
  return data;
}

// Never switch engines after sending a POST of uncertain outcome. Query
// the receipt first, then replay the same id only on a capable daemon.
async function deliver(settings, path, body) {
  const job = settings.member?.slot.job;
  const id = body.request_id = job ? (job.requestId ||= crypto.randomUUID()) : crypto.randomUUID();
  const send = async () => {
    const response = await fetchDaemon(settings, path, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(45000)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw Object.assign(new Error(data.error || "本机服务返回 HTTP " + response.status),
        { isHttpError: true, status: response.status });
    }
    stateRevision++;
    return data;
  };
  try { return await send(); }
  catch (error) {
    if (error.isHttpError) throw error;
    if (daemonCache.options && settings.endpoint === daemonCache.endpoint) {
      try {
        const { tasks } = await localPost(settings, "receipt", { request_id: id });
        if (tasks.length) {
          stateRevision++;
          return { ok: true, count: tasks.length, tasks, task: tasks[0] };
        }
        return await send();
      } catch (retry) { if (retry.isHttpError) throw retry; }
    }
    throw Object.assign(new Error("未收到本机回执，请先检查队列，避免重复下载"), { uncertain: true });
  }
}

async function sendToLocalDaemon(settings, payload, refreshId = "") {
  let cookies = [];
  if (settings.sendCookies && !payload.skipCookies && endpointPolicy(settings.endpoint, settings.token).loopback) {
    const primaryUrl = payload.url || (Array.isArray(payload.urls) ? payload.urls[0] : "");
    cookies = await collectCookies(primaryUrl, payload.media_hint === "file" ? "" : payload.referer || "");
  }
  const body = {
    ...payload,
    allow_cookies: !!settings.sendCookies && !payload.skipCookies,
    ...(!refreshId && payload.media_hint !== "file" ? localNaming(settings) : {}),
    user_agent: globalThis.navigator?.userAgent || "",
    cookies
  };
  delete body.skipCookies;

  const path = refreshId ? "/api/tasks/" + encodeURIComponent(refreshId) + "/refresh" : "/api/download";
  if (!refreshId) return deliver(settings, path, body);
  const resp = await fetchDaemon(settings, path, { method: "POST", body: JSON.stringify(body) });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    const err = new Error(data.error || `本机服务返回 HTTP ${resp.status}`);
    err.isHttpError = true;
    err.status = resp.status;
    throw err;
  }
  if (refreshId) {
    stateRevision++;
    if (!data.task?.id) throw new Error("更新链接失败，请查看任务列表");
    return { ...data, count: 1, tasks: [data.task] };
  }
  return data;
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
  if (offscreenClosing) await offscreenClosing;
  if (!offscreenOpening) {
    offscreenOpening = openOffscreen().finally(() => { offscreenOpening = null; });
  }
  await offscreenOpening;
}

async function openOffscreen() {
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
    offscreenIdleTimer = null;
    if (activeBlobUrls.size || inFlightStandaloneJobs || offscreenOpening) return scheduleOffscreenClose();
    offscreenClosing = chrome.offscreen.closeDocument().catch(() => {}).finally(() => { offscreenClosing = null; });
    await offscreenClosing;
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
  if (HAS_OFFSCREEN_API) await ensureOffscreen();
  try {
    // A frame is resolved before creating a task, just like a DOM canvas capture.
    const frame = payload.action === "captureFrame";
    if (!frame) assertTaskRunning(payload.taskId);
    const resp = HAS_OFFSCREEN_API
      ? await chrome.runtime.sendMessage({ target: "unidl-offscreen", ...payload })
      : await runMediaAction(payload);
    if (resp?.canceled) throw new DOMException("任务已取消", "AbortError");
    if (!resp?.ok || (frame ? !resp.dataUrl?.startsWith("data:image/png;base64,") : !resp.blobUrl)) {
      throw new Error(resp?.error || "浏览器离线媒体处理失败");
    }
    return resp;
  } finally {
    scheduleOffscreenClose();
  }
}

async function captureFrame(payload) {
  if (payload.mode !== "image" || !resourceKey(payload.url) ||
      !Number.isFinite(payload.frameTime) || payload.frameTime < 0 ||
      /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(payload.url)) {
    throw new Error("无法直接读取该视频的当前帧，请先播放视频再试");
  }
  const headers = { referer: isHttpUrl(payload.pageUrl) ? payload.pageUrl : "" };
  const rule = await addTempHeaderRule(payload.url, headers, "frame");
  inFlightStandaloneJobs++;
  syncToolbarAnimation("standalone");
  try {
    const { dataUrl } = await callOffscreen({ action: "captureFrame", url: payload.url, frameTime: payload.frameTime });
    // Never let an inaccessible frame fall through to video/page or GIF download.
    return { ...payload, targetKind: "canvas", dataUrl, videoFrame: true };
  } finally {
    inFlightStandaloneJobs--;
    syncToolbarAnimation();
    await removeHeaderRule(rule);
  }
}

async function cancelStandaloneTask(id) {
  await runtimeReady;
  const task = standaloneTasks.find((t) => t.id === id);
  if (!liveBrowserTask(task)) throw new Error("任务已结束或不存在");
  if (task.downloadId != null) {
    cancelingDownloadIds.add(task.downloadId);
    try {
      await chrome.downloads.cancel(task.downloadId);
      finishBrowserDownload(task.downloadId, "interrupted", "USER_CANCELED");
    } finally {
      cancelingDownloadIds.delete(task.downloadId);
    }
    if (task.status !== "canceled") throw new Error("任务已结束，未能取消");
    return;
  }
  updateStandaloneTask(id, { status: "canceled", message: "已取消" });
  taskOriginTabs.delete(id);
  const request = { action: "cancel", taskId: id };
  // The worker may not yet exist or may already have returned. The terminal
  // state above also prevents a late result from starting a browser download.
  if (HAS_OFFSCREEN_API) {
    chrome.runtime.sendMessage({ target: "unidl-offscreen", ...request }).catch(() => {});
  } else {
    runMediaAction(request).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Native Browser Download Tracking & Cleanup
// ---------------------------------------------------------------------------

function finishBrowserDownload(id, state, error) {
  if (state !== "complete" && state !== "interrupted") return;
  if (!activeDownloadIds.delete(id)) return;
  const task = standaloneTasks.find((t) => t.downloadId === id && liveBrowserTask(t));
  const canceled = error === "USER_CANCELED" || cancelingDownloadIds.has(id);
  const status = state === "complete" ? "done" : canceled ? "canceled" : "failed";
  if (task) {
    if (status === "done") {
      updateStandaloneTask(task.id, { status, progress: 100, message: "下载完成" });
    } else {
      updateStandaloneTask(task.id, {
        status, message: canceled ? "已取消" : "下载中断", error: canceled ? "" : error || "下载中断"
      });
    }
    if (status === "canceled") taskOriginTabs.delete(task.id);
    else notifyTaskOutcome(task);
  }
  const blobUrl = activeBlobUrls.get(id);
  activeBlobUrls.delete(id);
  if (blobUrl) releaseBlobUrl(blobUrl);
  const ruleId = dnrCleanupByDownload.get(id);
  dnrCleanupByDownload.delete(id);
  if (ruleId) removeHeaderRule(ruleId);
  syncToolbarAnimation();
  restoreBrowserDownloadUi();
  if (task && status !== "canceled") flashToolbarOutcome(status === "done");
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state && !delta.paused) return;
  runtimeReady.then(() => {
    if (!activeDownloadIds.has(delta.id)) return;
    if (delta.paused && (!delta.state || delta.state.current === "in_progress")) {
      setBrowserPaused(standaloneTasks.find(t => t.downloadId === delta.id), delta.paused.current);
      return;
    }
    if (delta.state.current === "complete") return checkBrowserDownload(delta.id, false, true);
    finishBrowserDownload(delta.id, delta.state.current, delta.error?.current);
  });
});

async function triggerBrowserDownload({ prefs, url, filename, referer, userAgent, blobUrl, taskId, mode = "video", tabId = 0 }) {
  let ruleId = null;
  try {
    const settings = await getSettings();
    const dir = sanitizeRelativeSubdir(prefs?.subdir, getStandaloneSubdir(settings, mode));
    const safePath = [dir, prefs?.folder, filename].filter(Boolean).join("/");
    if (!blobUrl && isHttpUrl(url)) {
      ruleId = await addTempHeaderRule(url, {
        referer: isHttpUrl(referer) ? referer : "",
        "user-agent": userAgent
      }, "download");
    }
    assertTaskRunning(taskId);
    if (tabId) rememberTaskOrigin(taskId, tabId);
    if (settings.silentBrowserDownload) suppressBrowserDownloadUi();

    const downloadId = await chrome.downloads.download({
      url: blobUrl || url,
      filename: safePath,
      conflictAction: "uniquify",
      saveAs: !!prefs?.saveAs
    });
    // Cancel may have been clicked while the browser was assigning the ID.
    if (!standaloneTasks.some((t) => t.id === taskId && t.status === "running")) {
      await chrome.downloads.cancel(downloadId).catch(() => {});
      throw new DOMException("任务已取消", "AbortError");
    }
    activeDownloadIds.add(downloadId);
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
    updateStandaloneTask(taskId, { downloadId, blobUrl, title: filename, message: `下载中 · ${safePath}` });
    syncToolbarAnimation("standalone");
    // A tiny cached download may have completed before the browser returned its ID.
    checkBrowserDownload(downloadId, false);
    return downloadId;
  } catch (err) {
    restoreBrowserDownloadUi();
    if (ruleId) await removeHeaderRule(ruleId);
    if (blobUrl) releaseBlobUrl(blobUrl);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Live Page State Inspector (world: MAIN) for XHS / Bilibili / Kuaishou
// ---------------------------------------------------------------------------

// Chromium can expose just an origin as the request Referer. Confirm the
// document in candidate frames at drop time without reading their page content.
async function playerFrameContext(tabId, context, streams) {
  const frameIds = [...new Set(streams.map(s => s.frameId).filter(id => id > 0))];
  if (!frameIds.length || !chrome.scripting?.executeScript) return context;
  let frames;
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId, frameIds },
      args: [context.documentUrl],
      func: url => location.href === url ? performance.timeOrigin : null
    });
  } catch { return context; }
  const matches = frames.filter(frame => frame.result);
  if (matches.length > 1) throw streamSelectionError(context);
  return matches.length ? { ...context, frameId: matches[0].frameId, started: matches[0].result } : context;
}

async function readLivePageState(tabId, platform, targetUrl) {
  if (!tabId) return null;
  const func = pageStateReader(platform);
  if (!func) return null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId }, world: "MAIN", args: [targetUrl], func
    });
    return res?.[0]?.result || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Standalone Execution Pipeline
// ---------------------------------------------------------------------------

async function withStandaloneTask(info, start, existing = null) {
  if (info.member?.slot.id) existing = standaloneTasks.find(t => t.id === info.member.slot.id);
  const task = existing || recordStandaloneTask(info);
  if (existing) {
    Object.assign(task, { status: "running", message: info.message, error: "", progress: null, downloadId: null });
    if (info.member) galleries.bind(info.member, task, "standalone");
    notifiedTaskIds.delete(task.id);
    saveStandaloneTasks();
  }
  if (!info.member && info.engine !== "standalone-dom" && info.engine !== "standalone-svg" && isHttpUrl(info.url)) {
    browserRetries.set(task, () => withStandaloneTask(info, start, task));
  }
  try {
    return await start(task.id);
  } catch (err) {
    taskOriginTabs.delete(task.id);
    if (task.status === "canceled") throw new DOMException("任务已取消", "AbortError");
    updateStandaloneTask(task.id, { status: "failed", error: err.message || "下载失败" });
    throw err;
  }
}

async function executeStandaloneItem(item, stem, mode, pageUrl, tabId, member, prefs) {
  const referer = item.referer || pageUrl || "";
  const isHls = item.kind === "hls";
  const isVideo = item.kind === "video" || /^(mp4|mov|m4v|webm|flv|mkv)$/i.test(item.ext);
  if (mode === "image" && (isHls || item.kind === "audio")) {
    throw new Error("该流无法在独立模式下转成 GIF，请选择视频直链或使用本机加速");
  }
  if (mode === "audio" && ["image", "gif"].includes(item.kind)) {
    throw new Error("该图片没有可提取的音轨");
  }
  let action, engine, message;
  if (isHls) {
    action = "mergeHls";
    engine = "standalone-hls";
    message = mode === "audio" ? "正在提取 HLS 音轨..." : "正在拉取并合并 HLS 流分片...";
  } else if (item.kind === "ugoira") {
    action = "convertUgoira";
    engine = "standalone-ugoira";
    message = "正在按原始帧间隔合成 Pixiv 动图...";
  } else if (item.kind === "image" && !item.ext) {
    action = "fetchImage";
    engine = "standalone";
    message = "正在读取原图...";
  } else if (item.convertToGif || (mode === "image" && isVideo)) {
    action = "convertToGif";
    engine = "standalone-gif";
    message = "正在浏览器内编码为真实 GIF 动图...";
  } else if (item.extractAudio || (mode === "audio" && item.kind === "video")) {
    action = "extractAudio";
    engine = "standalone-aac";
    message = "正在浏览器内无损分离音频轨道...";
  } else {
    engine = "standalone";
    message = "正在下载...";
  }

  return withStandaloneTask({ title: stem, url: item.url, engine, mode, message, member, prefs }, async (taskId) => {
    const target = { taskId, mode, tabId, prefs };
    if (!action) {
      const ext = item.ext || guessExtFromUrl(item.url, mode === "image" ? "jpg" : mode === "audio" ? "m4a" : "mp4");
      const filename = `${stem}.${ext}`;
      await triggerBrowserDownload({ ...target, url: item.url, filename, referer, userAgent: item.userAgent });
      return { ok: true, count: 1, engine, detail: filename };
    }

    const headers = { referer, "user-agent": item.userAgent };
    const ruleId = await addTempHeaderRule(item.url, headers, isHls ? "hls" : "fetch");
    let output;
    try {
      output = await callOffscreen({ taskId, action, url: item.url, frames: item.frames, extractAudio: mode === "audio" });
    } catch (err) {
      assertTaskRunning(taskId);
      if (action !== "extractAudio" || !isHttpUrl(item.fallbackAudioUrl)) throw err;
      const ext = guessExtFromUrl(item.fallbackAudioUrl, "mp3");
      await triggerBrowserDownload({ ...target, url: item.fallbackAudioUrl, filename: `${stem}.${ext}`, referer });
      return { ok: true, count: 1, engine: "standalone-audio", detail: `已下载背景音乐 (.${ext})` };
    } finally {
      await removeHeaderRule(ruleId);
    }

    const filename = `${stem}.${output.ext}`;
    await triggerBrowserDownload({ ...target, blobUrl: output.blobUrl, filename });
    let detail = `已无损提取 .${output.ext} 音轨`;
    if (mode === "image") detail = output.frameCount ? `${filename} (${output.frameCount} 帧)` : filename;
    else if (isHls && mode !== "audio") detail = `${output.segmentCount} 分片合并完成`;
    return { ok: true, count: 1, engine, detail };
  });
}

function localNaming(settings) {
  return {
    media_key: settings.mediaKey || "", source_page: settings.sourcePage || "",
    metadata: settings.metadata, output_format: settings.outputFormat || "",
    output_dir: settings.outputDir || "", folder_template: settings.folderTemplate || "",
    filename_template: settings.filenameTemplate,
    filename_timestamp: settings.selection?.timestamp || filenames.timestamp(),
    filename_index: settings.selection?.index
  };
}

async function runStandaloneDownload(payload, tabId, settings, batch = {}) {
  inFlightStandaloneJobs++;
  syncToolbarAnimation("standalone");
  try {
    return await _runStandaloneDownloadInner(payload, tabId, settings, batch);
  } finally {
    inFlightStandaloneJobs = Math.max(0, inFlightStandaloneJobs - 1);
    syncToolbarAnimation();
  }
}

async function _runStandaloneDownloadInner(payload, tabId, settings, batch) {
  if (settings.selection) batch = settings.selection;
  const mode = payload.mode || "video"; // video | audio | image
  const pageUrl = payload.pageUrl || "";
  const titleBase = payload.filenameHint || payload.title || "media";
  let site = "";
  try { site = new URL(pageUrl || payload.url).hostname.replace(/^www\./i, ""); } catch { /* DOM capture */ }
  const timestamp = batch.timestamp || filenames.timestamp();
  const { member, metadata, subdir, saveAs, mediaKey, sourcePage } = settings;
  const folder = settings.folderTemplate && filenames.format(settings.folderTemplate, {
    title: titleBase, site, timestamp, metadata, index: batch.index || 1
  });
  const prefs = { folder, subdir, saveAs, mediaKey, sourcePage };
  // Freeze the stem before queuing, so conversion and retries keep the same name.
  function stem(title = titleBase, index = 1, total = 1) {
    title = String(title).trim();
    if (/^https?:\/\/\S+$/i.test(title)) {
      try { title = decodeURIComponent(new URL(title).pathname.split("/").pop()); }
      catch { title = "media"; }
    }
    return filenames.format(settings.filenameTemplate, {
      title: title.replace(/https?:\/\/\S+/gi, "").trim()
        .replace(/\.(?:mp4|mov|m4v|webm|mp3|m4a|aac|gif|jpe?g|png|webp|avif|svg)$/i, ""),
      site, timestamp, metadata, index: total > 1 ? index : batch.index || 1, total: Math.max(total, batch.total || 1)
    });
  }

  // 1. Browser-only DOM captures (Canvas PNG / inline SVG / data: URL)
  const isSvg = payload.targetKind === "svg" && payload.svgText;
  if (isSvg || (["canvas", "data-url"].includes(payload.targetKind) && payload.dataUrl)) {
    const match = payload.dataUrl?.match(/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml|avif)/i);
    const ext = isSvg ? "svg" : (match?.[1] || "png").toLowerCase().replace("jpeg", "jpg").replace("svg+xml", "svg");
    const filename = `${stem()}.${ext}`;
    const label = isSvg ? "SVG 矢量图" : payload.videoFrame ? "视频当前帧 PNG" : payload.targetKind === "canvas" ? "Canvas 图像" : "内嵌图片";
    const engine = isSvg ? "standalone-svg" : "standalone-dom";
    return withStandaloneTask({ title: filename, url: pageUrl, engine, mode: "image", member, prefs }, async (taskId) => {
      const data = isSvg ? { text: payload.svgText, mime: "image/svg+xml;charset=utf-8" } : { dataUrl: payload.dataUrl };
      const { blobUrl } = await callOffscreen({ taskId, action: "createBlob", ...data });
      await triggerBrowserDownload({ blobUrl, filename, taskId, mode: "image", tabId, prefs });
      return { ok: true, modeUsed: "standalone", count: 1, label, detail: filename };
    });
  }

  // 2. Direct single image or gallery array resolved from DOM
  if (payload.targetKind === "direct-image" && isHttpUrl(payload.url)) {
    const orig = upgradeImageUrl(payload.url);
    const res = await executeStandaloneItem(
      { url: orig, ext: payload.streamExt || guessExtFromUrl(orig, ""), kind: "image", referer: pageUrl },
      stem(),
      "image",
      pageUrl,
      tabId, member, prefs
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: "单图原图", detail: res.detail };
  }

  if (payload.targetKind === "ugoira") {
    const item = await extractPixivUgoira(payload.url, fetchTextWithHeaders);
    const res = await executeStandaloneItem(item, stem(), "image", pageUrl, tabId, member, prefs);
    return { ok: true, modeUsed: "standalone", count: 1, label: "Pixiv 动图 GIF", detail: res.detail };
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
      stem(),
      "image",
      pageUrl,
      tabId, member, prefs
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: "独立动图 GIF", detail: res.detail };
  }

  // 3. Direct non-blob <video>/<audio> URL resolved from element
  if (payload.targetKind === "media-url" && isHttpUrl(payload.url)) {
    const streamKind = payload.streamKind || classifyStream(payload.url, payload.mime)?.kind;
    const isHls = streamKind === "hls";
    const isAud = streamKind === "audio";
    const res = await executeStandaloneItem(
      {
        url: payload.url,
        ext: isHls ? "ts" : payload.streamExt || guessExtFromUrl(payload.url, isAud ? "m4a" : "mp4"),
        kind: isHls ? "hls" : isAud ? "audio" : "video",
        extractAudio: mode === "audio" && !isAud,
        convertToGif: mode === "image" && !isHls && !isAud,
        referer: pageUrl
      },
      stem(),
      mode,
      pageUrl,
      tabId, member, prefs
    );
    return { ok: true, modeUsed: "standalone", count: 1, label: mode === "audio" ? "独立提取音频" : "独立直链下载", detail: res.detail };
  }

  // 4. Platform-specific & generic page extractors
  const targetUrl = isHttpUrl(payload.url) ? payload.url : pageUrl;
  if (!isHttpUrl(targetUrl)) {
    throw new Error("未能在拖放目标中识别出有效的媒体或链接");
  }

  const platform = detectPlatform(targetUrl);
  // A shared link, pasted URL or another post in a feed does not own the
  // current document's player state, even if both are on the same platform.
  const context = payload.mediaContext || { topUrl: pageUrl, documentUrl: pageUrl };
  const tabUrl = tabMeta.get(tabId)?.url;
  const sameDocument = tabId && !settings.batch && (!batch.index || settings.selection) &&
    targetUrl === context.documentUrl && (!tabUrl || tabUrl === context.topUrl);
  const sniffed = sameDocument ? tabStreams.get(tabId) || [] : [];
  const liveState = sameDocument && !context.frame ? await readLivePageState(tabId, platform, targetUrl) : null;

  const extracted = await extractStandalone(platform, targetUrl, mode, {
    liveState, sniffed, title: payload.title, context, fetchTextWithHeaders
  });
  if (!extracted?.items?.length) {
    throw new Error("未能从目标元素解析出可下载的媒体");
  }

  if (extracted.items.length > 1) {
    const jobs = extracted.items.map((item, i) => ({
      prefs, batch: settings.batch, endpoint: settings.endpoint, modePref: settings.modePref,
      payload: { mode, url: item.url, pageUrl, targetKind: item.kind === "image" ? "direct-image" : "media-url" },
      item, stem: stem(extracted.title || titleBase, i + 1, extracted.items.length), mode, pageUrl: pageUrl || targetUrl
    }));
    if (member) return galleries.expand(member, jobs);
    return submitGallery(tabId, jobs, "standalone");
  }
  const res = await executeStandaloneItem(extracted.items[0], stem(extracted.title || titleBase),
    mode, pageUrl || targetUrl, tabId, member, prefs);
  return {
    ok: true,
    modeUsed: "standalone",
    count: 1,
    label: `独立模式 · ${extracted.platform}`,
    detail: res.detail
  };
}

// ---------------------------------------------------------------------------
// Unified Dual-Mode Drop Dispatcher
// ---------------------------------------------------------------------------

async function saveDomDataToLocalDaemon(payload, settings) {
  return deliver(settings, "/api/save-data", {
    ...localNaming(settings), category: "image",
    title: payload.filenameHint || payload.title || "capture",
    page_url: payload.pageUrl || "", svg_text: payload.svgText || "", data_url: payload.dataUrl || ""
  });
}

function trackSubmittedLocalTasks(tasks, tabId, origin, groupMember) {
  if (!Array.isArray(tasks)) return;
  for (const t of tasks) {
    if (!t?.id) continue;
    const member = groupMember || galleries.members.get(t.id);
    if (member) galleries.bind(member, t.can_refresh ? { id: t.id, status: "queued" } : t, "boost");
    notifiedTaskIds.delete(t.id);
    watchedLocalTaskIds.add(t.id);
    if (tabId) rememberTaskOrigin(t.id, tabId, origin);
  }
}

function resourceKey(value) {
  try {
    const u = new URL(value);
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return u.origin + u.pathname;
  } catch { /* Not a network resource. */ }
  return "";
}

// A new signed URL may already be present on the still-open original page.
// Never reload a tab, pick another stream, or repeatedly retry a permissions error.
async function renewExpiredLink(settings, task) {
  const origin = taskOriginTabs.get(task.id);
  if (!origin?.page || origin.refreshed || origin.endpoint !== settings.endpoint ||
      !/\b(?:401|403|410)\b/.test(task.error || "") || !endpointPolicy(settings.endpoint, settings.token).loopback) return false;
  origin.refreshed = true;
  try {
    const [{ result: url }] = await chrome.scripting.executeScript({
      target: { tabId: origin.tabId },
      args: [origin.page, resourceKey(origin.url), task.media_hint === "file"],
      func: (page, key, file) => {
        if (location.href !== page || !key) return "";
        const links = new Set();
        for (const el of document.querySelectorAll(file ? "a[href]" : "video, audio, source")) {
          const value = el.currentSrc || el.src || el.href;
          if (!value) continue;
          const u = new URL(value, document.baseURI);
          if (u.origin + u.pathname === key) links.add(u.href);
        }
        return links.size === 1 ? [...links][0] : "";
      }
    });
    if (!url || url === origin.url || resourceKey(url) !== resourceKey(origin.url)) return false;
    const prefs = siteSettings(settings, origin.page, task.media_hint);
    const res = await sendToLocalDaemon(prefs, {
      url, media_hint: task.media_hint, referer: origin.referer, skipCookies: origin.skipCookies
    }, task.id);
    origin.url = url;
    trackSubmittedLocalTasks(res.tasks, origin.tabId, origin);
    return true;
  } catch { return false; }
}

function pendingRefresh(tabId, settings, file) {
  if (refreshTarget?.expires < Date.now()) refreshTarget = null;
  return refreshTarget?.tabId === tabId && refreshTarget.endpoint === settings.endpoint &&
    refreshTarget.file === file ? refreshTarget : null;
}

async function sendDirectOrRefresh(settings, payload, tabId, page) {
  const pending = pendingRefresh(tabId, settings, payload.media_hint === "file");
  if (pending && (pending.key !== resourceKey(payload.url) || (pending.page && page !== pending.page))) {
    throw new Error("请在原页面选择同一资源，或先取消换链");
  }
  if (pending) refreshTarget = null;
  const res = await sendToLocalDaemon(settings, payload, pending?.id);
  trackSubmittedLocalTasks(res.tasks, tabId, {
    page, url: payload.url, referer: payload.referer, skipCookies: payload.skipCookies, endpoint: settings.endpoint, refreshed: !!pending
  }, settings.member);
  return res;
}

async function captureFile(msg, sender) {
  const page = sender.tab?.url;
  const settings = siteSettings(await getSettings(), page, "file");
  if (!settings.captureFiles || settings.modePref === "standalone" || !sender.tab?.id || sender.tab.incognito ||
      sender.frameId > 0 || !resourceKey(page) || !resourceKey(msg.url) ||
      !endpointPolicy(settings.endpoint, settings.token).loopback) return { ok: false };
  const health = await probeLocalDaemon(false, settings);
  if (!health.online || health.needsToken || !health.taskControls) return { ok: false };
  const res = await sendDirectOrRefresh(settings, {
    url: msg.url, engine: "direct", category: "file", media_hint: "file",
    referer: msg.noReferrer ? "" : new URL(page).origin + "/"
  }, sender.tab.id, page);
  if (!res.count) return { ok: false };
  localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count);
  syncToolbarAnimation("boost");
  startLocalTaskWatcher();
  return { ok: true };
}

function galleryJob(payload, { endpoint, filenameTemplate, modePref }) {
  // The selected URL and name are immutable. Credentials are always read afresh.
  const { selectedAt } = payload;
  const date = new Date(Number.isFinite(selectedAt) && Math.abs(Date.now() - selectedAt) < 86400000 ? selectedAt : Date.now());
  return { payload, endpoint, filenameTemplate, modePref, timestamp: filenames.timestamp(date) };
}

async function startGalleryMember(member) {
  const { group: { tabId }, slot } = member;
  const job = slot.job;
  if (job.item && !job.useLocal) return executeStandaloneItem(job.item, job.stem, job.mode, job.pageUrl, tabId, member, job.prefs);
  const settings = await getSettings();
  if (job.modePref === "standalone" || slot.source === "standalone") settings.modePref = "standalone";
  else if (job.modePref === "local") {
    if (settings.modePref === "standalone") throw new Error("请切换到自动模式后再重试本机任务");
    settings.modePref = "local";
  }
  if (settings.modePref !== "standalone" && job.endpoint !== settings.endpoint) throw new Error("本机服务地址已更改");
  if (slot.source === "boost" && slot.id && slot.resubmit) {
    // A confirmed failure is a new attempt. An unacknowledged POST keeps its id.
    delete job.requestId;
  }
  if (slot.source === "boost" && slot.id && !slot.resubmit) {
    try {
      return await controlTask(settings, { source: "boost", id: slot.id, action: "retry" }, tabId);
    } catch (error) {
      // Only a confirmed failure can enter this path. After a daemon restart
      // the old record may have expired, or lost its in-memory credentials.
      if (![404, 409].includes(error.status)) throw error;
      if (error.status === 409) {
        const r = await fetchDaemon(settings, "/api/tasks/" + encodeURIComponent(slot.id));
        const { task } = await r.json();
        if (!r.ok || task?.status !== "failed" || task.can_retry !== false) throw error;
      }
    }
  }
  settings.filenameTemplate = job.filenameTemplate;
  settings.member = member;
  if (job.batch) {
    settings.batch = job.batch;
    settings.selection = job.batch;
    if (settings.modePref === "standalone") {
      const p = job.payload;
      const prefs = siteSettings(settings, p.url, p.mode);
      prefs.metadata = describeMedia(p);
      prefs.sourcePage = publicPage(p.url);
      return runStandaloneDownload(p.mode === "image" ? await resolvePixivImage(p, fetchTextWithHeaders) : p,
        tabId, prefs, job.batch);
    }
  }
  return handleDropAction(job.payload, tabId, settings);
}

async function submitGallery(tabId, jobs, modeUsed) {
  const row = await galleries.submit(tabId, jobs);
  return {
    ok: row.status !== "failed", error: row.error, modeUsed, count: jobs.length, label: row.title,
    detail: row.status === "running" ? "已分批加入队列，展开任务查看进度" : row.message
  };
}

async function handleDropAction(payload, tabId, settings) {
  settings ||= await getSettings();
  // A box selection uses the same per-resource pipeline as a drag, but shares
  // one timestamp and a stable position across frames, images and conversions.
  const { regionIndex, regionCount } = payload;
  if (Number.isSafeInteger(regionCount) && Number.isSafeInteger(regionIndex) &&
      regionCount > 1 && regionIndex > 0 && regionIndex <= regionCount) {
    if (!settings.member) return galleries.select(tabId, galleryJob(payload, settings));
    settings.selection = { index: regionIndex, total: regionCount, timestamp: settings.member.slot.job.timestamp };
  }
  const mode = payload.mode || "video"; // video | audio | image
  settings = siteSettings(settings, payload.pageUrl || payload.url, mode, payload.options);
  // Never silently redirect a one-off local save to the browser's default folder.
  if (payload.options?.localEndpoint) {
    if (settings.modePref === "standalone" || settings.endpoint !== payload.options.localEndpoint) {
      throw new Error("本机设置已改变，请重新选择目录");
    }
    settings.outputDir = validateRule({ outputDir: payload.options.outputDir }).outputDir;
    if (!settings.outputDir) throw new Error("请选择保存目录");
    settings.modePref = "local";
  }
  settings.metadata = describeMedia(payload);
  settings.sourcePage = publicPage(payload.targetKind === "permalink" ? payload.url : payload.pageUrl || payload.url);
  const localReady = await canUseLocalBoost(settings, true);
  if (mode === "image" && ["gif-video", "ugoira", "svg"].includes(payload.targetKind)) settings.outputFormat = "";
  if (settings.outputFormat && (!localReady || !daemonCache.options)) {
    if (payload.options?.format) throw new Error("所选格式需要新版本机加速");
    settings.outputFormat = "";
  }
  if (payload.options?.chooseDir) {
    if (localReady) throw new Error("已切换到本机加速，请重新选择目录");
    settings.saveAs = true;
  }
  if (payload.options?.remember) {
    const patch = { [mode + "Format"]: settings.outputFormat };
    if (mode === "video" && payload.options.quality) patch.quality = settings.quality || "";
    if (settings.outputDir) patch.outputDir = settings.outputDir;
    await writeRule(settings.host, { ...settings.rule, ...patch });
  }

  // Resolve the pointed player before choosing a transport, so local boost
  // cannot silently replace a clip with the default video of the whole page.
  const context = payload.mediaContext;
  const indexed = payload.targetKind === "permalink" && /\/status\/\d+\/video\/\d+/.test(payload.url);
  if ((context || indexed) && (mode === "video" || mode === "audio")) {
    const tabUrl = tabMeta.get(tabId)?.url;
    if (tabUrl && context?.topUrl && context.topUrl !== tabUrl) throw streamSelectionError(context);
    const platform = detectPlatform(payload.url);
    const streams = tabStreams.get(tabId) || [];
    let stream;
    if (payload.targetKind === "page" || (platform === "generic" && payload.url === context?.documentUrl)) {
      const scope = context.frame ? await playerFrameContext(tabId, context, streams) : context;
      stream = pickSniffedStream(streams, mode, scope);
      if (!stream && (context.otherPlayers || context.mediaId || context.sourceHint)) {
        throw streamSelectionError(context);
      }
    } else if (platform === "twitter" && (context?.player || indexed)) {
      const clip = await resolveTweetVideo(payload.url).catch(() => null);
      if (clip?.url) stream = { url: clip.url, kind: "video" };
      else if (context?.mediaId || context?.sourceHint) {
        stream = pickSniffedStream(streams.filter(s => /^https?:\/\/video\.twimg\.com\//i.test(s.url)), mode, context);
      }
      if (!stream) throw streamSelectionError(context);
    }
    if (stream) {
      payload = { ...payload, targetKind: "media-url", url: stream.url, streamKind: stream.kind, streamExt: stream.ext,
                  pageUrl: context?.documentUrl || payload.pageUrl };
    }
  }

  const pending = pendingRefresh(tabId, settings, false);
  if (pending && (!localReady || mode !== "video" || payload.targetKind !== "media-url")) {
    throw new Error("正在换链，请连接本机服务并重新拖动到同一视频，或先取消换链");
  }

  if (payload.targetKind === "gallery-urls") {
    const urls = [...new Set((payload.urls || []).filter(isHttpUrl).map(upgradeImageUrl))];
    if (!urls.length) throw new Error("图集中没有可用的图片链接");
    const selectedAt = Date.now();
    const jobs = urls.map((url, i) => galleryJob({
      mode: "image", targetKind: "direct-image", url, pageUrl: payload.pageUrl, title: payload.title,
      options: { ...payload.options, remember: false, chooseDir: false, outputDir: settings.outputDir, saveAs: settings.saveAs },
      filenameHint: payload.filenameHint, regionIndex: i + 1, regionCount: urls.length, selectedAt
    }, settings));
    return submitGallery(tabId, jobs, localReady ? "boost" : "standalone");
  }

  if (payload.targetKind === "video-frame") payload = await captureFrame(payload);
  else if (mode === "image") {
    const resolved = await resolvePixivImage(payload, fetchTextWithHeaders);
    if (resolved !== payload) payload = { ...resolved, forceDownload: payload.forceDownload, options: payload.options };
  }

  // Resolve a single X player before selecting either transport. Never submit
  // the whole tweet URL for an individual GIF, including in local boost mode.
  if (mode === "image" && payload.targetKind === "gif-video" && !payload.isSingleDirect &&
      detectPlatform(payload.url) === "twitter") {
    const { animated, url } = await resolveTweetVideo(payload.url, payload.twitterMediaIndex);
    if (!animated) throw new Error("该媒体是普通视频，请在播放画面上拖动「图片」截取当前帧");
    payload = { ...payload, url, isSingleDirect: true };
  }

  if (payload.targetKind === "ugoira") settings.outputFormat = "";
  const key = settings.member || pending || settings.saveAs ? "" : await mediaKey(payload, settings);
  settings.mediaKey = key;
  const dispatch = () => dispatchDownload(payload, tabId, settings, mode, localReady, pending);
  if (!key || payload.forceDownload) return dispatch();
  if (submitting.has(key)) {
    const accepted = await submitting.get(key);
    const existing = standaloneTasks.find(t => t.media_key === key);
    return accepted.duplicate ? accepted : { ...accepted, existing: existing || accepted.existing,
      duplicate: "active", label: "已在下载队列中" };
  }
  const started = (async () => {
    const lookup = localReady && daemonCache.options ? query => localPost(settings, "history", query) : null;
    let match;
    try {
      match = await duplicate(key, standaloneTasks.map(browserTaskView), lookup);
    } catch (err) {
      // Only a read was attempted. No POST can have been accepted yet.
      if (settings.modePref !== "auto" || settings.outputDir || settings.outputFormat || !isDaemonUnreachableError(err)) throw err;
      daemonCache.online = false;
      return runStandaloneDownload(payload, tabId, settings);
    }
    return match || dispatch();
  })();
  submitting.set(key, started);
  try { return await started; }
  finally { submitting.delete(key); }
}

async function dispatchDownload(payload, tabId, settings, mode, localReady, pending) {
  // Pure DOM captures (canvas / inline svg / data: image):
  // If local daemon is connected, save directly into custom image_dir; else save via Standalone.
  if (["canvas", "svg", "data-url"].includes(payload.targetKind)) {
    if (localReady) {
      try {
        const saved = await saveDomDataToLocalDaemon(payload, settings);
        flashToolbarOutcome(true);
        const taskObj = saved.task
          ? { ...saved.task, source: "boost" }
          : { id: `dom_${Date.now()}`, source: "boost", status: "done", title: saved.filename || "capture", files: saved.path ? [saved.path] : [], mode: "image" };
        if (settings.member) galleries.bind(settings.member, taskObj, "boost");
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
    return runStandaloneDownload(payload, tabId, settings);
  }

  // Decide whether to route to Local Boost (`udl-daemon`)
  if (localReady) {
    const rawTargetUrl = isHttpUrl(payload.url) ? payload.url : payload.pageUrl;
    const targetUrl = payload.targetKind === "direct-image" ? upgradeImageUrl(rawTargetUrl) : rawTargetUrl;
    if (isHttpUrl(targetUrl)) {
      // Ordinary video frames are already PNGs above. Image/album requests
      // retain the animation conversion policy for video-backed GIFs.
      const asGif = mode === "image" && !settings.outputFormat;
      let mediaHint = "page";
      if (payload.targetKind === "ugoira") mediaHint = "ugoira";
      else if (payload.targetKind === "direct-image") mediaHint = "image";
      else if (payload.targetKind === "gif-video" && payload.isSingleDirect) mediaHint = "video";
      else if (payload.targetKind === "media-url") mediaHint = mode === "audio" ? "audio" : "video";
      try {
        const res = await sendDirectOrRefresh(settings, {
          url: targetUrl,
          engine: mediaHint === "ugoira" ? "gallery" : payload.streamKind === "hls" ? "ytdlp" : "auto",
          referer: payload.pageUrl || targetUrl,
          title_hint: mediaHint === "page" ? payload.title || "" : "",
          media_hint: mediaHint,
          category: mode,
          quality: settings.quality || payload.quality,
          skipCookies: !!settings.batch,
          audio_only: mode === "audio",
          as_gif: asGif
        }, tabId, payload.pageUrl);
        localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count || 1);
        syncToolbarAnimation("boost");
        startLocalTaskWatcher();
        const plan = res.tasks?.[0]?.engine_plan?.join(" → ") || "auto";
        const kindTag =
          settings.outputFormat ? (settings.outputFormat === "copy" ? "原始音轨" : settings.outputFormat.toUpperCase()) :
          mode === "audio"
            ? "MP3 音频"
            : payload.targetKind === "direct-image"
              ? "单图原图"
              : payload.targetKind === "gif-video" || mediaHint === "ugoira"
                ? "动图 GIF"
                : mode === "image"
                  ? "图集 / GIF"
                  : "视频";
        return {
          ok: true,
          modeUsed: "boost",
          count: res.count || 1, existing: res.tasks?.[0],
          label: `本地加速 · ${kindTag}`,
          detail: `路由 ${plan}`
        };
      } catch (localErr) {
        if (pending || settings.outputFormat || settings.outputDir || settings.modePref === "local" || !isDaemonUnreachableError(localErr)) throw localErr;
        daemonCache.online = false;
      }
    }
  }

  if (settings.modePref === "local") throw new Error("未能识别可提交到本机的媒体链接");

  return runStandaloneDownload(payload, tabId, settings);
}

async function handleBatchAction(payload, tabId) {
  const settings = await getSettings();
  const localReady = await canUseLocalBoost(settings, true);
  const text = (payload.text || "").trim();
  if (!text) throw new Error("请先粘贴至少一条链接或分享文案");
  const mode = payload.mode === "gif" ? "image" : payload.mode || "video";
  const payloadQuality = payload.quality;

  const timestamp = filenames.timestamp();
  if (localReady && !daemonCache.options) {
    const res = await sendToLocalDaemon(settings, {
      text,
      category: mode,
      quality: payload.quality,
      audio_only: mode === "audio",
      as_gif: mode === "image",
      skipCookies: true
    });
    if (res.tasks?.length) {
      const group = galleries.create(tabId, "批量下载", res.tasks.length);
      group.batch = true;
      for (const [i, task] of res.tasks.entries()) {
        const job = batchJob(task.url, i, res.tasks.length);
        const slot = { job };
        group.slots.push(slot);
        galleries.bind({ group, slot }, task, "boost");
      }
    }
    trackSubmittedLocalTasks(res.tasks, tabId);
    localDaemonActiveCount = Math.max(localDaemonActiveCount, res.count || 1);
    syncToolbarAnimation("boost");
    startLocalTaskWatcher();
    return { ok: true, modeUsed: "boost", count: res.count || 0, detail: `已提交 ${res.count || 0} 条到本机队列` };
  }

  // Standalone batch extraction of HTTP(S) URLs
  const urls = localReady ? (await localPost(settings, "parse", { text })).urls :
    [...new Set(text.match(/https?:\/\/[^\s"'<>，。；！）)】]+/gi) || [])];
  if (!urls.length) {
    throw new Error("未在文本中识别到 HTTP(S) 链接（解析裸 BV 号或迅雷链需要本机 udl 后台）");
  }

  function batchJob(url, i, total) {
    const payload = { mode, targetKind: "permalink", url, pageUrl: url, quality: payloadQuality };
    return { ...galleryJob(payload, settings), modePref: localReady ? "local" : "standalone",
      batch: { timestamp, index: i + 1, total } };
  }
  const jobs = urls.map((url, i) => batchJob(url, i, urls.length));
  const row = await galleries.submit(tabId, jobs, true);
  return { ok: row.status !== "failed", error: row.error, modeUsed: localReady ? "boost" : "standalone", count: urls.length,
    detail: row.status === "running" ? "已加入队列，展开批量下载查看进度" : row.message };
}

async function controlTask(settings, { id, source, action }, tabId) {
  if (source === "standalone") {
    const task = standaloneTasks.find(t => t.id === id);
    if (!task || !browserTaskView(task)["can_" + action]) throw new Error("任务状态已变化，请刷新后重试");
    if (action === "retry") {
      const result = await browserRetries.get(task)();
      if (tabId && liveBrowserTask(task)) rememberTaskOrigin(id, tabId);
      return result;
    }
    await chrome.downloads[action](task.downloadId);
    setBrowserPaused(task, action === "pause");
    return { ok: true };
  }

  if (source !== "boost" || settings.modePref === "standalone" || !id) throw new Error("本机任务不可用");
  const path = "/api/tasks/" + encodeURIComponent(id);
  const origin = taskOriginTabs.get(id);
  if (action === "refresh") {
    if (refreshTarget?.id === id && refreshTarget.expires > Date.now()) {
      refreshTarget = null;
      return { ok: true, detail: "已取消换链" };
    }
    const response = await fetchDaemon(settings, path);
    const { task } = await response.json();
    const key = resourceKey(task?.url);
    if (!response.ok || !task?.can_refresh || !key) throw new Error("该任务暂时无法更新链接");
    const targetTab = origin?.tabId || tabId;
    if (!targetTab) throw new Error("请在原网页打开悬浮工具条，展开任务后点「换链接」");
    const file = task.media_hint === "file";
    if (file && !siteSettings(settings, origin?.page, "file").captureFiles) throw new Error("请先在高级设置开启文件接管");
    refreshTarget = { id, key, file, tabId: targetTab, page: origin?.page,
      endpoint: settings.endpoint, expires: Date.now() + 30000 };
    return { ok: true, detail: "请在 30 秒内回到原页面，" + (file ? "点击同一文件的新链接" : "把「视频」重新拖到同一媒体上") };
  }
  const resp = await fetchDaemon(settings, path + "/" + action, { method: "POST" });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) throw Object.assign(new Error(data.error || "任务状态已变化，请刷新后重试"), { status: resp.status });
  if (refreshTarget?.id === id) refreshTarget = null;
  if (action === "resume" || action === "retry") {
    trackSubmittedLocalTasks([data.task], origin?.tabId || tabId, origin);
    startLocalTaskWatcher();
  }
  localDaemonActiveCount = data.active_count || 0;
  syncToolbarAnimation("boost");
  return { ok: true };
}

async function handleTaskAction(msg, sender) {
  const settings = await getSettings();
  stateRevision++;
  if (msg.source === "gallery") {
    if (msg.action === "links") return { ok: true, links: galleries.failedLinks(msg.id) };
    if (msg.action === "retry-local") {
      if (!await canUseLocalBoost(settings, true)) throw new Error("请先切换到自动模式并连接本机");
      const previous = new Set(galleries.groups.get(msg.id)?.slots.filter(slot =>
        slot.status === "failed" && slot.source === "standalone" && slot.job?.payload?.url).map(slot => slot.id));
      const result = await galleries.retry(msg.id, settings);
      standaloneTasks = standaloneTasks.filter(t => !previous.has(t.id));
      saveStandaloneTasks();
      return result;
    }
    if (msg.action === "retry") return galleries.retry(msg.id);
  }
  const tabId = isHttpUrl(sender.tab?.url) ? sender.tab.id : 0;
  if (["pause", "resume", "retry", "refresh", "promote"].includes(msg.action)) {
    return controlTask(settings, msg, tabId);
  }
  if (!["pause-all", "resume-all"].includes(msg.action)) throw new Error("未知任务操作");
  const action = msg.action.split("-")[0];
  const tasks = standaloneTasks.map(browserTaskView);
  if (settings.modePref !== "standalone" && await canUseLocalBoost(settings)) {
    const r = await fetchDaemon(settings, "/api/tasks");
    if (!r.ok) throw new Error("无法读取本机任务列表");
    const { tasks: rows } = await r.json();
    for (const t of rows) tasks.push({ ...t, source: "boost" });
  }
  // Queue order is significant. Stop queued jobs before releasing a running slot.
  let ok = 0, failed = 0;
  tasks.sort((a, b) => Number(b.status === "queued") - Number(a.status === "queued"));
  for (const { id, source, ...task } of tasks) {
    if (!task["can_" + action]) continue;
    try { await controlTask(settings, { id, source, action }, tabId); ok++; }
    catch { failed++; }
  }
  if (!ok) throw new Error("没有可操作的任务，请刷新任务列表");
  return { ok: true, detail: "已处理 " + ok + " 个任务" + (failed ? "，未处理 " + failed + " 个" : "") };
}

// ---------------------------------------------------------------------------
// Toolbar Icon Click & Shortcut -> Toggle In-Page 3-Button Drag Dock
// ---------------------------------------------------------------------------

async function readAppearance() {
  // Opening the UI must not wait for a daemon probe or download reconciliation.
  const { theme, dockPos } = await chrome.storage.local.get({
    theme: DEFAULT_SETTINGS.theme, dockPos: DEFAULT_SETTINGS.dockPos
  });
  return { theme: ["dark", "light", "auto"].includes(theme) ? theme : "auto", dockPos };
}

async function openPanel(appearance) {
  const { theme } = appearance || await readAppearance().catch(() => ({}));
  return chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") + (theme ? "#" + theme : "") });
}

async function toggleDockOnTab(tab) {
  let activeTab = tab;
  if (!activeTab?.id) {
    const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = queried;
  }
  const tabId = activeTab?.id;
  const url = activeTab?.url || "";
  const appearance = await readAppearance().catch(() => ({}));
  if (!tabId || !/^https?:\/\//i.test(url)) {
    // Restricted browser page (chrome://, edge://, New Tab, Web Store) -> open full manager tab
    await openPanel(appearance);
    return;
  }

  const toggle = { type: "UNIDL_TOGGLE_DOCK", ...appearance };
  try {
    const resp = await chrome.tabs.sendMessage(tabId, toggle);
    if (resp?.ok) return;
    throw new Error(resp?.error || "no valid response from dock");
  } catch {
    // Reuse the manifest order on pre-install tabs without adding file click listeners.
    try {
      const dock = chrome.runtime.getManifest().content_scripts.find(entry => entry.js?.includes("dock.js"));
      await chrome.scripting.executeScript({ target: { tabId }, files: dock.js });
      const resp2 = await chrome.tabs.sendMessage(tabId, toggle);
      if (resp2?.ok) return;
      throw new Error(resp2?.error || "dock mount failed after inject");
    } catch (err) {
      console.warn("[uni-dl] falling back to panel.html:", err);
      await openPanel(appearance);
    }
  }
}

// ---------------------------------------------------------------------------
// Unified Message Router (dock.js + panel.html)
// ---------------------------------------------------------------------------

function respondToDownload(request, sendResponse) {
  request.then(sendResponse).catch((err) => {
    const canceled = err.name === "AbortError";
    if (!canceled) flashToolbarOutcome(false);
    sendResponse({ ok: false, canceled, error: err.message || "下载失败" });
  });
  return true;
}

async function writeRule(host, rule) {
  if (!host || hostOf("https://" + host) !== host || ["constructor", "__proto__", "prototype"].includes(host)) {
    throw new Error("请输入完整域名，如 www.bilibili.com");
  }
  const next = { ...siteRules };
  if (rule) next[host] = validateRule(rule);
  else delete next[host];
  await chrome.storage.local.set({ siteRules: next });
  applyRules(next);
  return { ok: true, rules: next };
}

async function extraAction(msg) {
  const settings = await getSettings();
  if (msg.type === "UNIDL_SITE_RULE") return writeRule(msg.host, msg.rule);
  if (msg.type === "UNIDL_OPTIONS") {
    const p = msg.payload;
    const prefs = siteSettings(settings, p.pageUrl || p.url, p.mode);
    const connected = await canUseLocalBoost(prefs, true);
    if (msg.directory) {
      return { ok: true, directory: connected ? {
        initial: prefs.outputDir || daemonCache[p.mode + "Dir"] || daemonCache.downloadDir || "",
        endpoint: settings.endpoint, canBrowse: !!daemonCache.directoryPicker
      } : null };
    }
    const local = connected && daemonCache.options;
    if (!msg.probe || !local) return { ok: true, local: !!local, host: prefs.host,
      quality: prefs.quality, format: local ? prefs.outputFormat : "" };
    const url = p.url || p.pageUrl;
    const cookies = prefs.sendCookies && endpointPolicy(settings.endpoint, settings.token).loopback
      ? await collectCookies(url, p.pageUrl) : [];
    return localPost(settings, "formats", { url, cookies, referer: p.pageUrl, user_agent: globalThis.navigator?.userAgent }, 17000);
  }
  if (msg.type === "UNIDL_PREVIEW") {
    if (settings.modePref === "standalone" || !daemonCache.options) return { ok: true };
    return localPost(settings, "preview", { task_id: msg.id });
  }
  const local = await canUseLocalBoost(settings) && daemonCache.options;
  const lookup = local ? query => localPost(settings, "history", query, 15000) : null;
  if (msg.remove?.length) {
    const ids = new Set(msg.remove);
    if (lookup) await lookup({ remove: msg.remove.filter(id => !id.startsWith("ext_")) });
    standaloneTasks = standaloneTasks.filter(t => !ids.has(t.id) || liveBrowserTask(t));
    saveStandaloneTasks();
    stateRevision++;
  }
  return { ok: true, tasks: await libraryQuery(standaloneTasks.map(browserTaskView), lookup, settings.historyLimit) };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || msg.target === "unidl-offscreen") return false;
  const tabId = msg.tabId || sender.tab?.id || 0;

  if (["UNIDL_HISTORY", "UNIDL_PREVIEW", "UNIDL_OPTIONS", "UNIDL_SITE_RULE"].includes(msg.type)) {
    return respondToDownload(extraAction(msg), sendResponse);
  }

  if (msg.type === "UNIDL_OPEN_UPDATE") {
    const url = msg.action === "manage" ? EXTENSIONS_PAGE : RELEASE_PAGE;
    (async () => {
      try {
        await chrome.tabs.create({ url });
        sendResponse({ ok: true });
      } catch {
        sendResponse({ ok: false, error: "请在地址栏打开 " + url });
      }
    })();
    return true;
  }

  if (msg.type === "UNIDL_DISMISS_UPDATE") {
    if (msg.key && msg.key === updateNoticeKey) {
      dismissedUpdate = msg.key;
      chrome.storage.local.set({ dismissedUpdate }).catch(() => {});
      renderUpdateBadge();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "UNIDL_GET_STATE") {
    (async () => {
      const settings = await getSettings();
      const daemon = await probeLocalDaemon(Boolean(msg.force && (settings.modePref !== "standalone" || msg.detect)), settings);
      let localReady = settings.modePref !== "standalone" && daemon.online && !daemon.needsToken;
      let localTasks = [];
      let activeCount = 0;

      await reconcileOnce(stateRevision, msg.passive);
      if (localReady) {
        try {
          const { response: r, data: td } = await fetchLocalTasks(settings, msg.passive && !msg.force);
          if (r.ok) {
            observeLocalTasks(td, settings);
            // Python time.time() is in seconds. Persisted browser rows use Date.now().
            localTasks = (td.tasks || []).map((t) => ({ ...t, source: "boost", created_at: (t.created_at || 0) * 1000 }));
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
              if (localTasks.some(t => t.can_refresh && watchedLocalTaskIds.has(t.id))) startLocalTaskWatcher();
              syncToolbarAnimation();
            }
          } else if (r.status === 401 || r.status === 403) {
            localReady = false;
            daemon.needsToken = true;
            daemon.error = "服务鉴权失败，请检查 Token";
            localDaemonActiveCount = 0;
            syncToolbarAnimation();
          }
        } catch {
          // Ignore transient poll failure
        }
      } else {
        localDaemonActiveCount = 0;
        syncToolbarAnimation();
      }

      const extActive = standaloneTasks.filter((t) => t.status === "running").length;
      const rank = t => ({ running: 3, pausing: 3, queued: 2, paused: 1 })[t.status] || 0;
      if (refreshTarget?.expires < Date.now()) refreshTarget = null;
      for (const t of localTasks) {
        if (t.can_refresh && refreshTarget?.id === t.id && refreshTarget.endpoint === settings.endpoint) {
          t.refresh_pending = true;
        }
      }
      const mergedTasks = galleries.rows([...standaloneTasks.map(browserTaskView), ...localTasks]);
      const live = mergedTasks.filter(rank).length;
      mergedTasks.sort((a, b) => rank(b) - rank(a) ||
        (a.status === "queued" ? 0 : (b.created_at || 0) - (a.created_at || 0)));

      const senderIsWeb = Boolean(sender.tab?.url && /^https?:\/\//i.test(sender.tab.url));
      const streamTabId = senderIsWeb ? tabId : (tabId && tabStreams.has(tabId) ? tabId : lastActiveWebTabId);
      const sniffedStreams = streamTabId ? (tabStreams.get(streamTabId) || []).slice(0, 20) : [];
      const meta = streamTabId ? tabMeta.get(streamTabId) || null : null;

      let connectionError = settings.modePref === "standalone" ? "" : daemon.error;
      if (!connectionError && settings.modePref === "local" && !localReady) {
        connectionError = daemon.needsToken ? "请填写服务 Token" : "仅本机加速 · 服务未连接";
      }
      // Only the packaged manifest is needed synchronously. Network checks must
      // never hold up opening the dock or a drag operation.
      await checkManifest(Boolean(msg.force));
      checkRelease(daemon);
      const notice = publishUpdateNotice(daemon);
      if (notice) {
        notice.dismissed = notice.key === dismissedUpdate;
        if (senderIsWeb && sender.tab.active !== false && !notice.dismissed && notice.key !== announcedUpdate &&
            !activeCount && !extActive && !getTotalActiveDownloads()) {
          notice.announce = true;
          announcedUpdate = notice.key;
          chrome.storage.local.set({ announcedUpdate }).catch(() => {});
        }
      }
      sendResponse({
        ok: true,
        extVersion: EXT_VERSION,
        engineMode: connectionError ? "unavailable" : localReady ? "boost" : "standalone",
        connectionError,
        daemon,
        versionMismatch: notice?.kind === "available" ? null : notice,
        remoteUpdate: notice?.kind === "available" ? notice : null,
        settings: senderIsWeb ? { ...settings, token: "", siteRules: undefined } : settings,
        sniffedTabId: streamTabId || 0,
        sniffedTabTitle: meta?.title || "",
        sniffedTabUrl: meta?.url || "",
        sniffedCount: sniffedStreams.length,
        sniffedStreams,
        activeCount: activeCount + extActive,
        tasks: mergedTasks.slice(0, Math.max(25, live)).map(({ blobUrl, ...task }) => task)
      });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_TASK_ACTION") {
    handleTaskAction(msg, sender).then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_FILE_CLICK") {
    captureFile(msg, sender).then(sendResponse).catch(err => sendResponse({ ok: !!err.uncertain }));
    return true;
  }

  if (msg.type === "UNIDL_TWEET_KIND") {
    resolveTweetVideo(msg.url, msg.twitterMediaIndex)
      .then(media => sendResponse({ ok: true, ...media }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_DROP_DOWNLOAD") {
    return respondToDownload(handleDropAction(msg.payload || {}, tabId), sendResponse);
  }

  if (msg.type === "UNIDL_DOWNLOAD_SNIFFED") {
    const stream = msg.stream || {};
    const currentUrl = tabMeta.get(msg.tabId || tabId)?.url || msg.pageUrl;
    if (stream.topUrl && currentUrl && stream.topUrl !== currentUrl) {
      sendResponse({ ok: false, error: "页面已切换，请在当前页面重新选择媒体" });
      return false;
    }
    const classified = classifyStream(stream.url, stream.mime);
    const streamKind = stream.kind || classified?.kind;
    const mode = msg.mode || (streamKind === "audio" ? "audio" : streamKind === "gif" ? "image" : "video");
    const pageUrl = isHttpUrl(stream.referer) ? stream.referer : msg.pageUrl || "";
    const payload = {
      mode,
      targetKind: streamKind === "gif" ? "direct-image" : "media-url",
      streamKind,
      streamExt: stream.ext || classified?.ext,
      mime: stream.mime,
      url: stream.url || "",
      pageUrl,
      title: msg.title || "", forceDownload: !!msg.forceDownload
    };
    return respondToDownload(handleDropAction(payload, msg.tabId || tabId), sendResponse);
  }

  if (msg.type === "UNIDL_CLEAR_SNIFFED") {
    const targetTabId = msg.tabId || (sender.tab?.url && /^https?:\/\//i.test(sender.tab.url) ? tabId : lastActiveWebTabId);
    if (targetTabId) clearTabStreams(targetTabId);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "UNIDL_BATCH") {
    return respondToDownload(handleBatchAction(msg.payload || {}, tabId), sendResponse);
  }

  if (msg.type === "UNIDL_SAVE_SETTINGS") {
    (async () => {
      const patch = msg.settings || {};
      if ("filenameTemplate" in patch) {
        const error = filenames.validate(patch.filenameTemplate);
        if (error) throw new Error(error);
        patch.filenameTemplate = patch.filenameTemplate.trim();
      }
      if ("endpoint" in patch || "token" in patch) {
        const next = { ...(await getSettings()), ...patch };
        const { error } = endpointPolicy(next.endpoint.trim(), next.token.trim());
        if (error) throw new Error(error);
      }
      if (patch.historyLimit != null && ![30, 100, 200].includes(patch.historyLimit)) throw new Error("无效的历史条数");
      await chrome.storage.local.set(patch);
      if (patch.historyLimit) { historyLimit = patch.historyLimit; saveStandaloneTasks(); }
      const settings = await getSettings();
      const daemon = await probeLocalDaemon(settings.modePref !== "standalone", settings);
      if (!settings.silentBrowserDownload) {
        try {
          chrome.downloads?.setUiOptions?.({ enabled: true })?.catch?.(() => {});
        } catch {
          // Ignore
        }
      }
      sendResponse({ ok: true, daemon, settings: { ...settings, token: "" } });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_SAVE_LOCAL_DIRS") {
    (async () => {
      const settings = await getSettings();
      const resp = await fetchDaemon(settings, "/api/config", {
        method: "POST",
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
      if (msg.action) {
        if (settings.endpoint !== msg.endpoint) throw new Error("本机服务地址已更改");
        const { action, id, category, initial } = msg;
        return localPost(settings, "pick-dir", { action, id, category, initial }, 4500);
      }
      return localPost(settings, "pick-dir", { category: msg.category || "" }, 125000);
    })().then(sendResponse, err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_OPEN_DIR") {
    (async () => {
      const settings = await getSettings();
      const category = msg.category || "";
      if (await canUseLocalBoost(settings)) {
        const r = await fetchDaemon(settings, "/api/open-dir", {
          method: "POST",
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
    stateRevision++;
    (async () => {
      const settings = await getSettings();
      standaloneTasks = standaloneTasks.filter(t => t.status !== "done");
      galleries.clear(0, true);
      saveStandaloneTasks();
      const daemon = await probeLocalDaemon(false, settings);
      if (settings.modePref !== "standalone" && daemon.online && !daemon.needsToken) {
        if (!daemon.options) throw new Error("请升级本机服务后再清理，旧版会同时删除失败项");
        await localPost(settings, "history", { clear_done: true });
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "UNIDL_CANCEL_TASK") {
    stateRevision++;
    (async () => {
      const { id, source } = msg;
      if (source === "standalone") {
        await cancelStandaloneTask(id);
      } else {
        const settings = await getSettings();
        const resp = await fetchDaemon(settings, `/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) throw new Error(data.error || "未取消任务，请确认任务仍在运行");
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
      const resp = await fetchDaemon(settings, "/api/reveal-file", {
        method: "POST",
        body: JSON.stringify({ task_id: id || "", path: filePath || "" })
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 404 && /Unknown endpoint/i.test(data.error || "")) {
        // Graceful fallback for older local daemons (< v0.4.3) that haven't been restarted yet
        const r2 = await fetchDaemon(settings, "/api/open-dir", {
          method: "POST",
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
    openPanel().then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  return false;
});
