// Secondary panel views stay dormant until opened.
var UniDLManager = (() => {
  const $ = id => document.getElementById(id);
  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function action(label, click) {
    const btn = node("button", label, "ghost-btn");
    btn.type = "button";
    btn.onclick = async () => {
      btn.disabled = true;
      try { await click(); } finally { btn.disabled = false; }
    };
    return btn;
  }

  function initRules(state, send) {
    const input = $("rule-host"), note = $("rule-feedback");
    let rules = state?.settings?.siteRules || {};
    const controls = {};
    const defaults = [["", "沿用默认"]];
    const switches = [...defaults, ["yes", "开启"], ["no", "关闭"]];
    const fields = [
      ["outputDir", "本机保存目录", "绝对路径"],
      ["subdir", "浏览器子目录", "例如 收藏/视频"],
      ["folderTemplate", "按变量新建一层目录", "例如 {author}"],
      ["filenameTemplate", "文件名模板", "例如 {post_id}_{title}"],
      ["quality", "视频画质上限", [...defaults, ["best", "最佳"], ...[2160, 1440, 1080, 720, 480].map(h => [h, h + "p"])]],
      ["videoFormat", "视频封装", [...defaults, ["mp4", "MP4"]]],
      ["audioFormat", "音频格式", [...defaults, ["copy", "原始音轨"], ["mp3-320", "MP3 · 320 kbps"],
        ["mp3-192", "MP3 · 192 kbps"], ["m4a", "M4A"], ["flac", "FLAC"]]],
      ["imageFormat", "静态图片格式", [...defaults, ["png","PNG"],["jpg","JPEG"],["webp","WebP"]]],
      ["cookies", "传递 Cookie", switches.slice(0, 1).concat([["no", "关闭"]])],
      ["sniff", "媒体嗅探", switches], ["captureFiles", "普通文件接管", switches]
    ];
    const sections = [
      ["位置与命名", fields.slice(0, 4)], ["画质与格式", fields.slice(4, 8)], ["站点行为", fields.slice(8)]
    ];
    const tabs = node("div", "", "seg-group sm");
    tabs.setAttribute("aria-label", "站点偏好分类");
    $("rule-fields").before(tabs);
    for (const [name, items] of sections) {
      const tab = action(name, () => {
        for (const item of tabs.children) {
          item.classList.toggle("active", item === tab);
          item.setAttribute("aria-pressed", item === tab);
        }
        for (const field of $("rule-fields").children) field.hidden = field.dataset.section !== name;
      });
      tab.className = "seg";
      tabs.append(tab);
      for (const [key, label, options] of items) {
        const field = node("label", label);
        field.dataset.section = name;
        const option = Array.isArray(options);
        const control = controls[key] = node(option ? "select" : "input");
        control.id = "rule-" + key;
        if (option) for (const [value, text] of options) control.add(new Option(text, value));
        else { control.type = "text"; control.placeholder = options; }
        if (key === "outputDir") {
          const group = node("div", "", "manager-bar");
          const pick = action("选择", async () => {
            if (!$("pref-group")?.querySelector('[data-pref="standalone"].active')) {
              const result = await send({ type: "UNIDL_PICK_LOCAL_DIR", category: "video" });
              if (result.ok && result.path) control.value = result.path;
              if (!result.ok) note.textContent = "本机服务未连接，可直接填写目录";
            } else note.textContent = "纯浏览器模式请填写浏览器子目录";
          });
          group.append(control, pick);
          field.append(group);
        } else field.append(control);
        $("rule-fields").append(field);
      }
    }
    tabs.firstChild.click();
    const domain = () => {
      try { return new URL("https://" + input.value.trim().replace(/^https?:\/\//i, "")).hostname; }
      catch { return ""; }
    };
    function fill(host) {
      note.textContent = "";
      const rule = rules[host] || {};
      for (const [key, field] of Object.entries(controls)) {
        const value = rule[key];
        field.value = typeof value === "boolean" ? value ? "yes" : "no" : value || "";
        if (value && !field.value && key === "quality") field.add(new Option(value + "p", value, true, true));
      }
      $("delete-rule").hidden = !Object.hasOwn(rules, host);
    }
    function choices() {
      const hosts = Object.keys(rules).sort();
      $("known-sites").replaceChildren(...hosts.map(host => new Option(host, host)));
      $("rule-choices").replaceChildren(...hosts.map(host => action(host, () => { input.value = host; fill(host); })));
    }
    async function save(remove) {
      const host = domain();
      if (!host) { note.textContent = "请填写站点域名"; return; }
      const rule = {};
      for (const [key, field] of Object.entries(controls)) {
        const v = field.value;
        if (v) rule[key] = ["cookies","captureFiles","sniff"].includes(key) ? v === "yes" : v;
      }
      const result = await send({ type: "UNIDL_SITE_RULE", host, rule: remove ? null : rule });
      if (!result.ok) { note.textContent = result.error; return; }
      rules = result.rules;
      input.value = host;
      choices();
      fill(host);
      note.textContent = remove ? "已恢复默认" : "已保存 · " + host;
    }
    input.onchange = () => fill(domain());
    $("new-site").onclick = () => { input.value = ""; fill(""); input.focus(); };
    $("save-rule").onclick = () => save(false);
    $("delete-rule").onclick = () => save(true);
    try { input.value = new URL(state.sniffedTabUrl).hostname; } catch { /* no active site */ }
    choices();
    fill(domain());
  }

  function describe(t) {
    const path = t.files?.[0] || "";
    const name = path.split(/[\\/]/).pop() || t.title || t.url?.split(/[?#]/)[0] || "媒体";
    const status = t.missing_count || t.missing ? "文件缺失" :
      ({ failed: "失败", canceled: "已取消", done: "已完成" })[t.status] || "进行中";
    const kind = t.media_hint === "file" ? "文件" : t.audio_only || t.mode === "audio" ? "音频" :
      t.mode === "image" || t.as_gif || t.media_hint === "image" || /\.(jpe?g|png|webp|gif|svg|avif)$/i.test(name)
        ? "图片" : "视频";
    let site = "";
    try { site = new URL(t.source_page || t.url).hostname; } catch { /* local capture */ }
    return { ...t, site, path, name, statusLabel: status, kind };
  }

  function initHistory(state, send, refresh) {
    const library = $("library"), note = $("history-note"), list = $("history-list");
    const search = $("history-search"), host = $("history-host"), limit = $("history-limit");
    let history = [], visible = [], serial = 0;
    const previews = new Map();
    const observer = new IntersectionObserver(changes => {
      for (const { target, isIntersecting } of changes) {
        if (!isIntersecting) continue;
        observer.unobserve(target);
        const id = target.dataset.id;
        if (!previews.has(id)) previews.set(id, send({ type: "UNIDL_PREVIEW", id }));
        previews.get(id).then(result => {
          if (target.isConnected && result.preview?.startsWith("data:image/jpeg;base64,")) {
            const image = node("img");
            image.alt = "";
            image.src = result.preview;
            target.replaceChildren(image);
          }
        });
      }
    }, { root: list });
    const notify = text => { note.textContent = text; };
    function row(t) {
      const card = node("div", "", "record");
      const thumb = node("div", t.kind, "record-thumb");
      const info = node("div", "", "record-info");
      const title = node("div", t.name, "record-name");
      title.title = t.path || t.name;
      const stamp = new Date(t.created_at).toLocaleDateString();
      const meta = [t.statusLabel, t.site, t.size && formatBytesShort(t.size), stamp,
        t.files?.length > 1 && t.files.length + " 个文件", t.unavailable && "浏览器记录不可用"].filter(Boolean);
      info.append(title, node("div", meta.join(" · "), "hint-text"));
      if (t.path) {
        const path = node("div", t.path, "record-path");
        path.title = t.path;
        info.append(path);
      }
      if (t.status === "failed") info.append(node("div", UniDLView.explain(t.error), "record-error"));
      const acts = node("div", "", "manager-bar");
      if (t.status === "done" && !t.missing && !t.unavailable) {
        acts.append(action("定位", async () => {
          const r = await send({ type: "UNIDL_REVEAL_TASK", id: t.id, source: t.source, downloadId: t.downloadId });
          if (!r.ok) notify(r.error);
        }));
      }
      if (t.path) acts.append(action("复制路径", async () => {
        try { await navigator.clipboard.writeText(t.path); notify("已复制文件路径"); }
        catch { notify("复制失败，请选中路径后复制"); }
      }));
      if (/^https?:\/\//.test(t.source_page || "")) {
        const link = node("a", "原页面", "ghost-btn");
        link.href = t.source_page;
        link.rel = "noreferrer";
        link.target = "_blank";
        acts.append(link);
      }
      card.append(thumb, info, acts);
      if (t.source === "boost" && t.status === "done" && !t.missing && ["视频","图片"].includes(t.kind)) {
        thumb.dataset.id = t.id;
        observer.observe(thumb);
      }
      return card;
    }
    function render() {
      observer.disconnect();
      const days = Number($("history-days").value), since = new Date();
      since.setHours(0,0,0,0);
      since.setDate(since.getDate() - days + 1);
      const q = search.value.trim().toLowerCase();
      visible = history.filter(t => (!days || t.created_at >= +since) && (!host.value || host.value === t.site) &&
        (!$("history-state").value || $("history-state").value === t.statusLabel) &&
        (!$("history-kind").value || $("history-kind").value === t.kind) &&
        [t.name, t.title, ...(t.files || [])].join(" ").toLowerCase().includes(q));
      list.replaceChildren(...visible.map(row));
      if (!visible.length) list.append(node("div", "没有匹配的下载记录", "empty-state"));
      notify(visible.length + " 条记录");
      $("retry-history").disabled = !visible.some(t => t.can_retry && t.status === "failed");
      $("clear-missing").disabled = !visible.some(t => t.missing);
    }
    async function load(remove) {
      const id = ++serial;
      notify("正在核对文件…");
      const r = await send({ type: "UNIDL_HISTORY", remove });
      if (serial !== id) return;
      if (!r.ok) return notify(r.error);
      history = (r.tasks || []).map(describe);
      const sites = [...new Set(history.map(t => t.site).filter(Boolean))].sort();
      const selected = host.value;
      host.replaceChildren(new Option("全部站点",""), ...sites.map(s => new Option(s,s)));
      if (sites.includes(selected)) host.value = selected;
      render();
    }
    $("toggle-history").onclick = () => {
      const closed = library.classList.toggle("hidden");
      $("toggle-history").setAttribute("aria-expanded", !closed);
      if (!closed) { search.focus(); load(); }
      else observer.disconnect();
    };
    $("reload-history").onclick = () => load();
    $("clear-missing").onclick = async () => { await load(visible.filter(t => t.missing).map(t => t.id)); refresh(); };
    $("retry-history").onclick = async () => {
      const tasks = visible.filter(t => t.status === "failed" && t.can_retry);
      $("retry-history").disabled = true;
      let retried = 0;
      for (const { id, source } of tasks) {
        if ((await send({ type: "UNIDL_TASK_ACTION", action: "retry", id, source })).ok) retried++;
      }
      await load();
      notify("已重试 " + retried + " / " + tasks.length + " 项");
      refresh();
    };
    for (const control of library.querySelectorAll("input, select:not(#history-limit)")) control.oninput = render;
    limit.value = state?.settings?.historyLimit || 200;
    limit.onchange = async () => {
      const result = await send({ type: "UNIDL_SAVE_SETTINGS", settings: { historyLimit: Number(limit.value) } });
      if (!result.ok) return notify(result.error);
      await load();
      refresh();
    };
  }
  return { init(state, send, refresh) { initRules(state, send); initHistory(state, send, refresh); } };
})();
