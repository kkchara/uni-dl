const $ = (id) => document.getElementById(id);

let batchMode = "video";
let pollTimer = null;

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

function applyTheme(pref) {
  const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = pref === "auto" ? (sysDark ? "dark" : "light") : pref;
  document.documentElement.dataset.theme = resolved;
  const icon = $("icon-theme");
  if (icon) {
    icon.innerHTML =
      resolved === "dark"
        ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>'
        : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
  }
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

  const badge = $("active-badge");
  if (state.activeCount > 0) {
    badge.textContent = String(state.activeCount);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  renderTasks(state.tasks || []);
}

function renderTasks(tasks) {
  const box = $("task-list");
  if (!tasks.length) {
    box.innerHTML = '<div class="empty-state">暂无下载任务 · 在任意网页按 Alt+Shift+D 呼出拖放工具条</div>';
    return;
  }
  const statusMap = { queued: "排队中", running: "下载中", done: "已完成", failed: "失败", canceled: "已取消" };
  box.innerHTML = "";
  for (const t of tasks) {
    const card = document.createElement("div");
    card.className = "task-card";

    const top = document.createElement("div");
    top.className = "task-top";

    const title = document.createElement("div");
    title.className = "task-title";
    title.textContent = t.title || t.url || "媒体文件";
    title.title = t.url || "";

    const badge = document.createElement("span");
    badge.className = `task-badge ${t.status || "running"}`;
    const pct = t.status === "running" && typeof t.progress === "number" ? ` ${Math.round(t.progress)}%` : "";
    badge.textContent = (statusMap[t.status] || t.status) + pct;

    top.appendChild(title);
    top.appendChild(badge);

    if (t.status === "queued" || t.status === "running") {
      const cancelBtn = document.createElement("button");
      cancelBtn.className = "task-cancel";
      cancelBtn.title = "取消任务";
      cancelBtn.textContent = "×";
      cancelBtn.onclick = async () => {
        await sendMsg({ type: "UNIDL_CANCEL_TASK", id: t.id, source: t.source, downloadId: t.downloadId });
        refresh(false);
      };
      top.appendChild(cancelBtn);
    }

    const sub = document.createElement("div");
    sub.className = "task-sub";

    const eng = document.createElement("span");
    eng.className = "eng-tag";
    eng.textContent = `${t.source === "boost" ? "本地加速" : "独立模式"} · ${t.engine_used || "auto"}`;

    const msg = document.createElement("span");
    msg.className = `task-msg ${t.status === "failed" ? "err" : ""}`;
    msg.textContent = t.status === "failed" ? t.error || "下载失败" : t.message || "";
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
  const state = await refresh(true);
  if (state?.settings) {
    $("input-endpoint").value = state.settings.endpoint || "http://127.0.0.1:17890";
    $("input-token").value = state.settings.token || "";
    $("input-cookies").checked = state.settings.sendCookies !== false;
  }

  $("pref-group").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-pref]");
    if (!btn) return;
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { modePref: btn.dataset.pref } });
    refresh(true);
  });

  $("batch-mode-group").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-mode]");
    if (!btn) return;
    batchMode = btn.dataset.mode;
    document.querySelectorAll("#batch-mode-group .seg").forEach((b) => b.classList.toggle("active", b === btn));
  });

  $("btn-theme").onclick = async () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(cur);
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { theme: cur } });
  };

  $("btn-open-dir").onclick = () => sendMsg({ type: "UNIDL_OPEN_DIR" });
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
