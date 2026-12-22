/* uni-dl In-Page Drag-to-Element Floating Dock
 * Zero DOM footprint until toggled via toolbar click or Alt+Shift+D.
 * Three draggable pills. Click to select an area or drag directly to a target.
 */
(() => {
  if (window.__UNIDL_DOCK_LOADED__) return;

  const HOST_ID = "__unidl_dock_host__";
  const MODE_META = {
    video: { label: "视频", color: "#3478ff", light: "#70caff" },
    audio: { label: "音频", color: "#00a783", light: "#58edb6" },
    image: { label: "图片", color: "#f27b12", light: "#ffd05c" }
  };

  let hostEl = null;
  let shadow = null;
  let isOpen = false;
  let drawerOpen = false;
  let focusedTask = "";
  let pollTimer = null;
  let toastTimer = null;
  let dockPos = { right: 20, top: 16 };
  let lastState = null;
  let currentThemePref = "auto";
  let systemThemeMedia = null;
  let systemThemeListener = null;
  let storageChangeListener = null;
  let barResizeObserver = null;
  let resizeListener = null;
  let cancelActiveDrag = null;
  let sniffExpanded = true;
  let dismissedAlertKey = "";
  const cancelArmUntil = new Map(); // taskId -> epoch ms until second click cancels
  let expandedGallery = "";

  const { resolveTargetAtPoint, describeDrop, prepareDrop, regionCandidates } =
    UniDLDock.createTargets(() => hostEl, sendMsg);
  const DOCK_STYLES = UniDLDock.styles;
  window.__UNIDL_DOCK_LOADED__ = true;

  function detectTheme(pref) {
    if (pref === "dark" || pref === "light") return pref;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function createThemeIcon(resolved) {
    if (resolved === "dark") {
      return svgIcon(
        "0 0 24 24",
        14,
        [
          ["circle", { cx: 12, cy: 12, r: 4 }],
          [
            "path",
            {
              d: "M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
            }
          ]
        ],
        "1.95"
      );
    }
    return svgIcon("0 0 24 24", 14, [["path", { d: "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" }]], "1.95");
  }

  function applyTheme(pref = currentThemePref) {
    currentThemePref = pref || "auto";
    if (!shadow) return;
    const resolved = detectTheme(currentThemePref);
    const root = shadow.getElementById("root");
    if (root) root.dataset.theme = resolved;
    const btn = shadow.getElementById("btn-theme");
    if (btn) {
      btn.replaceChildren(createThemeIcon(resolved));
      const label = resolved === "dark" ? "切换到浅色模式" : "切换到暗夜模式";
      btn.title = currentThemePref === "auto" ? `${label}（当前跟随系统）` : label;
      btn.setAttribute("aria-label", label);
    }
  }

  function dockViewport() {
    return document.compatMode === "BackCompat" ? document.body : document.documentElement;
  }

  function clampDockPos(pos, bar = shadow?.getElementById("bar")?.getBoundingClientRect()) {
    const viewport = dockViewport();
    const maxRight = Math.max(8, (viewport?.clientWidth || innerWidth) - (bar?.width || 412) - 8);
    const maxTop = Math.max(8, (viewport?.clientHeight || innerHeight) - (bar?.height || 46) - 8);
    const right = Number.isFinite(pos?.right) ? pos.right : 20;
    const top = Number.isFinite(pos?.top) ? pos.top : 16;
    return {
      right: Math.round(Math.max(8, Math.min(maxRight, right))),
      top: Math.round(Math.max(8, Math.min(maxTop, top)))
    };
  }

  function applyDockPosition() {
    if (!shadow) return;
    const dock = shadow.getElementById("dock");
    if (!dock) return;
    const bar = shadow.getElementById("bar").getBoundingClientRect();
    dockPos = clampDockPos(dockPos, bar);
    const below = (dockViewport()?.clientHeight || innerHeight) - dockPos.top - bar.height;
    const above = dockPos.top > below;
    dock.classList.toggle("above", above);
    // Leave the 9px gap plus an 8px viewport margin on the roomier side.
    dock.style.setProperty("--drawer-room", Math.max(0, Math.max(below, dockPos.top) - 17) + "px");
    dock.style.right = `${dockPos.right}px`;
    dock.style.top = above ? "auto" : dockPos.top + "px";
    dock.style.bottom = above ? below + "px" : "auto";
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
      if (seg && seg.length >= 3) return seg.length > 42 ? seg.slice(0, 39) + "..." : seg;
      return `${u.hostname}${fallbackExt ? "." + fallbackExt : ""}`;
    } catch {
      return url.slice(0, 40);
    }
  }

  function shortHost(url) {
    try {
      return new URL(url).hostname;
    } catch {
      return "";
    }
  }

  function syncDrawerWidth() {
    if (!shadow) return;
    const bar = shadow.getElementById("bar");
    const drawer = shadow.getElementById("drawer");
    if (!bar || !drawer) return;
    // Both surfaces share the same zoom. Copy the layout width before scaling.
    drawer.style.width = getComputedStyle(bar).width;
  }

  function revealTaskInManager(task) {
    if (!task) return;
    const category = task.media_hint === "file" ? "file" : task.mode || (task.audio_only ? "audio" : task.as_gif ? "image" : "video");
    sendMsg({
      type: "UNIDL_REVEAL_TASK",
      id: task.id,
      source: task.source,
      downloadId: task.downloadId,
      category,
      filePath: Array.isArray(task.files) ? task.files[0] || "" : ""
    }).then((resp) => {
      if (!resp?.ok) {
        showToast("无法打开文件", resp?.error || "文件可能已被移动或删除", "err", 3600);
      } else if (resp?.warning) {
        showToast("已打开下载目录", resp.warning, "ok", 3400);
      }
    });
  }

  function showToast(title, detail, kind = "ok", duration = 3400, onClick = null) {
    if (!shadow) return;
    const el = shadow.getElementById("toast");
    const dot = shadow.getElementById("toast-dot");
    shadow.getElementById("toast-title").textContent = title;
    shadow.getElementById("toast-sub").textContent = detail || "";
    dot.className = `toast-dot ${kind === "err" ? "err" : kind === "busy" ? "busy" : ""}`;
    el.classList.toggle("clickable", typeof onClick === "function");
    el.onclick =
      typeof onClick === "function"
        ? () => {
            el.classList.remove("show");
            onClick();
          }
        : null;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    if (duration > 0) {
      toastTimer = setTimeout(() => {
        el.classList.remove("show");
        el.onclick = null;
      }, duration);
    }
  }

  function sendMsg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: "扩展无响应" });
        }
      });
    });
  }

  function chooseOptions(payload, badge, options = {}) {
    shadow.getElementById("toast").classList.remove("show");
    return UniDLDock.choose({ root: shadow.getElementById("root"), el, send: sendMsg, payload, badge,
      bytes: formatBytesShort, ...options });
  }

  async function showExisting(resp, payload, badgeLabel) {
    if (resp.duplicate === "saved") {
      showToast("文件已保存", "", "ok", 1100);
      const action = await chooseOptions(payload, badgeLabel, { saved: resp.existing });
      if (action === "reveal") return revealTaskInManager(resp.existing);
      if (action === "again" && payload.sniffRequest) return downloadStream(payload.sniffRequest, true);
      if (action === "again") return triggerDownload({ ...payload, forceDownload: true, options: {
        ...payload.options, remember: false
      } }, badgeLabel);
      return;
    }
    showToast("已在下载队列中", resp.existing?.title || badgeLabel, "ok", 2300);
    focusedTask = resp.existing?.id || "";
    if (!drawerOpen) shadow.getElementById("btn-drawer").click();
    await refreshState();
    const row = [...shadow.querySelectorAll("[data-row-id]")].find(n => n.dataset.rowId === resp.existing?.id);
    if (row) {
      row.scrollIntoView({ block: "nearest" });
      row.animate([{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "transparent" }], 1500);
    }
  }

  async function downloadStream(request, forceDownload = false) {
    const { stream, mode } = request;
    const label = shortStreamLabel(stream.url, stream.ext);
    showToast(mode === "audio" ? "正在提取音频" : "开始下载嗅探流", label, "busy", 0);
    const res = await sendMsg({ type: "UNIDL_DOWNLOAD_SNIFFED", ...request, forceDownload });
    if (res?.canceled) return showToast("已取消任务", "", "ok", 2200);
    if (res?.duplicate && shadow) return showExisting(res, { mode, sniffRequest: request }, label);
    if (!res?.ok) return showToast("嗅探流下载失败", UniDLView.explain(res?.error), "err", 4200);
    showToast(res.label || "已开始下载", res.detail || label, "ok", 3200);
    refreshState();
  }

  async function triggerDownload(payload, badgeLabel) {
    const modeLabel = MODE_META[payload.mode]?.label || "媒体";
    showToast(`正在处理 · ${modeLabel}`, badgeLabel || "正在解析并启动下载...", "busy", 0);
    const resp = await sendMsg({ type: "UNIDL_DROP_DOWNLOAD", payload });
    if (resp.duplicate && shadow) return showExisting(resp, payload, badgeLabel);
    if (resp.canceled) return showToast("已取消任务", "", "ok", 2200);
    if (resp.ok) {
      const clickHandler = resp.revealTask ? () => revealTaskInManager(resp.revealTask) : null;
      showToast(
        resp.label || `已开始下载 · ${modeLabel}`,
        resp.detail || `共 ${resp.count || 1} 个文件`,
        "ok",
        clickHandler ? 5000 : 3200,
        clickHandler
      );
      refreshState();
    } else {
      showToast(`${modeLabel}下载提示`, UniDLView.explain(resp.error || "未能下载该目标"), "err", 4800);
    }
  }

  function taskAction(action, label, task = {}) {
    const btn = el("button", { type: "button", className: "text-btn task-action", text: label, title: label });
    btn.onclick = async (ev) => {
      ev.stopPropagation(); // The row itself arms cancellation.
      btn.disabled = true;
      if (task.id) cancelArmUntil.delete(task.id);
      else cancelArmUntil.clear();
      const res = await sendMsg({ type: "UNIDL_TASK_ACTION", id: task.id, source: task.source, action });
      await UniDLView.copyLinks(res);
      if (!res.ok) showToast("操作失败", res.error, "err", 3800);
      else if (res.detail) showToast(label, res.detail, "ok", action === "refresh" ? 6000 : 2200);
      await refreshState();
      btn.disabled = false;
    };
    return btn;
  }

  function renderState(state) {
    if (!shadow || !state?.ok) return;
    lastState = state;
    // A delayed task poll may carry an old theme. Storage events own live changes.

    const isBoost = state.engineMode === "boost";
    const unavailable = state.engineMode === "unavailable";
    const dot = shadow.getElementById("mode-dot");
    dot.className = `mode-dot ${isBoost ? "boost" : ""}`;
    dot.title = isBoost
      ? `本地加速已自动连接 (udl v${state.daemon?.version || ""})`
      : unavailable ? state.connectionError : `独立模式（零配置浏览器内置引擎 · 已嗅探 ${state.sniffedCount || 0} 条流）`;

    const badge = shadow.getElementById("active-badge");
    if (state.activeCount > 0) {
      badge.textContent = String(state.activeCount);
      badge.classList.add("show");
    } else {
      badge.classList.remove("show");
    }

    const chip = shadow.getElementById("status-chip");
    chip.className = `status-chip ${isBoost ? "boost" : "standalone"}`;
    chip.textContent = isBoost
      ? `● 本地加速 v${state.daemon?.version || ""}`
      : unavailable ? "● 服务未连接" : `● 独立模式 · 嗅探 ${state.sniffedCount || 0} 流`;
    chip.title = state.connectionError || "";

    // Version mismatch / remote update alert
    const alertInfo = state.versionMismatch || state.remoteUpdate || null;
    const alertEl = shadow.getElementById("ver-alert");
    const alertTxt = shadow.getElementById("ver-alert-text");
    const alertAction = shadow.getElementById("ver-alert-action");
    const alertDot = shadow.getElementById("update-dot");
    const showAlert = Boolean(alertInfo && !alertInfo.dismissed && alertInfo.key !== dismissedAlertKey);
    alertDot.classList.toggle("show", showAlert && !state.activeCount);
    alertEl.classList.toggle("show", showAlert);
    if (showAlert) {
      const open = alertInfo.action ? async () => {
        const result = await sendMsg({ type: "UNIDL_OPEN_UPDATE", action: alertInfo.action });
        if (!result.ok) showToast("请手动打开", result.error, "err", 7000);
      } : null;
      alertTxt.textContent = alertInfo.message;
      alertAction.hidden = !open;
      alertAction.textContent = alertInfo.label;
      alertAction.onclick = open;
      if (alertInfo.announce && !shadow.getElementById("toast").classList.contains("show")) {
        const title = alertInfo.kind === "reload" ? "插件文件已就绪"
          : alertInfo.kind === "daemon_outdated" ? "本机服务版本较旧" : "插件有可用更新";
        showToast(open ? title + " · " + alertInfo.label : title, alertInfo.message, "ok", 6200, open);
      }
    }

    // Render sniffed streams list for current page (pure DOM, zero innerHTML)
    const streams = Array.isArray(state.sniffedStreams) ? state.sniffedStreams : [];
    const sniffSec = shadow.getElementById("sniff-section");
    const sniffCountEl = shadow.getElementById("sniff-count");
    const sniffList = shadow.getElementById("sniff-list");
    if (sniffSec && sniffList && sniffCountEl) {
      sniffSec.classList.toggle("show", streams.length > 0);
      sniffCountEl.textContent = String(streams.length);
      sniffList.classList.toggle("collapsed", !sniffExpanded);
      const streamKey = JSON.stringify([streams, state.sniffedTabId, state.sniffedTabUrl]);
      if (sniffList._streams !== streamKey) {
        sniffList._streams = streamKey;
        sniffList.replaceChildren();
        for (const s of streams.slice(0, 12)) {
          const kindLabel = s.kind === "hls" ? "HLS" : (s.ext || s.kind || "MEDIA").toUpperCase().slice(0, 5);
          const sizeStr = formatBytesShort(s.size);
          const hostStr = shortHost(s.url);
          const metaStr = [sizeStr || (s.kind === "hls" ? "M3U8 流" : "直链"), hostStr].filter(Boolean).join(" · ");

          const dlBtn = el("button", { className: "mini-btn primary", type: "button", text: "下载" });
          const start = mode => downloadStream({ stream: s, mode, pageUrl: location.href, title: document.title });
          dlBtn.onclick = () => start(s.kind === "audio" ? "audio" : s.kind === "gif" ? "image" : "video");
          const acts = [dlBtn];
          if (s.kind === "video" || s.kind === "hls") {
            const audBtn = el("button", { className: "mini-btn", type: "button", text: "音频", title: "仅提取音轨" });
            audBtn.onclick = () => start("audio");
            acts.push(audBtn);
          }

          const copyBtn = el("button", { className: "mini-btn", type: "button", text: "复制", title: "复制媒体流直链" });
          copyBtn.onclick = async () => {
            try {
              await navigator.clipboard.writeText(s.url);
              showToast("已复制媒体流链接", shortStreamLabel(s.url, s.ext), "ok", 2200);
            } catch {
              showToast("复制失败", "请确认页面允许剪贴板访问", "err", 2600);
            }
          };
          acts.push(copyBtn);

          const item = el("div", { className: "sniff-item", title: s.url }, [
            el("span", { className: `sniff-kind ${s.kind || "video"}`, text: kindLabel }),
            el("div", { className: "sniff-info" }, [
              el("div", { className: "sniff-name", text: shortStreamLabel(s.url, s.ext) }),
              el("div", { className: "sniff-meta", text: metaStr })
            ]),
            el("div", { className: "sniff-acts" }, acts)
          ]);
          sniffList.appendChild(item);
        }
      }
    }

    // Sync mode preference segments
    const pref = state.settings?.modePref || "auto";
    shadow.querySelectorAll(".seg[data-pref]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.pref === pref);
    });

    // Render recent tasks (pure DOM APIs, zero innerHTML for Trusted Types compatibility)
    const listEl = shadow.getElementById("task-list");
    const rows = UniDLView.reconcile(listEl);
    const tasks = [...(state.tasks || [])];
    const selected = focusedTask && tasks.findIndex(t => t.id === focusedTask);
    if (selected >= 8) tasks.unshift(...tasks.splice(selected, 1));
    const bulk = shadow.getElementById("task-bulk");
    bulk.replaceChildren();
    const items = tasks.flatMap(t => t.children || [t]);
    if (items.filter(t => t.can_pause).length > 1) bulk.append(taskAction("pause-all", "全部暂停"));
    if (items.filter(t => t.can_resume).length > 1) bulk.append(taskAction("resume-all", "全部继续"));
    if (!tasks.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "单击框选 · 拖动下载 · Shift 选格式 · Ctrl 选目录";
      listEl.replaceChildren(empty);
      return;
    }
    const now = Date.now();
    for (const [k, exp] of cancelArmUntil) {
      if (exp <= now) cancelArmUntil.delete(k);
    }
    const statusText = { queued: "排队", running: "下载中", pausing: "暂停中", paused: "已暂停", done: "完成", failed: "失败", canceled: "已取消" };
    for (const t of tasks.slice(0, 8).flatMap(t => t.children && expandedGallery === t.id ? [t, ...t.children] : [t])) {
      const group = t.source === "gallery";
      const isActive = !group && ["queued", "running", "pausing", "paused"].includes(t.status);
      const isDone = !group && t.status === "done";
      const isArmed = isActive && (cancelArmUntil.get(t.id) || 0) > Date.now();

      if (rows.reuse(t, isArmed, expandedGallery === t.id, isBoost)) continue;
      const row = document.createElement("div");
      row.className = `task-item${isDone || isActive ? " clickable" : ""}${isDone ? " done" : ""}${isArmed ? " armed" : ""}`;
      if (group && t.children?.length) {
        row.classList.add("clickable");
        row.title = expandedGallery === t.id ? "收起明细" : "展开明细";
        row.onclick = () => {
          expandedGallery = expandedGallery === t.id ? "" : t.id;
          renderState(lastState);
        };
      } else if (isDone) {
        row.title = "点击打开文件管理器查看文件";
      } else if (isActive) {
        row.title = isArmed ? "再次点击以取消此任务" : "点击两次取消此任务";
      }

      const top = document.createElement("div");
      top.className = "task-top";
      const name = document.createElement("div");
      name.className = "task-name";
      const file = t.media_hint === "file" || t.mode === "file";
      name.textContent = t.title || (file ? shortStreamLabel(t.url || "", "文件") : t.url) || (file ? "文件" : "媒体");
      if (group && t.children?.length) name.textContent = (expandedGallery === t.id ? "▾ " : "▸ ") + t.title;
      name.title = t.url || "";
      const st = document.createElement("span");
      st.className = `task-st ${isArmed ? "armed" : t.status || "running"}`;
      const pct = isActive && t.status !== "queued" && typeof t.progress === "number" ? ` ${Math.round(t.progress)}%` : "";
      st.textContent = isArmed ? "再点取消" : t.partial && t.status === "failed" ? "部分失败" : (statusText[t.status] || t.status) + pct;
      top.appendChild(name);
      top.appendChild(st);
      if (t.can_pause) top.append(taskAction("pause", "暂停", t));
      if (t.can_resume) top.append(taskAction("resume", "继续", t));
      if (t.can_retry && !t.refresh_pending) top.append(taskAction("retry", group ? "重试失败项" : "重试", t));
      if (t.can_refresh || t.refresh_pending) top.append(taskAction("refresh", t.refresh_pending ? "取消换链" : "换链接", t));

      const sub = document.createElement("div");
      sub.className = "task-sub";
      const srcTag = file ? "文件" : t.source === "boost" ? "本地加速" : "独立模式";
      if (group) {
        sub.textContent = t.message;
      } else if (t.refresh_pending) {
        sub.textContent = file ? "请在 30 秒内再次点击同一文件的链接" : "请在 30 秒内回到原页面，重新拖到同一媒体";
      } else if (t.status === "failed") {
        sub.textContent = UniDLView.explain(t.error);
      } else if (isDone) {
        sub.textContent = `${srcTag} · 点击在文件管理器中查看`;
      } else if (isActive) {
        sub.textContent = isArmed
          ? "已选中，再次点击立即取消"
          : t.message || `${srcTag} · ${t.engine_used || "auto"} · 点两次取消`;
      } else {
        sub.textContent = `${srcTag} · ${t.engine_used || "auto"}${t.message ? " · " + t.message : ""}`;
      }

      sub.title = isActive ? sub.textContent + " · 点击两次取消任务" : sub.textContent;
      if (isDone) {
        row.onclick = () => revealTaskInManager(t);
      } else if (isActive) {
        row.onclick = async () => {
          const until = cancelArmUntil.get(t.id) || 0;
          if (until > Date.now()) {
            cancelArmUntil.delete(t.id);
            const res = await sendMsg({ type: "UNIDL_CANCEL_TASK", id: t.id, source: t.source });
            if (res.ok) showToast("已取消任务", t.title || t.url || "", "ok", 2200);
            else showToast("未能取消任务", res.error, "err", 3200);
            refreshState();
          } else {
            cancelArmUntil.set(t.id, Date.now() + 2600);
            if (lastState) renderState(lastState);
            setTimeout(() => {
              if ((cancelArmUntil.get(t.id) || 0) <= Date.now()) {
                cancelArmUntil.delete(t.id);
                if (isOpen && lastState) renderState(lastState);
              }
            }, 2650);
          }
        };
      }
      row.appendChild(top);
      row.appendChild(sub);
      if (group && t.failedLinks && expandedGallery === t.id) {
        const actions = el("div", { className: "group-actions" }, [taskAction("links", "复制失败链接", t)]);
        if (isBoost && t.can_retry && t.batch) actions.append(taskAction("retry-local", "用本机重试", t));
        row.append(actions);
      }
      rows.add(row, t);
    }
    rows.done();
  }

  async function refreshState(force = false, passive = false) {
    if (!isOpen) return;
    const current = shadow;
    const state = await sendMsg({ type: "UNIDL_GET_STATE", force, passive });
    if (state?.ok && current === shadow) { renderState(state); pollTimer?.schedule(); }
  }

  // -------------------------------------------------------------------------
  // Drag-to-Element Controller
  // -------------------------------------------------------------------------

  // A short, tapered stroke. Sample at most once per paint. Expiration is
  // independent of hit testing so a stationary pointer costs no extra DOM reads.
  function makeTrail(root, x, y) {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;
    const count = 15, lifetime = 185;
    const trace = svgIcon("0 0 1 1", 1, Array.from({ length: count }, () => ["path", {}]));
    trace.setAttribute("class", "drag-trail");
    trace.setAttribute("aria-hidden", "true");
    root.appendChild(trace);
    const points = [{ x, y, t: performance.now() }];
    let frame = 0;
    function paint() {
      frame = 0;
      const cutoff = performance.now() - lifetime;
      while (points.length && points[0].t <= cutoff) points.shift();
      for (let i = 0; i < count; i++) {
        const path = trace.children[i];
        const a = points[i], b = points[i + 1];
        if (!b) {
          path.removeAttribute("d");
          continue;
        }
        const prev = points[i - 1] || a;
        const end = i + 2 === points.length ? b : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const k = Math.min(1, (b.t - cutoff) / lifetime) * Math.sqrt((i + 1) / (points.length - 1));
        path.setAttribute("d", "M" + (prev.x + a.x) / 2 + " " + (prev.y + a.y) / 2 +
          " Q" + a.x + " " + a.y + " " + end.x + " " + end.y);
        path.setAttribute("stroke-width", String(1 + 4 * k));
        path.setAttribute("opacity", String(0.87 * k));
      }
      if (points.length > 1) frame = requestAnimationFrame(paint);
    }
    return {
      move(x, y) {
        points.push({ x, y, t: performance.now() });
        if (points.length > count + 1) points.shift();
        if (!frame) frame = requestAnimationFrame(paint);
      },
      stop() {
        if (frame) cancelAnimationFrame(frame);
        trace.remove();
      }
    };
  }

  function submitDrop(target, label, event = {}) {
    const shift = event.shiftKey, ctrl = event.ctrlKey || event.metaKey;
    const submit = async payload => {
      if (!payload || !shadow) return;
      if (shift) {
        payload.options = await chooseOptions(payload, target.badge, { ctrl });
        if (!payload.options || !shadow) return;
      } else if (ctrl) payload.options = { chooseDir: true };
      if (payload.options?.chooseDir) {
        // Keep captures local to this tab until a destination is confirmed.
        showToast("正在准备保存位置", target.badge, "busy", 0);
        const { mode, pageUrl, url } = payload;
        const info = await sendMsg({ type: "UNIDL_OPTIONS", directory: true, payload: { mode, pageUrl, url } });
        if (!shadow) return;
        if (!info.ok) return showToast("无法选择目录", info.error, "err", 4200);
        if (info.directory) {
          const outputDir = await chooseOptions(payload, target.badge, { directory: info.directory });
          if (!outputDir || !shadow) return;
          Object.assign(payload.options, { chooseDir: false, outputDir, localEndpoint: info.directory.endpoint });
        }
      }
      return triggerDownload(payload, target.badge);
    };
    const fail = err => showToast(label + "捕获失败", err.message || String(err), "err", 4200);
    try {
      const result = prepareDrop(target);
      if (result?.then) {
        showToast("正在识别 · " + label, target.badge, "busy", 0);
        result.then(submit).catch(fail);
      } else if (result) submit(result).catch(fail);
    } catch (err) { fail(err); }
  }

  function setBox(node, box) {
    Object.assign(node.style, {
      left: box.left + "px", top: box.top + "px",
      width: box.width + "px", height: box.height + "px"
    });
  }

  async function submitRegion(selected, mode) {
    const size = selected.length;
    if (size === 1) return submitDrop(selected[0], MODE_META[mode].label);
    const selectedAt = Date.now();
    // Read live frames immediately. Do not hold multiple large network transfers open.
    const jobs = selected.map(target => {
      try {
        return Promise.resolve(prepareDrop(target)).catch(error => ({ error }));
      } catch (error) { return { error }; }
    });
    let accepted = 0, problem = "", selectionDetail = "";
    showToast("正在提交 " + size + " 项" + MODE_META[mode].label, "按框选顺序加入队列", "busy", 0);
    for (let i = 0; i < size; i++) {
      const payload = await jobs[i];
      jobs[i] = null;
      const regionError = payload.error && (payload.error.message || "读取失败，请重新框选");
      if (regionError) problem ||= regionError;
      const res = await sendMsg({ type: "UNIDL_DROP_DOWNLOAD",
        payload: { ...(regionError ? { mode, regionError } : payload), regionIndex: i + 1, regionCount: size, selectedAt } });
      if (res.ok) accepted++;
      else problem ||= res.error || "部分资源暂时无法下载";
      if (res.selectionDetail) selectionDetail = res.selectionDetail;
    }
    if (shadow) {
      showToast("框选提交 " + accepted + " / " + size + " 项",
        problem || selectionDetail || "展开任务列表可查看进度", problem ? "err" : "ok", 4200);
      refreshState();
    }
  }

  function beginRegion(pill) {
    const mode = pill.dataset.mode;
    const meta = MODE_META[mode];
    const root = shadow.getElementById("root");
    const count = el("strong", { id: "region-count", "aria-live": "polite" });
    const hint = el("small", { text: "按住拖动框选，松手下载" });
    const hud = el("div", { className: "region-hud" }, [
      el("span", { className: "ghost-icon" }, [pill.querySelector("svg").cloneNode(true)]),
      el("div", {}, [el("span", { text: "框选" + meta.label }), count, hint]),
      el("kbd", { text: "Esc 取消" })
    ]);
    const cross = el("div", { className: "region-cross", hidden: true });
    const box = el("div", { className: "region-box" });
    const layer = el("div", { id: "region-layer", className: "region-layer" }, [box, cross, hud]);
    root.style.setProperty("--drag", meta.color);
    root.style.setProperty("--drag-light", meta.light);
    root.classList.add("selecting");
    root.appendChild(layer);
    const controller = new AbortController();
    const events = { capture: true, signal: controller.signal };
    let start = null, items = [], raf = 0, x = 0, y = 0;

    function cancel() {
      controller.abort();
      if (raf) cancelAnimationFrame(raf);
      layer.remove();
      root.classList.remove("selecting");
      cancelActiveDrag = null;
    }
    function stop(e) {
      if (e.cancelable) e.preventDefault();
      e.stopImmediatePropagation();
    }
    function at(e) {
      x = Math.max(0, Math.min(innerWidth, e.clientX));
      y = Math.max(0, Math.min(innerHeight, e.clientY));
    }
    function draw() {
      raf = 0;
      cross.hidden = false;
      cross.style.transform = "translate3d(" + x + "px," + y + "px,0)";
      if (y < 104) hud.classList.add("low");
      else if (y > 154) hud.classList.remove("low");
      if (!start) return;
      const left = Math.min(x, start.x), top = Math.min(y, start.y);
      const width = Math.abs(start.x - x), height = Math.abs(start.y - y);
      const active = width >= 3 && height >= 3;
      layer.classList.toggle("drawing", active);
      setBox(box, { left, top, width, height });
      const picks = new Map();
      let blocked = null;
      for (const item of items) {
        const r = item.rect;
        if (!active || !item.node.isConnected || r.left >= left + width || r.right <= left ||
            r.top >= top + height || r.bottom <= top) {
          if (item.mark) item.mark.hidden = true;
          continue;
        }
        if (item.target.blocked) {
          blocked ||= item.target;
          continue;
        }
        if (!picks.has(item.identity)) picks.set(item.identity, { n: picks.size + 1, target: item.target });
        if (!item.mark) {
          item.mark = el("div", { className: "region-target" });
          setBox(item.mark, r);
          layer.insertBefore(item.mark, cross);
        }
        item.mark.hidden = false;
        const number = String(picks.get(item.identity).n);
        if (item.mark.dataset.number !== number) item.mark.dataset.number = number;
      }
      const text = "已选 " + picks.size + " 项";
      const detail = picks.size ? "松手下载选中项" : blocked?.badge || "拖过需要保存的媒体";
      if (count.textContent !== text) count.textContent = text;
      if (hint.textContent !== detail) hint.textContent = detail;
      return { selected: Array.from(picks.values(), p => p.target), blocked };
    }
    cancelActiveDrag = cancel;
    window.addEventListener("pointerdown", e => {
      stop(e);
      if (e.button !== 0 || start) return;
      at(e);
      start = { x, y, id: e.pointerId };
      if (e.isTrusted) {
        try { layer.setPointerCapture(e.pointerId); } catch { /* pointer lost */ }
      }
      try { items = regionCandidates(mode); }
      catch {
        cancel();
        showToast("暂时无法框选", "请重新框选，或拖到单个媒体上下载", "err");
        return;
      }
      if (!raf) raf = requestAnimationFrame(draw);
    }, events);
    window.addEventListener("pointermove", e => {
      if (start && start.id !== e.pointerId) return;
      stop(e);
      at(e);
      if (!raf) raf = requestAnimationFrame(draw);
    }, events);
    window.addEventListener("pointerup", e => {
      stop(e);
      if (!start || e.pointerId !== start.id || e.button !== 0) return;
      at(e);
      if (raf) cancelAnimationFrame(raf);
      const { selected, blocked } = draw();
      cancel();
      if (selected.length) submitRegion(selected, mode);
      else if (blocked) showToast(blocked.badge, blocked.blocked, "err", 4800);
      else showToast("未选中" + meta.label, "单击按钮重新框选", "ok", 2100);
    }, events);
    window.addEventListener("keydown", e => {
      if (e.key === "Escape") { stop(e); cancel(); }
    }, events);
    window.addEventListener("contextmenu", e => { stop(e); cancel(); }, events);
    window.addEventListener("wheel", stop, { ...events, passive: false });
    window.addEventListener("scroll", () => { if (start) cancel(); }, events);
    for (const type of ["blur", "resize", "pointercancel"]) window.addEventListener(type, cancel, events);
  }

  function setupActionPillDrag(pill) {
    const mode = pill.dataset.mode;
    const meta = MODE_META[mode];

    pill.addEventListener("click", ev => {
      // A physical press is already handled by pointerup. Keyboard activation
      // has no pointer sequence and should enter the same area picker.
      if (!ev.detail && !cancelActiveDrag && isOpen) beginRegion(pill);
    });

    pill.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || cancelActiveDrag) return;
      ev.preventDefault();
      ev.stopPropagation();

      const startX = ev.clientX;
      const startY = ev.clientY;
      let dragging = false;
      let currentTarget = null;
      let rafId = null;
      let lastX = startX;
      let lastY = startY;

      const dock = shadow.getElementById("dock");
      const cancelLabel = shadow.getElementById("cancel-label");
      const ghost = shadow.getElementById("ghost");
      const detail = shadow.getElementById("ghost-detail");
      const action = shadow.getElementById("ghost-action");
      const root = shadow.getElementById("root");
      let trail = null;
      let previewWidth = 0, previewHeight = 0, tagWidth = 0;
      const hl = shadow.getElementById("highlight");
      const hlTag = shadow.getElementById("hl-tag");
      const tip = shadow.getElementById("tip");
      if (tip) tip.classList.add("hidden");

      const positionPreview = (description, blocked = false) => {
        const hint = meta.label + (blocked ? " · 无法直接下载" : description ? " · 松手下载" : " · 拖到媒体或帖子");
        if (!previewWidth || detail.textContent !== description || action.textContent !== hint) {
          ghost.classList.toggle("waiting", !description);
          detail.textContent = description;
          action.textContent = hint;
          previewWidth = ghost.offsetWidth;
          previewHeight = ghost.offsetHeight;
        }
        const place = (point, extent, limit) => Math.max(8, Math.min(limit - extent - 8,
          point + extent + 24 <= limit ? point + 16 : point - extent - 14));
        const x = place(lastX, previewWidth, innerWidth), y = place(lastY, previewHeight, innerHeight);
        ghost.style.transform = "translate3d(" + x + "px," + y + "px,0)";
      };

      const updateHighlight = () => {
        rafId = null;
        if (!dragging) return;
        currentTarget = null;
        const bounds = dock.getBoundingClientRect();
        const overDock = lastX >= bounds.left && lastX <= bounds.right &&
                         lastY >= bounds.top && lastY <= bounds.bottom;
        dock.classList.toggle("over-cancel", overDock);
        ghost.classList.toggle("show", !overDock);
        const label = overDock ? "松手取消" : "拖动到此处取消";
        if (cancelLabel.textContent !== label) cancelLabel.textContent = label;
        if (overDock) {
          hl.classList.remove("show");
          return;
        }
        const resolved = resolveTargetAtPoint(lastX, lastY, mode);
        if (!resolved?.rect || resolved.rect.width < 2 || resolved.rect.height < 2) {
          hl.classList.remove("show");
          positionPreview("");
          return;
        }

        currentTarget = resolved;
        const r = resolved.rect;
        const left = Math.max(0, r.left), top = Math.max(0, r.top);
        const bottom = Math.min(innerHeight, r.top + r.height);
        hl.style.left = left + "px";
        hl.style.top = top + "px";
        hl.style.width = Math.min(innerWidth - left, r.left + r.width - left) + "px";
        hl.style.height = (bottom - top) + "px";
        hlTag.classList.toggle("below", top < 38 && bottom <= innerHeight - 38);
        hlTag.classList.toggle("inside", top < 38 && bottom > innerHeight - 38);
        hl.classList.remove("pulse");
        hl.classList.add("show");
        if (!tagWidth || hlTag.textContent !== resolved.badge) {
          hlTag.textContent = resolved.badge;
          tagWidth = hlTag.offsetWidth;
        }
        hlTag.style.left = Math.min(Math.max(8 - left, 0), innerWidth - 8 - left - tagWidth) + "px";
        positionPreview(resolved.blocked || describeDrop(resolved), !!resolved.blocked);
      };

      const cleanup = () => {
        if (rafId !== null) cancelAnimationFrame(rafId);
        trail?.stop();
        cancelActiveDrag = null;
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("blur", cancelDrag);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("contextmenu", onCancel, true);
        dock.classList.remove("dragging-action", "over-cancel");
        cancelLabel.textContent = "拖动到此处取消";
        ghost.classList.remove("show");
        if (pill.hasPointerCapture?.(ev.pointerId)) pill.releasePointerCapture(ev.pointerId);
      };

      const cancelDrag = () => {
        dragging = false;
        currentTarget = null;
        hl.classList.remove("show");
        cleanup();
      };

      const beginDrag = () => {
        dragging = true;
        root.style.setProperty("--drag", meta.color);
        root.style.setProperty("--drag-light", meta.light);
        shadow.getElementById("ghost-icon").replaceChildren(pill.querySelector("svg").cloneNode(true));
        dock.classList.add("dragging-action");
        hl.classList.remove("pulse", "show");
      };
      const onMove = (mev) => {
        if (mev.pointerId !== ev.pointerId) return;
        lastX = mev.clientX;
        lastY = mev.clientY;
        if (!dragging) {
          if (Math.hypot(lastX - startX, lastY - startY) < 6) return;
          beginDrag();
          trail = makeTrail(root, startX, startY);
          // Keep pointer-up on the original button even when crossing an iframe.
          if (ev.isTrusted) {
            try { pill.setPointerCapture(ev.pointerId); } catch { /* pointer already released */ }
          }
        }
        if (rafId === null) rafId = requestAnimationFrame(() => {
          trail?.move(lastX, lastY);
          updateHighlight();
        });
      };

      const onUp = (uev) => {
        if (uev.pointerId !== ev.pointerId) return;
        uev.preventDefault();
        uev.stopPropagation();
        // The release can beat the scheduled frame, including a drag back to the bar.
        if (rafId !== null) cancelAnimationFrame(rafId);
        lastX = uev.clientX;
        lastY = uev.clientY;
        if (!dragging && Math.hypot(lastX - startX, lastY - startY) >= 6) beginDrag();
        try {
          if (dragging) updateHighlight();
        } finally {
          cleanup();
        }
        const dropTarget = currentTarget;

        if (!dragging) {
          hl.classList.remove("show");
          beginRegion(pill);
          return;
        }

        if (!dropTarget) {
          hl.classList.remove("show");
          return;
        }

        if (dropTarget.blocked) {
          hl.classList.remove("show");
          showToast(dropTarget.badge, dropTarget.blocked, "err", 4800);
          return;
        }

        // Visual drop confirmation pulse
        hl.classList.add("pulse");
        setTimeout(() => { if (hl.classList.contains("pulse")) hl.classList.remove("show", "pulse"); }, 250);

        submitDrop(dropTarget, meta.label, uev);
      };

      const onCancel = (cev) => {
        if (cev.type === "pointercancel" && cev.pointerId !== ev.pointerId) return;
        if (cev.type === "contextmenu") cev.preventDefault();
        cancelDrag();
      };

      const onKey = (kev) => {
        if (kev.key === "Escape") {
          kev.preventDefault();
          cancelDrag();
        }
      };

      cancelActiveDrag = cancelDrag;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("blur", cancelDrag);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("contextmenu", onCancel, true);
    });
  }

  function setupGripDrag(grip) {
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startRight = dockPos.right;
      const startTop = dockPos.top;

      const onMove = (mev) => {
        const dx = mev.clientX - startX;
        const dy = mev.clientY - startY;
        dockPos = { right: startRight - dx, top: startTop + dy };
        applyDockPosition();
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        const saved = { right: Math.round(dockPos.right), top: Math.round(dockPos.top) };
        chrome.storage?.local?.set({ dockPos: saved }).catch?.(() => {});
      };
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
    });
  }

  // -------------------------------------------------------------------------
  // Pure DOM / SVG Helpers (Zero innerHTML -> 100% Trusted Types CSP Safe)
  // -------------------------------------------------------------------------

  const SVG_NS = "http://www.w3.org/2000/svg";

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function svgIcon(viewBox, size, shapes, strokeWidth = "2", filled = false) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", filled ? "currentColor" : "none");
    if (!filled) {
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", String(strokeWidth));
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
    }
    for (const [tag, attrs] of shapes) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      svg.appendChild(n);
    }
    return svg;
  }

  // -------------------------------------------------------------------------
  // Mount / Unmount Dock
  // -------------------------------------------------------------------------

  function mountDock({ theme, dockPos: initialPos }) {
    if (hostEl && hostEl.isConnected) return;
    if (hostEl && !hostEl.isConnected) unmountDock();

    let themeReady = ["light", "dark", "auto"].includes(theme);
    if (themeReady) currentThemePref = theme;
    if (initialPos) dockPos = initialPos;
    const newHost = document.createElement("uni-dl-dock");
    newHost.id = HOST_ID;
    newHost.style.cssText =
      "position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;";

    // Legacy toggles without a preference must not paint in the system theme first.
    if (!themeReady) newHost.style.setProperty("visibility", "hidden", "important");
    const newShadow = newHost.attachShadow({ mode: "closed" });
    const styleEl = document.createElement("style");
    styleEl.textContent = DOCK_STYLES;
    newShadow.appendChild(styleEl);

    const gripSvg = svgIcon(
      "0 0 16 16",
      12,
      [
        ["circle", { cx: 5, cy: 4, r: 1.3 }],
        ["circle", { cx: 11, cy: 4, r: 1.3 }],
        ["circle", { cx: 5, cy: 8, r: 1.3 }],
        ["circle", { cx: 11, cy: 8, r: 1.3 }],
        ["circle", { cx: 5, cy: 12, r: 1.3 }],
        ["circle", { cx: 11, cy: 12, r: 1.3 }]
      ],
      "0",
      true
    );
    gripSvg.setAttribute("opacity", "0.65");

    const videoSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["rect", { x: 2.5, y: 5, width: 19, height: 14, rx: 2.5 }],
        ["polygon", { points: "10 9 15.5 12 10 15 10 9", fill: "currentColor", stroke: "none" }]
      ],
      "2.1"
    );

    const audioSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["path", { d: "M9 18V5l12-2v13" }],
        ["circle", { cx: 6, cy: 18, r: 3 }],
        ["circle", { cx: 18, cy: 16, r: 3 }]
      ],
      "2.1"
    );

    const imageSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["rect", { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }],
        ["circle", { cx: 8.5, cy: 9.5, r: 1.5 }],
        ["path", { d: "M21 15.5 16 10.5 6 20" }]
      ],
      "2.1"
    );

    const drawerSvg = svgIcon("0 0 24 24", 14, [["path", { d: "M4 7h16M4 12h16M4 17h10" }]], "2");
    const closeSvg = svgIcon("0 0 24 24", 14, [["path", { d: "M18 6 6 18M6 6l12 12" }]], "2.1");
    const dirSvg = svgIcon(
      "0 0 24 24",
      14,
      [["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }]],
      "1.9"
    );
    const gearSvg = svgIcon(
      "0 0 24 24",
      14,
      [
        ["circle", { cx: 12, cy: 12, r: 3 }],
        [
          "path",
          {
            d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          }
        ]
      ],
      "1.9"
    );

    const root = el("div", { id: "root", className: "root", dataset: { theme: detectTheme(currentThemePref) } }, [
      el("div", { id: "highlight", className: "highlight" }, [el("span", { id: "hl-tag", className: "hl-tag" })]),
      el("div", { id: "ghost", className: "ghost" }, [
        el("span", { id: "ghost-icon", className: "ghost-icon" }),
        el("span", { className: "ghost-copy" }, [
          el("span", { id: "ghost-detail" }),
          el("span", { id: "ghost-action" })
        ])
      ]),
      el("div", { id: "dock", className: "dock" }, [
        el("div", { className: "cancel-zone" }, [
          svgIcon("0 0 24 24", 16, [
            ["circle", { cx: 12, cy: 12, r: 9 }],
            ["path", { d: "M9 9l6 6m0-6-6 6" }]
          ], "2"),
          el("span", { id: "cancel-label", text: "拖动到此处取消" })
        ]),
        el("div", { id: "bar", className: "bar" }, [
          el("div", { id: "grip", className: "grip", title: "按住移动工具条" }, [
            gripSvg,
            el("span", { id: "mode-dot", className: "mode-dot", title: "检测模式中..." })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "video" }, title: "单击框选视频 · 拖到视频或作品卡片上下载 · Shift 选格式 · Ctrl 选目录" }, [
            videoSvg,
            el("span", { text: "视频" })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "audio" }, title: "单击框选音频 · 拖到视频上提取音轨 · Shift 选格式 · Ctrl 选目录" }, [
            audioSvg,
            el("span", { text: "音频" })
          ]),
          el("button", { className: "pill", type: "button", dataset: { mode: "image" }, title: "单击框选图片 · 拖到视频上截取当前帧，拖到动图上保存完整动画 · Shift 选格式 · Ctrl 选目录" }, [
            imageSvg,
            el("span", { text: "图片" })
          ]),
          el("span", { className: "sep" }),
          el("button", { id: "btn-theme", className: "icon-btn", type: "button", title: "切换暗夜模式" }, [
            createThemeIcon(detectTheme(currentThemePref))
          ]),
          el("button", { id: "btn-drawer", className: "icon-btn", type: "button", title: "队列、嗅探流、批量粘贴与引擎切换" }, [
            drawerSvg,
            el("span", { id: "active-badge", className: "badge-num" }),
            el("span", { id: "update-dot", className: "alert-dot" })
          ]),
          el("button", { id: "btn-close", className: "icon-btn", type: "button", title: "收起（点击扩展图标或 Alt+Shift+D 重新唤起）" }, [
            closeSvg
          ])
        ]),
        el("div", { id: "tip", className: "tip", text: "单击框选 · 拖动下载 · Shift 选格式 · Ctrl 选目录" }),
        el("div", { id: "drawer", className: "drawer" }, [
          el("div", { className: "drawer-head" }, [
            el("span", { id: "status-chip", className: "status-chip", text: "● 检测中..." }),
            el("div", { className: "mini-actions" }, [
              el("button", { id: "btn-open-dir", className: "icon-btn", type: "button", title: "打开下载文件夹" }, [dirSvg]),
              el("button", { id: "btn-open-panel", className: "icon-btn", type: "button", title: "打开完整管理面板与设置" }, [gearSvg])
            ])
          ]),
          el("div", { id: "ver-alert", className: "ver-alert" }, [
            el("span", { id: "ver-alert-text", className: "ver-alert-text" }),
            el("button", { id: "ver-alert-action", className: "ver-alert-action", type: "button" }),
            el("button", { id: "btn-dismiss-alert", className: "ver-alert-close", type: "button", title: "忽略本次提醒", text: "×" })
          ]),
          el("div", { className: "seg-bar", role: "tablist", "aria-label": "下载引擎模式" }, [
            el("button", { className: "seg active", type: "button", dataset: { pref: "auto" }, text: "自动切换" }),
            el("button", { className: "seg", type: "button", dataset: { pref: "standalone" }, text: "纯浏览器" }),
            el("button", { className: "seg", type: "button", dataset: { pref: "local" }, text: "本机加速" })
          ]),
          el("div", { className: "batch-box" }, [
            el("textarea", { id: "batch-text", placeholder: "批量粘贴链接或抖音/小红书/B站分享文案..." }),
            el("div", { className: "batch-row" }, [
              el("button", { id: "btn-batch-video", className: "btn primary", type: "button", text: "批量下载" }),
              el("button", { id: "btn-batch-audio", className: "btn", type: "button", text: "仅音频" })
            ])
          ]),
          el("div", { id: "sniff-section", className: "sniff-section" }, [
            el("div", { className: "tasks-head" }, [
              el("button", { id: "btn-sniff-toggle", className: "sniff-toggle", type: "button" }, [
                el("span", { text: "本页已嗅探流" }),
                el("span", { id: "sniff-count", className: "sniff-pill", text: "0" })
              ]),
              el("button", { id: "btn-clear-sniff", className: "text-btn", type: "button", text: "清空" })
            ]),
            el("div", { id: "sniff-list", className: "sniff-list" })
          ]),
          el("div", { className: "tasks-head" }, [
            el("span", { text: "最近任务" }),
            el("span", { id: "task-bulk", className: "mini-actions" }),
            el("button", { id: "btn-clear", className: "text-btn", type: "button", text: "清空已完成" })
          ]),
          el("div", { id: "task-list", className: "task-list" })
        ])
      ]),
      el("div", { id: "toast", className: "toast" }, [
        el("span", { id: "toast-dot", className: "toast-dot" }),
        el("div", { className: "toast-body" }, [
          el("div", { id: "toast-title", className: "toast-title" }),
          el("div", { id: "toast-sub", className: "toast-sub" })
        ])
      ])
    ]);

    newShadow.appendChild(root);
    (document.documentElement || document.body).appendChild(newHost);
    hostEl = newHost;
    shadow = newShadow;
    applyDockPosition();

    // Wire draggable action buttons
    shadow.querySelectorAll(".pill[data-mode]").forEach(setupActionPillDrag);
    setupGripDrag(shadow.getElementById("grip"));

    shadow.getElementById("btn-close").onclick = () => unmountDock();

    shadow.getElementById("btn-theme").onclick = async () => {
      const next = detectTheme(currentThemePref) === "dark" ? "light" : "dark";
      applyTheme(next);
      await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { theme: next } });
    };

    shadow.getElementById("btn-drawer").onclick = () => {
      drawerOpen = !drawerOpen;
      if (!drawerOpen) focusedTask = "";
      if (drawerOpen) syncDrawerWidth();
      shadow.getElementById("drawer").classList.toggle("open", drawerOpen);
      shadow.getElementById("btn-drawer").classList.toggle("active", drawerOpen);
      shadow.getElementById("tip")?.classList.add("hidden");
      if (drawerOpen) {
        syncDrawerWidth();
        refreshState(true);
      }
    };

    shadow.querySelectorAll(".seg[data-pref]").forEach((btn) => {
      btn.onclick = async () => {
        const pref = btn.dataset.pref;
        await sendMsg({ type: "UNIDL_SAVE_SETTINGS", settings: { modePref: pref } });
        refreshState(true);
      };
    });

    shadow.getElementById("btn-open-dir").onclick = async () => {
      const res = await sendMsg({ type: "UNIDL_OPEN_DIR" });
      if (!res?.ok) {
        showToast("打开文件夹失败", res?.error || "请检查本机服务或下载目录设置", "err", 3600);
      } else if (res?.warning) {
        showToast("已打开下载页", res.warning, "ok", 2800);
      }
    };
    shadow.getElementById("btn-open-panel").onclick = () => sendMsg({ type: "UNIDL_OPEN_PANEL" });
    shadow.getElementById("btn-clear").onclick = async () => {
      const res = await sendMsg({ type: "UNIDL_CLEAR_TASKS" });
      if (!res.ok) showToast("清理失败", res.error, "err", 3200);
      refreshState();
    };
    shadow.getElementById("btn-dismiss-alert").onclick = () => {
      const alertInfo = lastState?.versionMismatch || lastState?.remoteUpdate;
      if (alertInfo?.key) {
        dismissedAlertKey = alertInfo.key;
        sendMsg({ type: "UNIDL_DISMISS_UPDATE", key: dismissedAlertKey });
      }
      shadow.getElementById("ver-alert")?.classList.remove("show");
      shadow.getElementById("update-dot")?.classList.remove("show");
    };
    shadow.getElementById("btn-sniff-toggle").onclick = () => {
      sniffExpanded = !sniffExpanded;
      shadow.getElementById("sniff-list")?.classList.toggle("collapsed", !sniffExpanded);
    };
    shadow.getElementById("btn-clear-sniff").onclick = async () => {
      await sendMsg({ type: "UNIDL_CLEAR_SNIFFED" });
      refreshState(false);
    };

    const submitBatch = async (mode) => {
      const ta = shadow.getElementById("batch-text");
      const text = (ta.value || "").trim();
      if (!text) {
        showToast("请先粘贴链接", "支持多行链接或整段分享文案", "err", 2600);
        return;
      }
      showToast("正在提交批量任务...", "", "busy", 0);
      const res = await sendMsg({ type: "UNIDL_BATCH", payload: { text, mode } });
      if (res.canceled) return showToast("已取消任务", "", "ok", 2200);
      if (res.ok) {
        ta.value = "";
        showToast("批量任务已开始", res.detail || `共 ${res.count || 0} 条`, "ok");
        refreshState();
      } else {
        refreshState();
        showToast("批量提交失败", res.error || "请检查链接或本机服务", "err", 4200);
      }
    };

    shadow.getElementById("btn-batch-video").onclick = () => submitBatch("video");
    shadow.getElementById("btn-batch-audio").onclick = () => submitBatch("audio");

    isOpen = true;
    applyTheme(currentThemePref);
    syncDrawerWidth();
    if (typeof ResizeObserver !== "undefined" && !barResizeObserver) {
      const barEl = shadow.getElementById("bar");
      if (barEl) {
        barResizeObserver = new ResizeObserver(() => syncDrawerWidth());
        barResizeObserver.observe(barEl);
      }
    }
    if (window.matchMedia && !systemThemeListener) {
      systemThemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
      systemThemeListener = () => {
        if (currentThemePref === "auto") applyTheme("auto");
      };
      systemThemeMedia.addEventListener?.("change", systemThemeListener);
    }
    if (chrome.storage?.onChanged && !storageChangeListener) {
      storageChangeListener = (changes, area) => {
        if (area !== "local") return;
        if (changes.updateNoticeKey || changes.dismissedUpdate) refreshState(false);
        if (changes.theme) {
          themeReady = true;
          applyTheme(changes.theme.newValue || "auto");
        }
        if (changes.dockPos?.newValue) {
          dockPos = clampDockPos(changes.dockPos.newValue);
          applyDockPosition();
        }
      };
      chrome.storage.onChanged.addListener(storageChangeListener);
    }
    if (!resizeListener) {
      resizeListener = () => applyDockPosition();
      window.addEventListener("resize", resizeListener);
    }
    if (!themeReady) {
      (async () => {
        try {
          const saved = await chrome.storage.local.get({ theme: "auto", dockPos });
          if (hostEl !== newHost) return;
          if (!themeReady) applyTheme(saved.theme || "auto");
          if (saved.dockPos) {
            dockPos = clampDockPos(saved.dockPos);
            applyDockPosition();
          }
        } catch {
          // Keep the previous preference if local storage is unavailable.
        } finally {
          newHost.style.setProperty("visibility", "visible", "important");
        }
      })();
    }
    refreshState(true);
    pollTimer = UniDLView.poll(() => {
      if (drawerOpen || lastState?.activeCount) return refreshState(false, true);
    }, () => lastState?.activeCount ? 1100 : 5500);
  }

  function unmountDock() {
    cancelActiveDrag?.();
    isOpen = false;
    drawerOpen = false;
    if (barResizeObserver) {
      barResizeObserver.disconnect();
      barResizeObserver = null;
    }
    if (resizeListener) {
      window.removeEventListener("resize", resizeListener);
      resizeListener = null;
    }
    if (systemThemeMedia && systemThemeListener) {
      systemThemeMedia.removeEventListener?.("change", systemThemeListener);
      systemThemeMedia = null;
      systemThemeListener = null;
    }
    if (storageChangeListener && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(storageChangeListener);
      storageChangeListener = null;
    }
    if (pollTimer) {
      pollTimer.stop();
      shadow?.querySelector(".download-choice")?.close();
      pollTimer = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      shadow = null;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "UNIDL_TOGGLE_DOCK") {
      try {
        if (isOpen && hostEl?.isConnected) {
          unmountDock();
        } else {
          mountDock(msg);
        }
        sendResponse({ ok: true, open: isOpen });
      } catch (err) {
        unmountDock();
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
      return false;
    }
    if (msg?.type === "UNIDL_TASK_FINISHED" && msg.task && isOpen && shadow) {
      const t = msg.task;
      if (t.source === "gallery") {
        const done = t.status === "done";
        showToast(done ? "下载完成" : "下载未全部完成", done ? t.title : t.error, done ? "ok" : "err", 5200);
      } else if (t.status === "done") {
        const file = typeof t.files?.[0] === "string" ? t.files[0].split(/[\\/]/).pop() : "";
        const result = t.files?.length > 1 ? (t.title || "媒体文件") + " · 共 " + t.files.length + " 个文件" : file || t.title;
        showToast("下载完成 · 点击定位文件", result || "媒体文件", "ok", 5200, () => revealTaskInManager(t));
      } else if (t.status === "failed") {
        showToast("下载失败", UniDLView.explain(t.error || t.title), "err", 4800);
      }
      refreshState(false);
      return false;
    }
    return false;
  });
})();
