const DEFAULT_SETTINGS = {
  endpoint: "http://127.0.0.1:17890",
  token: "",
  sendCookies: true
};

const ROOT_MENU_ID = "unidl-root";

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    endpoint: (stored.endpoint || DEFAULT_SETTINGS.endpoint).replace(/\/+$/, ""),
    token: (stored.token || "").trim(),
    sendCookies: stored.sendCookies !== false
  };
}

let menuInitPromise = null;

function createMenus() {
  if (menuInitPromise) return menuInitPromise;
  menuInitPromise = new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: ROOT_MENU_ID,
        title: "uni-dl 快捷下载",
        contexts: ["page", "link", "image", "video", "audio", "selection"]
      });

      const items = [
        {
          id: "unidl-auto",
          title: "下载视频 / 图集（最高画质）",
          contexts: ["page", "video"]
        },
        {
          id: "unidl-link",
          title: "下载此链接媒体",
          contexts: ["link"]
        },
        {
          id: "unidl-image",
          title: "下载此图片 / 动图（原图）",
          contexts: ["image"]
        },
        {
          id: "unidl-image-pierce",
          title: "下载指针下的图片（穿透遮罩）",
          contexts: ["page", "link"]
        },
        {
          id: "unidl-audio",
          title: "仅提取音频 (MP3)",
          contexts: ["page", "link", "video", "audio"]
        },
        {
          id: "unidl-gif",
          title: "下载并转为 GIF 动图",
          contexts: ["page", "link", "video", "image"]
        },
        {
          id: "unidl-sep-1",
          type: "separator",
          contexts: ["page", "link", "video"]
        },
        {
          id: "unidl-q1080",
          title: "下载视频 · 1080p",
          contexts: ["page", "link", "video"]
        },
        {
          id: "unidl-q720",
          title: "下载视频 · 720p",
          contexts: ["page", "link", "video"]
        },
        {
          id: "unidl-selection",
          title: "批量下载选中文本里的链接",
          contexts: ["selection"]
        },
        {
          id: "unidl-sep-2",
          type: "separator",
          contexts: ["page"]
        },
        {
          id: "unidl-dom-media",
          title: "提取当前页内所有大图 / 视频元素",
          contexts: ["page"]
        },
        {
          id: "unidl-open-dir",
          title: "打开本机下载文件夹",
          contexts: ["page", "link", "image", "video", "audio"]
        }
      ];

      for (const cfg of items) {
        chrome.contextMenus.create({ parentId: ROOT_MENU_ID, ...cfg });
      }
      menuInitPromise = null;
      resolve();
    });
  });
  return menuInitPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  createMenus();
});
chrome.runtime.onStartup.addListener(() => {
  createMenus();
});

async function collectCookies(targetUrl, pageUrl) {
  const urls = new Set();
  if (targetUrl && /^https?:\/\//i.test(targetUrl)) urls.add(targetUrl);
  if (pageUrl && /^https?:\/\//i.test(pageUrl)) urls.add(pageUrl);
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

function flashBadge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => {
    chrome.action.setBadgeText({ text: "" });
  }, 3500);
}

async function showPageToast(tabId, title, detail, isError = false) {
  if (!tabId) {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message: detail
    });
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      args: [title, detail, isError],
      func: (t, d, err) => {
        const hostId = "__unidl_toast_host__";
        const prev = document.getElementById(hostId);
        if (prev) prev.remove();

        const host = document.createElement("div");
        host.id = hostId;
        host.style.cssText =
          "position:fixed;right:20px;bottom:20px;z-index:2147483647;pointer-events:none;";
        const shadow = host.attachShadow({ mode: "closed" });
        const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        const bg = dark ? "#14171c" : "#ffffff";
        const fg = dark ? "#f3f5f8" : "#111318";
        const sub = dark ? "#98a2b3" : "#5c667a";
        const border = dark ? "#272d38" : "#e3e7ef";
        const dot = err ? "#ef4444" : "#10b981";

        shadow.innerHTML = `
          <style>
            .card {
              pointer-events: auto;
              display: flex;
              align-items: flex-start;
              gap: 10px;
              min-width: 240px;
              max-width: 340px;
              padding: 11px 14px;
              background: ${bg};
              color: ${fg};
              border: 1px solid ${border};
              border-radius: 10px;
              box-shadow: 0 10px 28px rgba(0,0,0,${dark ? "0.42" : "0.12"});
              font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Microsoft YaHei", sans-serif;
              opacity: 0;
              transform: translateY(8px);
              transition: opacity .18s ease, transform .18s ease;
            }
            .card.show { opacity: 1; transform: translateY(0); }
            .dot {
              width: 8px; height: 8px; border-radius: 50%;
              background: ${dot}; margin-top: 5px; flex-shrink: 0;
            }
            .body { min-width: 0; flex: 1; }
            .title { font-weight: 600; font-size: 13px; letter-spacing: -0.01em; }
            .detail {
              margin-top: 2px; font-size: 11.5px; color: ${sub};
              white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            }
          </style>
          <div class="card" id="c">
            <span class="dot"></span>
            <div class="body">
              <div class="title"></div>
              <div class="detail"></div>
            </div>
          </div>
        `;
        shadow.querySelector(".title").textContent = t;
        shadow.querySelector(".detail").textContent = d;
        document.documentElement.appendChild(host);
        requestAnimationFrame(() => shadow.getElementById("c")?.classList.add("show"));
        setTimeout(() => {
          shadow.getElementById("c")?.classList.remove("show");
          setTimeout(() => host.remove(), 220);
        }, 3200);
      }
    });
  } catch {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message: detail
    });
  }
}

async function sendToLocalServer(payload) {
  const settings = await getSettings();
  if (!settings.token) {
    throw new Error("请先在插件设置中填入 `udl token` 显示的 Token");
  }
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
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${settings.token}`
    },
    body: JSON.stringify(body)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `本地服务返回 HTTP ${resp.status}`);
  }
  return data;
}

async function openDownloadDir() {
  const settings = await getSettings();
  const resp = await fetch(`${settings.endpoint}/api/open-dir`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${settings.token}` }
  });
  if (!resp.ok) {
    throw new Error("无法打开目录，请确认后台服务已运行且 Token 正确");
  }
}

async function collectDomMediaUrls(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const urls = new Set();
      document.querySelectorAll("video, video source, audio, audio source").forEach((el) => {
        const src = el.currentSrc || el.src || el.getAttribute("src") || "";
        if (/^https?:\/\//i.test(src)) urls.add(src);
      });
      document.querySelectorAll("img").forEach((img) => {
        const src = img.currentSrc || img.src || "";
        if (!/^https?:\/\//i.test(src)) return;
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (w >= 320 && h >= 240) urls.add(src);
      });
      return Array.from(urls).slice(0, 40);
    }
  });
  return results?.[0]?.result || [];
}

function isHttpUrl(u) {
  return typeof u === "string" && /^https?:\/\//i.test(u.trim());
}

function firstHttpUrl(...candidates) {
  for (const c of candidates) {
    if (isHttpUrl(c)) return c.trim();
  }
  return "";
}

async function resolveContextTarget(tabId, frameId, intent) {
  if (!tabId) return null;
  try {
    const opts = typeof frameId === "number" ? { frameId } : undefined;
    const resp = await chrome.tabs.sendMessage(tabId, { type: "UNIDL_RESOLVE_CONTEXT", intent }, opts);
    if (resp?.ok && isHttpUrl(resp.url)) {
      return resp;
    }
  } catch {
    // Content script might not be injected yet on tabs opened before reload: inject it for next clicks
    chrome.scripting.executeScript({ target: { tabId }, files: ["context_tracker.js"] }).catch(() => {});
    if (typeof frameId === "number" && frameId !== 0) {
      try {
        const resp = await chrome.tabs.sendMessage(tabId, { type: "UNIDL_RESOLVE_CONTEXT", intent }, { frameId: 0 });
        if (resp?.ok && isHttpUrl(resp.url)) {
          return resp;
        }
      } catch {
        // Ignore
      }
    }
  }
  return null;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const tabId = tab?.id || 0;
  const pageUrl = firstHttpUrl(tab?.url, info.pageUrl);
  const frameUrl = firstHttpUrl(info.frameUrl);
  const titleHint = tab?.title || "";
  const id = info.menuItemId;

  try {
    if (id === "unidl-open-dir") {
      await openDownloadDir();
      await showPageToast(tabId, "已打开下载目录", "可在 uni-dl 设置中修改默认目录");
      return;
    }

    if (id === "unidl-selection") {
      const text = (info.selectionText || "").trim();
      if (!text) throw new Error("未选中任何文本");
      const res = await sendToLocalServer({ text, referer: pageUrl, skipCookies: true });
      flashBadge(`+${res.count}`, "#2563eb");
      await showPageToast(tabId, `已批量加入 ${res.count} 条下载任务`, text.slice(0, 72));
      return;
    }

    if (id === "unidl-dom-media") {
      const mediaUrls = await collectDomMediaUrls(tabId);
      if (!mediaUrls.length) {
        throw new Error("当前页面 DOM 中未找到直链大图或视频，可改用「下载视频 / 图集」");
      }
      const res = await sendToLocalServer({
        urls: mediaUrls,
        referer: pageUrl
      });
      flashBadge(`+${res.count}`, "#2563eb");
      await showPageToast(tabId, `已提取 ${res.count} 个页面媒体`, "正在通过 uni-dl 后台队列下载");
      return;
    }

    let targetUrl = "";
    let mediaHint = "page";
    let audioOnly = false;
    let asGif = false;
    let quality = "best";
    let label = "视频 / 图集";

    const httpLink = firstHttpUrl(info.linkUrl);
    const httpSrc = firstHttpUrl(info.srcUrl);

    if (id === "unidl-image" || id === "unidl-image-pierce") {
      label = "原图 / 动图";
      if (httpSrc) {
        targetUrl = httpSrc;
        mediaHint = "image";
      } else {
        const resolved = await resolveContextTarget(tabId, info.frameId, "image");
        if (resolved) {
          targetUrl = resolved.url;
          mediaHint = resolved.mediaHint || "image";
        } else if (httpLink) {
          targetUrl = httpLink;
          mediaHint = "page";
        } else {
          targetUrl = pageUrl;
          mediaHint = "page";
        }
      }
    } else if (id === "unidl-link") {
      label = "链接媒体";
      targetUrl = httpLink;
      if (!targetUrl) {
        const resolved = await resolveContextTarget(tabId, info.frameId, "auto");
        targetUrl = resolved?.url || pageUrl;
        mediaHint = resolved?.mediaHint || "page";
      }
    } else {
      // Video / Audio / GIF / Quality / Auto: never pass blob:/data:/javascript: URLs!
      if (id === "unidl-audio") {
        audioOnly = true;
        label = "仅音频 MP3";
      } else if (id === "unidl-gif") {
        asGif = true;
        label = "转 GIF 动图";
      } else if (id === "unidl-q1080") {
        quality = "1080";
        label = "视频 1080p";
      } else if (id === "unidl-q720") {
        quality = "720";
        label = "视频 720p";
      }

      if (httpLink) {
        targetUrl = httpLink;
        mediaHint = "page";
      } else {
        // Ask page tracker to resolve exact feed card permalink (X/Douyin/Bili/YT/XHS...) or underlying HTTP media
        const resolved = await resolveContextTarget(tabId, info.frameId, "video");
        if (resolved) {
          targetUrl = resolved.url;
          mediaHint = resolved.mediaHint || "page";
        } else if (httpSrc && (!pageUrl || !/\/(?:watch|video|note|status|explore|short-video|reel|p)\b/i.test(pageUrl))) {
          targetUrl = httpSrc;
          mediaHint = info.mediaType === "audio" ? "audio" : "video";
        } else {
          targetUrl = firstHttpUrl(pageUrl, frameUrl, httpSrc);
          mediaHint = "page";
        }
      }
    }

    if (!isHttpUrl(targetUrl)) {
      throw new Error("未能从当前位置识别到有效的 HTTP(S) 链接（如在扩展页或本地页面上无法下载）");
    }

    const res = await sendToLocalServer({
      url: targetUrl,
      referer: pageUrl || targetUrl,
      title_hint: mediaHint === "page" ? titleHint : "",
      media_hint: mediaHint,
      quality,
      audio_only: audioOnly,
      as_gif: asGif
    });

    const plan = res.tasks?.[0]?.engine_plan?.join(" → ") || "auto";
    flashBadge("+1", "#2563eb");
    await showPageToast(tabId, `已加入队列 · ${label}`, `路由 ${plan} · ${targetUrl}`);
  } catch (err) {
    flashBadge("!", "#ef4444");
    await showPageToast(tabId, "uni-dl 发送失败", err.message || "请确认后台服务已运行", true);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "UNIDL_SUBMIT") {
    sendToLocalServer(msg.payload)
      .then((data) => {
        flashBadge(`+${data.count || 1}`, "#2563eb");
        sendResponse({ ok: true, data });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  return false;
});
