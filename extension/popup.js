const DEFAULT_SETTINGS = {
  endpoint: "http://127.0.0.1:17890",
  token: "",
  sendCookies: true,
  theme: "auto"
};

let currentTab = null;
let selectedMode = "auto";
let pollTimer = null;

const $ = (id) => document.getElementById(id);

async function getSettings() {
  const s = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    endpoint: (s.endpoint || DEFAULT_SETTINGS.endpoint).replace(/\/+$/, ""),
    token: (s.token || "").trim(),
    sendCookies: s.sendCookies !== false,
    theme: s.theme || "auto"
  };
}

function applyTheme(pref) {
  const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = pref === "auto" ? (sysDark ? "dark" : "light") : pref;
  document.documentElement.dataset.theme = resolved;
  const icon = $("icon-theme");
  if (icon) {
    icon.innerHTML = resolved === "dark"
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>'
      : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
  }
}

function showFeedback(text, kind = "ok") {
  const el = $("feedback");
  el.textContent = text;
  el.className = `feedback ${kind}`;
}

function setStatus(online, label) {
  $("status-pill").className = `status-pill ${online ? "online" : "offline"}`;
  $("status-text").textContent = label;
}

async function apiFetch(path, options = {}) {
  const s = await getSettings();
  const headers = { ...(options.headers || {}) };
  if (s.token) {
    headers["Authorization"] = `Bearer ${s.token}`;
  }
  return fetch(`${s.endpoint}${path}`, { ...options, headers });
}

function updateModeControls() {
  const isAudio = selectedMode === "audio";
  $("select-quality").disabled = isAudio;
  const labels = {
    auto: "下载当前页面",
    audio: "提取当前页音频 (MP3)",
    gif: "下载并转为 GIF"
  };
  $("cta-label").textContent = labels[selectedMode] || labels.auto;
  updateRoutePreview();
}

async function updateRoutePreview() {
  const chip = $("route-preview");
  if (!currentTab?.url || !/^https?:\/\//i.test(currentTab.url)) {
    chip.classList.add("hidden");
    return;
  }
  try {
    const resp = await apiFetch("/api/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: currentTab.url,
        quality: $("select-quality").value,
        audio_only: selectedMode === "audio",
        as_gif: selectedMode === "gif"
      })
    });
    if (!resp.ok) {
      chip.classList.add("hidden");
      return;
    }
    const data = await resp.json();
    if (data.ok && Array.isArray(data.engine_plan) && data.engine_plan.length) {
      chip.textContent = data.engine_plan.join(" → ");
      chip.classList.remove("hidden");
    }
  } catch {
    chip.classList.add("hidden");
  }
}

async function checkHealthAndTasks() {
  const s = await getSettings();
  try {
    const hr = await fetch(`${s.endpoint}/api/health`);
    if (!hr.ok) throw new Error("unreachable");
    const hd = await hr.json();
    if (!s.token) {
      setStatus(true, "需填 Token");
      $("settings-panel").classList.remove("hidden");
      $("btn-toggle-settings").classList.add("active");
      return;
    }
    const tr = await apiFetch("/api/tasks");
    if (tr.status === 401) {
      setStatus(false, "Token 无效");
      $("settings-panel").classList.remove("hidden");
      $("btn-toggle-settings").classList.add("active");
      return;
    }
    const td = await tr.json();
    const active = td.active_count || 0;
    setStatus(true, active > 0 ? `下载中 ${active}` : `已连接 v${hd.version || ""}`);
    const badge = $("active-badge");
    if (active > 0) {
      badge.textContent = String(active);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
    renderTasks(td.tasks || []);
  } catch {
    setStatus(false, "服务未启动");
  }
}

function renderTasks(tasks) {
  const box = $("task-list");
  if (!tasks.length) {
    box.innerHTML = '<div class="empty-state">暂无下载任务 · 右键网页也可直接唤起</div>';
    return;
  }
  const statusMap = {
    queued: "排队中",
    running: "下载中",
    done: "已完成",
    failed: "失败",
    canceled: "已取消"
  };

  box.innerHTML = "";
  for (const t of tasks.slice(0, 20)) {
    const card = document.createElement("div");
    card.className = "task-card";

    const top = document.createElement("div");
    top.className = "task-top";

    const title = document.createElement("div");
    title.className = "task-title";
    title.textContent = t.title || t.url;
    title.title = t.url;

    const badge = document.createElement("span");
    badge.className = `task-badge ${t.status}`;
    const pct = t.status === "running" && typeof t.progress === "number" ? ` ${t.progress.toFixed(0)}%` : "";
    badge.textContent = (statusMap[t.status] || t.status) + pct;

    top.appendChild(title);
    top.appendChild(badge);

    if (t.status === "queued" || t.status === "running") {
      const cancelBtn = document.createElement("button");
      cancelBtn.className = "task-cancel";
      cancelBtn.title = "取消任务";
      cancelBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      cancelBtn.onclick = async () => {
        await apiFetch(`/api/tasks/${t.id}/cancel`, { method: "POST" });
        checkHealthAndTasks();
      };
      top.appendChild(cancelBtn);
    }

    const sub = document.createElement("div");
    sub.className = "task-sub";

    const eng = document.createElement("span");
    eng.className = "eng-tag";
    const modeSuffix = t.audio_only ? " · MP3" : t.as_gif ? " · GIF" : "";
    eng.textContent = (t.engine_used || (t.engine_plan ? t.engine_plan[0] : "auto")) + modeSuffix;

    const msg = document.createElement("span");
    msg.className = `task-msg ${t.status === "failed" ? "err" : ""}`;
    msg.textContent = t.status === "failed" ? (t.error || "下载失败") : (t.message || "");
    msg.title = msg.textContent;

    sub.appendChild(eng);
    sub.appendChild(msg);
    card.appendChild(top);
    card.appendChild(sub);

    if (t.status === "running") {
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      const widthPct = typeof t.progress === "number" ? Math.max(4, Math.min(100, t.progress)) : 28;
      fill.style.width = `${widthPct}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    box.appendChild(card);
  }
}

async function submitPayload(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "UNIDL_SUBMIT", payload }, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: "无响应" });
      }
    });
  });
}

function countLinksInText(text) {
  const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  const bvs = text.match(/\bBV1[0-9A-Za-z]{9}\b/g) || [];
  return new Set([...urls, ...bvs]).size;
}

async function init() {
  const s = await getSettings();
  applyTheme(s.theme);
  $("input-endpoint").value = s.endpoint;
  $("input-token").value = s.token;
  $("input-cookies").checked = s.sendCookies;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  $("tab-title").textContent = tab?.title || "无法读取当前页面";
  if (tab?.favIconUrl && /^https?:\/\//i.test(tab.favIconUrl)) {
    $("tab-favicon").src = tab.favIconUrl;
    $("tab-favicon").classList.remove("hidden");
  }
  try {
    $("tab-domain").textContent = tab?.url ? new URL(tab.url).hostname : "-";
  } catch {
    $("tab-domain").textContent = "-";
  }

  $("mode-group").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-mode]");
    if (!btn) return;
    selectedMode = btn.dataset.mode;
    document.querySelectorAll("#mode-group .seg").forEach((b) => b.classList.toggle("active", b === btn));
    updateModeControls();
  });

  $("select-quality").addEventListener("change", updateRoutePreview);

  $("btn-theme").onclick = async () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(cur);
    await chrome.storage.local.set({ theme: cur });
  };

  $("btn-toggle-settings").onclick = () => {
    const hidden = $("settings-panel").classList.toggle("hidden");
    $("btn-toggle-settings").classList.toggle("active", !hidden);
  };

  $("btn-save-settings").onclick = async () => {
    await chrome.storage.local.set({
      endpoint: $("input-endpoint").value.trim() || DEFAULT_SETTINGS.endpoint,
      token: $("input-token").value.trim(),
      sendCookies: $("input-cookies").checked
    });
    $("settings-panel").classList.add("hidden");
    $("btn-toggle-settings").classList.remove("active");
    showFeedback("设置已保存，正在测试连接...", "ok");
    await checkHealthAndTasks();
    await updateRoutePreview();
  };

  $("btn-open-dir").onclick = async () => {
    try {
      const r = await apiFetch("/api/open-dir", { method: "POST" });
      if (!r.ok) throw new Error("打开失败，请确认后台服务已运行且 Token 正确");
    } catch (e) {
      showFeedback(e.message, "err");
    }
  };

  $("btn-clear-done").onclick = async () => {
    await apiFetch("/api/tasks/clear", { method: "POST" }).catch(() => {});
    checkHealthAndTasks();
  };

  $("batch-input").addEventListener("input", () => {
    const n = countLinksInText($("batch-input").value);
    const pill = $("batch-count");
    if (n > 0) {
      pill.textContent = `${n} 条`;
      pill.classList.remove("hidden");
    } else {
      pill.classList.add("hidden");
    }
  });

  $("btn-download-tab").onclick = async () => {
    if (!currentTab?.url || !/^https?:\/\//i.test(currentTab.url)) {
      showFeedback("当前标签页不是可下载的 HTTP(S) 网页", "err");
      return;
    }
    showFeedback("正在发送到本机 uni-dl...", "ok");
    const res = await submitPayload({
      url: currentTab.url,
      referer: currentTab.url,
      title_hint: currentTab.title || "",
      media_hint: "page",
      quality: $("select-quality").value,
      audio_only: selectedMode === "audio",
      as_gif: selectedMode === "gif"
    });
    if (res.ok) {
      const plan = res.data?.tasks?.[0]?.engine_plan?.join(" → ") || "auto";
      showFeedback(`已入队 · 路由 ${plan}`, "ok");
      checkHealthAndTasks();
    } else {
      showFeedback(`发送失败：${res.error}`, "err");
    }
  };

  $("btn-download-batch").onclick = async () => {
    const text = $("batch-input").value.trim();
    if (!text) {
      showFeedback("请先粘贴至少一条链接或分享文案", "err");
      return;
    }
    showFeedback("正在批量入队...", "ok");
    const res = await submitPayload({
      text,
      quality: $("select-quality").value,
      audio_only: selectedMode === "audio",
      as_gif: selectedMode === "gif",
      skipCookies: true
    });
    if (res.ok) {
      showFeedback(`成功加入 ${res.data?.count || 0} 条批量任务`, "ok");
      $("batch-input").value = "";
      $("batch-count").classList.add("hidden");
      checkHealthAndTasks();
    } else {
      showFeedback(`提交失败：${res.error}`, "err");
    }
  };

  updateModeControls();
  await checkHealthAndTasks();
  await updateRoutePreview();
  pollTimer = setInterval(checkHealthAndTasks, 1500);
}

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});

init();
