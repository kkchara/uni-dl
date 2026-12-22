const $ = (id) => document.getElementById(id);

let batchMode = "video";
let pollTimer = null;
let dirsInitializedFor = "";
let latestTasks = [], localReady = false;
let latestSniffTabId = 0;
let latestSniffTabUrl = "";
let latestSniffTabTitle = "";
let currentThemePref = "auto";
let updatePageHint = null;
let taskNoticeTimer;
const cancelArmUntil = new Map();
let expandedGallery = "";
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

function formatBytesShort(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function shortStreamLabel(url, fallbackExt = "") {
  try {
    const u = new URL(url);
    const seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
    if (seg && seg.length >= 3) return seg.length > 56 ? seg.slice(0, 53) + "..." : seg;
    return `${u.hostname}${fallbackExt ? "." + fallbackExt : ""}`;
  } catch {
    return String(url || "").slice(0, 52);
  }
}

function shortHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

async function downloadStream(stream, mode, forceDownload = false) {
  showFeedback("正在处理 " + shortStreamLabel(stream.url, stream.ext) + "…", "ok");
  const request = { type: "UNIDL_DOWNLOAD_SNIFFED", stream, mode, forceDownload,
    tabId: latestSniffTabId, pageUrl: latestSniffTabUrl || stream.referer || "", title: latestSniffTabTitle || "" };
  const result = await sendMsg(request);
  if (result.canceled) return showFeedback("已取消任务", "ok");
  if (!result.ok) return showFeedback(UniDLView.explain(result.error), "err");
  if (result.duplicate === "saved") {
    const task = result.existing;
    const dialog = $("saved-file");
    dialog.querySelector("p").textContent = task.files[0];
    dialog.returnValue = "";
    dialog.onclose = async () => {
      if (dialog.returnValue === "again") return downloadStream(stream, mode, true);
      if (dialog.returnValue !== "show") return showFeedback("已保留原文件", "ok");
      const r = await sendMsg({ type: "UNIDL_REVEAL_TASK", id: task.id, source: task.source, downloadId: task.downloadId });
      showFeedback(r.ok ? "已定位文件" : r.error, r.ok ? "ok" : "err");
    };
    dialog.showModal();
    return;
  }
  showFeedback(result.detail || result.label || "已加入下载队列", "ok");
  await refresh();
  if (result.duplicate) {
    const row = [...$("task-list").children].find(n => n.dataset.rowId === result.existing?.id);
    row?.scrollIntoView({ block: "nearest" });
  }
}

function renderSniffedStreams(state) {
  const card = $("sniff-card");
  const list = $("sniff-list");
  if (!card || !list) return;
  const streams = Array.isArray(state.sniffedStreams) ? state.sniffedStreams : [];
  latestSniffTabId = state.sniffedTabId || 0;
  latestSniffTabUrl = state.sniffedTabUrl || "";
  latestSniffTabTitle = state.sniffedTabTitle || "";
  const key = JSON.stringify([streams, latestSniffTabId, latestSniffTabUrl, latestSniffTabTitle]);
  if (list._streams === key) return;
  list._streams = key;

  if (!streams.length) {
    card.classList.add("hidden");
    list.replaceChildren();
    return;
  }
  card.classList.remove("hidden");
  $("sniff-badge").textContent = String(streams.length);
  $("sniff-source").textContent = latestSniffTabTitle
    ? `来自：${latestSniffTabTitle.slice(0, 36)}`
    : latestSniffTabUrl
      ? `来自：${shortHost(latestSniffTabUrl)}`
      : "";

  list.replaceChildren();
  for (const s of streams) {
    const row = document.createElement("div");
    row.className = "sniff-row";
    row.title = s.url;

    const kind = document.createElement("span");
    kind.className = `sniff-kind ${s.kind || "video"}`;
    kind.textContent = s.kind === "hls" ? "HLS" : (s.ext || s.kind || "MEDIA").toUpperCase().slice(0, 5);

    const info = document.createElement("div");
    info.className = "sniff-info";
    const name = document.createElement("div");
    name.className = "sniff-name";
    name.textContent = shortStreamLabel(s.url, s.ext);
    const meta = document.createElement("div");
    meta.className = "sniff-meta";
    const sizeStr = formatBytesShort(s.size);
    meta.textContent = [sizeStr || (s.kind === "hls" ? "M3U8 流" : "直链"), shortHost(s.url)].filter(Boolean).join(" · ");
    info.append(name, meta);

    const acts = document.createElement("div");
    acts.className = "sniff-actions";

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn primary sm";
    dlBtn.textContent = "下载";
    dlBtn.onclick = () => downloadStream(s, s.kind === "audio" ? "audio" : s.kind === "gif" ? "image" : "video");
    acts.appendChild(dlBtn);

    if (s.kind === "video" || s.kind === "hls") {
      const audBtn = document.createElement("button");
      audBtn.type = "button";
      audBtn.className = "btn secondary sm";
      audBtn.textContent = "音频";
      audBtn.onclick = () => downloadStream(s, "audio");
      acts.appendChild(audBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn secondary sm";
    copyBtn.textContent = "复制";
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(s.url);
        showFeedback("已复制媒体流链接到剪贴板", "ok");
      } catch {
        showFeedback("复制失败，请手动查看地址", "err");
      }
    };
    acts.appendChild(copyBtn);

    row.append(kind, info, acts);
    list.appendChild(row);
  }
}

function renderState(state) {
  if (!state?.ok) return;

  const banner = $("version-banner");
  const bannerTxt = $("version-banner-text");
  const bannerLink = $("version-banner-link");
  const alertInfo = state.versionMismatch || state.remoteUpdate || null;
  if (banner && bannerTxt && bannerLink) {
    if (alertInfo) {
      banner.classList.remove("hidden");
      bannerTxt.textContent = updatePageHint && updatePageHint.key === alertInfo.key
        ? updatePageHint.text : alertInfo.message || "检测到版本更新";
      bannerLink.classList.toggle("hidden", !alertInfo.action);
      bannerLink.textContent = alertInfo.label;
      bannerLink.onclick = async () => {
        const result = await sendMsg({ type: "UNIDL_OPEN_UPDATE", action: alertInfo.action });
        if (!result.ok) {
          updatePageHint = { key: alertInfo.key, text: result.error + "。" + alertInfo.message };
          bannerTxt.textContent = updatePageHint.text;
        }
      };
    } else {
      banner.classList.add("hidden");
    }
  }

  const isBoost = state.engineMode === "boost";
  const unavailable = state.engineMode === "unavailable";
  const pill = $("status-pill");
  pill.className = `status-pill ${isBoost ? "boost" : "standalone"}`;
  $("status-text").textContent = isBoost
    ? `本地加速已自动连接 v${state.daemon?.version || ""}`
    : unavailable ? state.connectionError : "纯浏览器独立模式（免配置可用）";

  const pref = state.settings?.modePref || "auto";
  document.querySelectorAll("#pref-group .seg").forEach((b) => {
    b.classList.toggle("active", b.dataset.pref === pref);
  });
  const silentToggle = $("input-silent-dl");
  if (silentToggle) {
    silentToggle.checked = state.settings?.silentBrowserDownload !== false;
  }

  // Update per-category download directory surface
  const localBox = $("local-dirs-box");
  const extBox = $("standalone-dirs-box");
  const dirSource = isBoost ? state.settings.endpoint : state.engineMode;
  if (unavailable) {
    localBox.classList.add("hidden");
    extBox.classList.add("hidden");
    $("dir-mode-hint").textContent = state.connectionError;
  } else if (isBoost) {
    localBox.classList.remove("hidden");
    extBox.classList.add("hidden");
    $("dir-mode-hint").textContent = "本地加速模式 · 支持任意硬盘绝对路径";
    const defRoot = state.daemon?.downloadDir || "";
    $("dir-default-root").textContent = defRoot ? `未单独填写时存入：${defRoot}` : "留空则存入默认下载目录";
    if (dirsInitializedFor !== dirSource) {
      $("dir-local-video").value = state.daemon?.videoDir || "";
      $("dir-local-audio").value = state.daemon?.audioDir || "";
      $("dir-local-image").value = state.daemon?.imageDir || "";
      dirsInitializedFor = dirSource;
    }
  } else {
    localBox.classList.add("hidden");
    extBox.classList.remove("hidden");
    $("dir-mode-hint").textContent = "纯浏览器独立模式 · 相对下载子目录";
    if (dirsInitializedFor !== dirSource) {
      $("dir-ext-video").value = state.settings?.standaloneVideoDir || "uni-dl/video";
      $("dir-ext-audio").value = state.settings?.standaloneAudioDir || "uni-dl/audio";
      $("dir-ext-image").value = state.settings?.standaloneImageDir || "uni-dl/image";
      dirsInitializedFor = dirSource;
    }
  }

  const badge = $("active-badge");
  if (state.activeCount > 0) {
    badge.textContent = String(state.activeCount);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  renderSniffedStreams(state);
  localReady = state.engineMode === "boost";
  latestTasks = state.tasks || [];
  renderTasks(latestTasks);
}

function taskAction(action, label, task = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ghost-btn task-action";
  btn.textContent = btn.title = label;
  btn.onclick = async (ev) => {
    ev.stopPropagation(); // Don't also arm the row's double-click to cancel.
    btn.disabled = true;
    if (task.id) cancelArmUntil.delete(task.id);
    else cancelArmUntil.clear();
    const res = await sendMsg({ type: "UNIDL_TASK_ACTION", id: task.id, source: task.source, action });
    await UniDLView.copyLinks(res);
    const notice = $("task-feedback");
    notice.textContent = res.ok ? res.detail || "" : res.error || "操作失败";
    notice.className = "feedback " + (!notice.textContent ? "hidden" : res.ok ? "ok" : "err");
    clearTimeout(taskNoticeTimer);
    if (notice.textContent) taskNoticeTimer = setTimeout(() => notice.classList.add("hidden"), 6000);
    await refresh();
    btn.disabled = false;
  };
  return btn;
}

function renderTasks(tasks) {
  const box = $("task-list");
  const bulk = $("task-bulk");
  bulk.replaceChildren();
  const items = tasks.flatMap(t => t.children || [t]);
  if (items.filter(t => t.can_pause).length > 1) bulk.append(taskAction("pause-all", "全部暂停"));
  if (items.filter(t => t.can_resume).length > 1) bulk.append(taskAction("resume-all", "全部继续"));
  if (!tasks.length) {
    box.innerHTML = '<div class="empty-state">暂无下载任务 · 在任意网页按 Alt+Shift+D 呼出拖放工具条</div>';
    return;
  }
  const now = Date.now();
  for (const [k, exp] of cancelArmUntil) {
    if (exp <= now) cancelArmUntil.delete(k);
  }
  const statusMap = { queued: "排队中", running: "下载中", pausing: "暂停中", paused: "已暂停", done: "已完成", failed: "失败", canceled: "已取消" };
  const rows = UniDLView.reconcile(box);
  for (const t of tasks.flatMap(t => t.children && expandedGallery === t.id ? [t, ...t.children] : [t])) {
    const group = t.source === "gallery";
    const isActive = !group && ["queued", "running", "pausing", "paused"].includes(t.status);
    const isDone = !group && t.status === "done";
    const isArmed = isActive && (cancelArmUntil.get(t.id) || 0) > Date.now();

    if (rows.reuse(t, isArmed, expandedGallery === t.id, localReady)) continue;
    const card = document.createElement("div");
    card.className = `task-card${isDone || isActive ? " clickable" : ""}${isDone ? " done" : ""}${isArmed ? " armed" : ""}`;
    if (group && t.children?.length) {
      card.classList.add("clickable");
      card.title = expandedGallery === t.id ? "收起明细" : "展开明细";
      card.onclick = () => {
        expandedGallery = expandedGallery === t.id ? "" : t.id;
        renderTasks(latestTasks);
      };
    } else if (isDone) {
      card.title = "点击打开文件管理器查看文件";
    } else if (isActive) {
      card.title = isArmed ? "再次点击立即取消任务" : "点击两次取消任务";
    }

    const top = document.createElement("div");
    top.className = "task-top";

    const title = document.createElement("div");
    title.className = "task-title";
    const file = t.media_hint === "file" || t.mode === "file";
    title.textContent = t.title || (file ? shortStreamLabel(t.url || "", "文件") : t.url) || (file ? "文件" : "媒体文件");
    if (group && t.children?.length) title.textContent = (expandedGallery === t.id ? "▾ " : "▸ ") + t.title;
    title.title = t.url || "";

    const badge = document.createElement("span");
    badge.className = `task-badge ${isArmed ? "armed" : t.status || "running"}`;
    const pct = isActive && t.status !== "queued" && typeof t.progress === "number" ? ` ${Math.round(t.progress)}%` : "";
    badge.textContent = isArmed ? "再点取消" : t.partial && t.status === "failed" ? "部分失败" : (statusMap[t.status] || t.status) + pct;

    top.appendChild(title);
    top.appendChild(badge);
    if (t.can_promote && t.status === "queued" && t.source === "boost") top.append(taskAction("promote", "置顶", t));
    if (t.can_pause) top.append(taskAction("pause", "暂停", t));
    if (t.can_resume) top.append(taskAction("resume", "继续", t));
    if (t.can_retry && !t.refresh_pending) top.append(taskAction("retry", group ? "重试失败项" : "重试", t));
    if (group && t.failedLinks) {
      top.append(taskAction("links", "复制失败链接", t));
      if (localReady && t.batch && t.can_retry) top.append(taskAction("retry-local", "用本机重试", t));
    }
    if (t.can_refresh || t.refresh_pending) top.append(taskAction("refresh", t.refresh_pending ? "取消换链" : "换链接", t));

    const handleTwoClickCancel = async () => {
      const until = cancelArmUntil.get(t.id) || 0;
      if (until > Date.now()) {
        cancelArmUntil.delete(t.id);
        const res = await sendMsg({ type: "UNIDL_CANCEL_TASK", id: t.id, source: t.source });
        if (res.ok) showFeedback(`已取消任务：${t.title || t.url || ""}`, "ok");
        else showFeedback(res.error || "未能取消任务", "err");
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
        const category = file ? "file" : t.mode || (t.audio_only ? "audio" : t.as_gif ? "image" : "video");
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
    eng.textContent = `${t.source === "boost" ? "本地加速" : "独立模式"} · ${file ? "文件" : t.engine_used || "auto"}`;

    const msg = document.createElement("span");
    msg.className = `task-msg ${t.status === "failed" && !t.refresh_pending ? "err" : ""}`;
    if (group) {
      msg.textContent = t.message;
    } else if (t.refresh_pending) {
      msg.textContent = file ? "请在 30 秒内再次点击同一文件的链接" : "请在 30 秒内回到原页面，重新拖到同一媒体";
    } else if (t.status === "failed") {
      msg.textContent = UniDLView.explain(t.error);
    } else if (isDone) {
      msg.textContent = t.message ? `${t.message} · 点击查看文件` : "点击打开文件管理器查看";
    } else if (isActive) {
      msg.textContent = isArmed ? "已选中，再次点击立即取消" : `${t.message || statusMap[t.status]} · 点击两次取消`;
    } else {
      msg.textContent = t.message || "";
    }
    msg.title = msg.textContent;

    if (!group) sub.appendChild(eng);
    sub.appendChild(msg);
    card.appendChild(top);
    card.appendChild(sub);

    if (t.status === "running" || ((t.status === "paused" || t.status === "pausing") && typeof t.progress === "number")) {
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      fill.style.width = `${typeof t.progress === "number" ? Math.max(0, Math.min(100, t.progress)) : 35}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    rows.add(card, t);
  }
  rows.done();
}

async function refresh(force = false, passive = false, detect = false) {
  const state = await sendMsg({ type: "UNIDL_GET_STATE", force, passive, detect });
  if (state?.ok) {
    renderState(state);
    pollTimer?.schedule();
    return state;
  }
  return null;
}

// Initialize only once so polling the queue never resets an unfinished edit.
function initFilenameEditor(template) {
  const naming = globalThis.UniDLFilename;
  const editor = $("filename-editor");
  if (!naming || !editor) return;
  const input = $("input-filename-template");
  const save = $("btn-save-template");
  const notice = $("filename-feedback");
  const sample = { metadata: {author:"小林", author_id:"lin", post_id:"801", upload_date:"20260103", resolution:"1920x1080", duration:"96"}, title: "潮汐", site: "example.com", index: 1, timestamp: naming.timestamp() };
  let saved = template || naming.DEFAULT_TEMPLATE;
  let saving = false;

  function update() {
    const value = input.value.trim();
    const error = naming.validate(value);
    const changed = value !== saved;
    $("filename-preview").textContent = error ? "模板待修正"
      : `${changed ? "未保存" : "示例"} · ${naming.format(value, sample)}.mp4`;
    input.setAttribute("aria-invalid", String(!!error));
    notice.textContent = error;
    notice.className = error ? "feedback err" : "feedback hidden";
    save.disabled = saving || !changed || !!error;
  }

  input.value = saved;
  input.oninput = update;
  editor.querySelectorAll("[data-part]").forEach(btn => {
    btn.title = `{${btn.dataset.part}}`;
    btn.onclick = () => {
      input.setRangeText(btn.title, input.selectionStart, input.selectionEnd, "end");
      input.focus();
      update();
    };
  });
  $("btn-reset-template").onclick = () => {
    input.value = naming.DEFAULT_TEMPLATE;
    input.focus();
    update();
  };
  $("filename-form").onsubmit = async ev => {
    ev.preventDefault();
    if (save.disabled) return;
    const value = input.value.trim();
    saving = save.disabled = true;
    const res = await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { filenameTemplate: value } });
    saving = false;
    if (res.ok) saved = value;
    update();
    if (input.value.trim() !== value) return;
    notice.textContent = res.ok ? "已保存模板，对新下载的媒体生效" : res.error || "保存模板失败";
    notice.className = res.ok ? "feedback ok" : "feedback err";
  };
  update();
  editor.classList.remove("hidden");
}

async function init() {
  try {
    const stored = await chrome.storage.local.get({ theme: "auto" });
    applyTheme(stored.theme || "auto");
  } catch {
    applyTheme();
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
  initFilenameEditor(state?.settings?.filenameTemplate);
  if (state?.settings) {
    $("input-endpoint").value = state.settings.endpoint || "http://127.0.0.1:17890";
    $("input-token").value = state.settings.token || "";
    $("input-cookies").checked = state.settings.sendCookies !== false;
    $("input-capture-files").checked = state.settings.captureFiles === true;
  }

  $("pref-group").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-pref]");
    if (!btn) return;
    dirsInitializedFor = "";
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
      showDirFeedback("已保存视频 / 音频 / 图片默认下载目录", "ok");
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

  $("input-silent-dl")?.addEventListener("change", async (ev) => {
    const enabled = Boolean(ev.target.checked);
    await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { silentBrowserDownload: enabled } });
    showFeedback(enabled ? "已开启统一静默下载（隐藏浏览器下载气泡）" : "已恢复浏览器原生下载气泡提示", "ok");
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
    const res = await sendMsg({ type: "UNIDL_CLEAR_TASKS" });
    if (!res.ok) showFeedback(res.error, "err");
    refresh(false);
  };
  $("btn-clear-sniff").onclick = async () => {
    await sendMsg({ type: "UNIDL_CLEAR_SNIFFED", tabId: latestSniffTabId });
    refresh(false);
  };

  $("btn-submit-batch").onclick = async () => {
    const text = $("batch-input").value.trim();
    if (!text) {
      showFeedback("请先粘贴至少一条链接或分享文案", "err");
      return;
    }
    $("btn-submit-batch").disabled = true;
    showFeedback("正在解析并提交下载...", "ok");
    const res = await sendMsg({ type: "UNIDL_BATCH", payload: { text, mode: batchMode } });
    $("btn-submit-batch").disabled = false;
    if (res.canceled) return showFeedback("已取消任务", "ok");
    if (res.ok) {
      $("batch-input").value = "";
      showFeedback(res.detail || `已提交 ${res.count || 1} 条任务`, "ok");
      refresh(false);
    } else {
      showFeedback(res.error || "提交失败", "err");
      refresh(false);
    }
  };

  $("btn-save-settings").onclick = async () => {
    const res = await sendMsg({
      type: "UNIDL_SAVE_SETTINGS",
      settings: {
        endpoint: $("input-endpoint").value.trim() || "http://127.0.0.1:17890",
        token: $("input-token").value.trim(),
        sendCookies: $("input-cookies").checked,
        captureFiles: $("input-capture-files").checked
      }
    });
    if (!res.ok) return showFeedback(res.error || "保存设置失败", "err");
    showFeedback("配置已保存，已重新检测本机服务", "ok");
    refresh(true, false, true);
  };

  UniDLManager.init(state, sendMsg, refresh);
  pollTimer = UniDLView.poll(() => refresh(false, true), () =>
    latestTasks.some(t => ["running", "queued", "pausing"].includes(t.status)) ? 1100 : 6500);
}

window.addEventListener("unload", () => {
  pollTimer?.stop();
});

// Runs in <head>. Apply the opener's preference before CSS is painted, then
// let storage (not possibly stale task responses) own future theme changes.
const openingTheme = location.hash.slice(1);
if (["auto", "dark", "light"].includes(openingTheme)) {
  applyTheme(openingTheme);
  history.replaceState(null, "", location.pathname);
}
document.addEventListener("DOMContentLoaded", init, { once: true });
