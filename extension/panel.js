const $ = (id) => document.getElementById(id);

let batchMode = "video";
let pollTimer = null;
let dirsInitialized = false;
let latestTasks = [];
let currentThemePref = "auto";
const cancelArmUntil = new Map();
const SVG_NS = "http://www.w3.org/2000/svg";

function showDirFeedback(text, kind = "ok") {
  const el = $("dir-feedback");
  el.textContent = text;
  el.className = `feedback ${kind}`;
}

function sendMsg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: "无响应" });
      }
    });
  });
}

function renderThemeIcon(icon, resolved) {
  if (!icon) return;
  const shapes =
    resolved === "dark"
      ? [
          ["circle", { cx: "12", cy: "12", r: "4" }],
          [
            "path",
            {
              d: "M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
            }
          ]
        ]
      : [["path", { d: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" }]];
  const nodes = shapes.map(([tag, attrs]) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  });
  icon.replaceChildren(...nodes);
}

function applyTheme(pref = currentThemePref) {
  currentThemePref = ["auto", "light", "dark"].includes(pref) ? pref : "auto";
  const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = currentThemePref === "auto" ? (sysDark ? "dark" : "light") : currentThemePref;
  document.documentElement.dataset.theme = resolved;
  renderThemeIcon($("icon-theme"), resolved);
  const btn = $("btn-theme");
  if (btn) {
    const label = resolved === "dark" ? "切换到浅色模式" : "切换到暗夜模式";
    btn.title = currentThemePref === "auto" ? `${label}（当前跟随系统）` : label;
    btn.setAttribute("aria-label", label);
  }
  document.querySelectorAll("#theme-group .seg").forEach((b) => {
    b.classList.toggle("active", b.dataset.themePref === currentThemePref);
  });
}

function showFeedback(text, kind = "ok") {
  const el = $("feedback");
  el.textContent = text;
  el.className = `feedback ${kind}`;
}

function renderState(state) {
  if (!state?.ok) return;
  applyTheme(state.settings?.theme || "auto");

  const isBoost = state.engineMode === "boost";
  const pill = $("status-pill");
  pill.className = `status-pill ${isBoost ? "boost" : "standalone"}`;
  $("status-text").textContent = isBoost
    ? `本地加速已自动连接 v${state.daemon?.version || ""}`
    : "纯浏览器独立模式（免配置可用）";

  const pref = state.settings?.modePref || "auto";
  document.querySelectorAll("#pref-group .seg").forEach((b) => {
    b.classList.toggle("active", b.dataset.pref === pref);
  });

  // Update per-category download directory surface
  const localBox = $("local-dirs-box");
  const extBox = $("standalone-dirs-box");
  if (isBoost) {
    localBox.classList.remove("hidden");
    extBox.classList.add("hidden");
    $("dir-mode-hint").textContent = "本地加速模式 · 支持任意硬盘绝对路径";
    const defRoot = state.daemon?.downloadDir || "";
    $("dir-default-root").textContent = defRoot ? `未单独填写时存入：${defRoot}` : "留空则存入默认下载目录";
    if (!dirsInitialized) {
      $("dir-local-video").value = state.daemon?.videoDir || "";
      $("dir-local-audio").value = state.daemon?.audioDir || "";
      $("dir-local-image").value = state.daemon?.imageDir || "";
      dirsInitialized = true;
    }
  } else {
    localBox.classList.add("hidden");
    extBox.classList.remove("hidden");
    $("dir-mode-hint").textContent = "纯浏览器独立模式 · 相对下载子目录";
    if (!dirsInitialized) {
      $("dir-ext-video").value = state.settings?.standaloneVideoDir || "uni-dl/video";
      $("dir-ext-audio").value = state.settings?.standaloneAudioDir || "uni-dl/audio";
      $("dir-ext-image").value = state.settings?.standaloneImageDir || "uni-dl/image";
      dirsInitialized = true;
    }
  }

  const badge = $("active-badge");
  if (state.activeCount > 0) {
    badge.textContent = String(state.activeCount);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  latestTasks = state.tasks || [];
  renderTasks(latestTasks);
}

function renderTasks(tasks) {
  const box = $("task-list");
  if (!tasks.length) {
    box.innerHTML = '<div class="empty-state">暂无下载任务 · 在任意网页按 Alt+Shift+D 呼出拖放工具条</div>';
    return;
  }
  const now = Date.now();
  for (const [k, exp] of cancelArmUntil) {
    if (exp <= now) cancelArmUntil.delete(k);
  }
  const statusMap = { queued: "排队中", running: "下载中", done: "已完成", failed: "失败", canceled: "已取消" };
  box.innerHTML = "";
  for (const t of tasks) {
    const isActive = t.status === "queued" || t.status === "running";
    const isDone = t.status === "done";
    const isArmed = isActive && (cancelArmUntil.get(t.id) || 0) > Date.now();

    const card = document.createElement("div");
    card.className = `task-card${isDone || isActive ? " clickable" : ""}${isDone ? " done" : ""}${isArmed ? " armed" : ""}`;
    if (isDone) {
      card.title = "点击打开文件管理器查看文件";
    } else if (isActive) {
      card.title = isArmed ? "再次点击立即取消任务" : "点击两次取消任务";
    }

    const top = document.createElement("div");
    top.className = "task-top";

    const title = document.createElement("div");
    title.className = "task-title";
    title.textContent = t.title || t.url || "媒体文件";
    title.title = t.url || "";

    const badge = document.createElement("span");
    badge.className = `task-badge ${isArmed ? "armed" : t.status || "running"}`;
    const pct = t.status === "running" && typeof t.progress === "number" ? ` ${Math.round(t.progress)}%` : "";
    badge.textContent = isArmed ? "再点取消" : (statusMap[t.status] || t.status) + pct;

    top.appendChild(title);
    top.appendChild(badge);

    const handleTwoClickCancel = async () => {
      const until = cancelArmUntil.get(t.id) || 0;
      if (until > Date.now()) {
        cancelArmUntil.delete(t.id);
        await sendMsg({ type: "UNIDL_CANCEL_TASK", id: t.id, source: t.source, downloadId: t.downloadId });
        showFeedback(`已取消任务：${t.title || t.url || ""}`, "ok");
        refresh(false);
      } else {
        cancelArmUntil.set(t.id, Date.now() + 2600);
        renderTasks(latestTasks);
        setTimeout(() => {
          if ((cancelArmUntil.get(t.id) || 0) <= Date.now()) {
            cancelArmUntil.delete(t.id);
            renderTasks(latestTasks);
          }
        }, 2650);
      }
    };

    if (isActive) {
      card.onclick = handleTwoClickCancel;
    } else if (isDone) {
      card.onclick = async () => {
        const category = t.mode || (t.audio_only ? "audio" : t.as_gif ? "image" : "video");
        const res = await sendMsg({
          type: "UNIDL_REVEAL_TASK",
          id: t.id,
          source: t.source,
          downloadId: t.downloadId,
          category,
          filePath: Array.isArray(t.files) ? t.files[0] || "" : ""
        });
        if (!res?.ok) {
          showFeedback(res?.error || "未能打开文件所在位置", "err");
        } else if (res?.warning) {
          showFeedback(res.warning, "ok");
        }
      };
    }

    const sub = document.createElement("div");
    sub.className = "task-sub";

    const eng = document.createElement("span");
    eng.className = "eng-tag";
    eng.textContent = `${t.source === "boost" ? "本地加速" : "独立模式"} · ${t.engine_used || "auto"}`;

    const msg = document.createElement("span");
    msg.className = `task-msg ${t.status === "failed" ? "err" : ""}`;
    if (t.status === "failed") {
      msg.textContent = t.error || "下载失败";
    } else if (isDone) {
      msg.textContent = t.message ? `${t.message} · 点击查看文件` : "点击打开文件管理器查看";
    } else if (isActive) {
      msg.textContent = isArmed ? "已选中，再次点击立即取消" : `${t.message || "下载中"} · 点击两次取消`;
    } else {
      msg.textContent = t.message || "";
    }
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
      fill.style.width = `${typeof t.progress === "number" ? Math.max(6, Math.min(100, t.progress)) : 35}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    box.appendChild(card);
  }
}

async function refresh(force = false) {
  const state = await sendMsg({ type: "UNIDL_GET_STATE", force });
  if (state?.ok) {
    renderState(state);
    return state;
  }
  return null;
}

async function init() {
  try {
    const stored = await chrome.storage.local.get({ theme: "auto" });
    applyTheme(stored.theme || "auto");
  } catch {
    applyTheme("auto");
  }
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
      if (currentThemePref === "auto") applyTheme("auto");
    });
  }
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.theme) {
      applyTheme(changes.theme.newValue || "auto");
    }
  });

  const state = await refresh(true);
  if (state?.settings) {
    $("input-endpoint").value = state.settings.endpoint || "http://127.0.0.1:17890";
    $("input-token").value = state.settings.token || "";
    $("input-cookies").checked = state.settings.sendCookies !== false;
  }

  $("pref-group").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-pref]");
    if (!btn) return;
    dirsInitialized = false;
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { modePref: btn.dataset.pref } });
    refresh(true);
  });

  // Per-category local directory pickers & open buttons
  $("local-dirs-box").addEventListener("click", async (ev) => {
    const pickBtn = ev.target.closest("button[data-pick]");
    if (pickBtn) {
      const cat = pickBtn.dataset.pick;
      showDirFeedback("正在打开系统文件夹选择器...", "ok");
      const res = await sendMsg({ type: "UNIDL_PICK_LOCAL_DIR", category: cat });
      if (res.ok && res.path) {
        $(`dir-local-${cat}`).value = res.path;
        showDirFeedback("已选中目录，点击「保存下载位置」生效", "ok");
      } else if (!res.ok) {
        showDirFeedback(res.error || "无法打开目录选择器，可直接手动输入路径", "err");
      } else {
        $("dir-feedback").classList.add("hidden");
      }
      return;
    }
    const openBtn = ev.target.closest("button[data-open]");
    if (openBtn) {
      const res = await sendMsg({ type: "UNIDL_OPEN_DIR", category: openBtn.dataset.open });
      if (!res?.ok) {
        showDirFeedback(res?.error || "打开目录失败，请确认目录存在且本机服务已启动", "err");
      } else if (res?.warning) {
        showDirFeedback(res.warning, "ok");
      }
    }
  });

  $("btn-save-local-dirs").onclick = async () => {
    const res = await sendMsg({
      type: "UNIDL_SAVE_LOCAL_DIRS",
      dirs: {
        video_dir: $("dir-local-video").value.trim(),
        audio_dir: $("dir-local-audio").value.trim(),
        image_dir: $("dir-local-image").value.trim()
      }
    });
    if (res.ok) {
      showDirFeedback("已保存视频 / 音频 / 泛图片默认下载目录", "ok");
      refresh(true);
    } else {
      showDirFeedback(res.error || "保存失败，请确认本机 udl 服务已重启到最新版", "err");
    }
  };

  $("btn-save-ext-dirs").onclick = async () => {
    const res = await sendMsg({
      type: "UNIDL_SAVE_SETTINGS",
      settings: {
        standaloneVideoDir: $("dir-ext-video").value.trim() || "uni-dl/video",
        standaloneAudioDir: $("dir-ext-audio").value.trim() || "uni-dl/audio",
        standaloneImageDir: $("dir-ext-image").value.trim() || "uni-dl/image"
      }
    });
    if (res.ok) {
      $("dir-ext-video").value = res.settings.standaloneVideoDir;
      $("dir-ext-audio").value = res.settings.standaloneAudioDir;
      $("dir-ext-image").value = res.settings.standaloneImageDir;
      showDirFeedback("已保存浏览器独立模式分类子目录", "ok");
    } else {
      showDirFeedback(res.error || "保存失败", "err");
    }
  };

  $("batch-mode-group").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-mode]");
    if (!btn) return;
    batchMode = btn.dataset.mode;
    document.querySelectorAll("#batch-mode-group .seg").forEach((b) => b.classList.toggle("active", b === btn));
  });

  $("theme-group")?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-theme-pref]");
    if (!btn) return;
    const pref = btn.dataset.themePref;
    applyTheme(pref);
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { theme: pref } });
  });

  $("btn-theme").onclick = async () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(cur);
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { theme: cur } });
  };

  $("btn-open-dir").onclick = async () => {
    const res = await sendMsg({ type: "UNIDL_OPEN_DIR" });
    if (!res?.ok) {
      showFeedback(res?.error || "打开下载目录失败", "err");
    } else if (res?.warning) {
      showFeedback(res.warning, "ok");
    }
  };
  $("btn-clear-done").onclick = async () => {
    await sendMsg({ type: "UNIDL_CLEAR_TASKS" });
    refresh(false);
  };

  $("btn-submit-batch").onclick = async () => {
    const text = $("batch-input").value.trim();
    if (!text) {
      showFeedback("请先粘贴至少一条链接或分享文案", "err");
      return;
    }
    showFeedback("正在解析并提交下载...", "ok");
    const res = await sendMsg({ type: "UNIDL_BATCH", payload: { text, mode: batchMode } });
    if (res.ok) {
      $("batch-input").value = "";
      showFeedback(res.detail || `已提交 ${res.count || 1} 条任务`, "ok");
      refresh(false);
    } else {
      showFeedback(res.error || "提交失败", "err");
    }
  };

  $("btn-save-settings").onclick = async () => {
    await sendMsg({
      type: "UNIDL_SAVE_SETTINGS",
      settings: {
        endpoint: $("input-endpoint").value.trim() || "http://127.0.0.1:17890",
        token: $("input-token").value.trim(),
        sendCookies: $("input-cookies").checked
      }
    });
    showFeedback("配置已保存，已重新检测本机服务", "ok");
    refresh(true);
  };

  pollTimer = setInterval(() => refresh(false), 1800);
}

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});

init();
