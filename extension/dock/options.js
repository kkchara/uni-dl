// Native modal focus, Escape and Tab handling, inside the same themed shadow tree.
UniDLDock.choose = function ({ root, el, send, payload, badge, saved, ctrl, directory, bytes }) {
  root.querySelector(".download-choice")?.close();
  return new Promise(resolve => {
    const mode = payload.mode || "video";
    const button = (text, primary = false) => el("button", { type: "button", text,
      className: "choice-btn" + (primary ? " primary" : "") });
    const title = directory ? "选择保存目录" : saved ? "文件已保存" :
      ({ audio: "保存音频", image: "保存图片", video: "保存视频" })[mode];
    const subtitle = el("div", { className: "choice-hint", text: saved?.files?.[0] || badge || payload.title });
    const content = el("div", { className: "choice-fields" });
    const cancel = button("取消");
    const confirm = button(saved ? "查看文件" : "开始下载", true);
    const actions = el("div", { className: "choice-actions" }, [cancel, confirm]);
    const dialog = el("dialog", { className: "download-choice", "aria-label": title }, [
      el("strong", { text: title }), subtitle, content, actions
    ]);
    // Chrome may defer the close event until the next rendered frame.
    const finish = value => {
      dialog.onclose = null;
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    cancel.onclick = () => finish(null);
    dialog.onclose = () => finish(null);
    dialog.onclick = ev => {
      if (ev.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) finish(null);
    };
    dialog.onkeydown = ev => ev.stopPropagation();
    root.append(dialog);
    dialog.showModal();
    if (directory) {
      UniDLDock.chooseDirectory({ directory, mode, el, send, dialog, subtitle, content, confirm, finish });
      return;
    }
    if (saved) {
      const again = button("重新下载");
      actions.insertBefore(again, confirm);
      again.onclick = () => finish("again");
      confirm.onclick = () => finish("reveal");
      confirm.focus();
      return;
    }
    const check = (text, value) => {
      const input = el("input", { type: "checkbox" });
      input.checked = value;
      content.append(el("label", { className: "choice-check" }, [input, text]));
      return input;
    };
    const select = (label, values, current) => {
      const field = el("select", { "aria-label": label });
      for (const [value, text] of values) field.add(new Option(text, value));
      if (values.some(v => v[0] === current)) field.value = current;
      content.append(el("label", { className: "choice-field" }, [label, field]));
      return field;
    };
    const info = { type: "UNIDL_OPTIONS", payload: {
      mode, url: payload.url, pageUrl: payload.pageUrl, targetKind: payload.targetKind
    } };
    confirm.disabled = true;
    subtitle.textContent = "正在读取站点偏好…";
    send(info).then(data => {
      if (!dialog.open) return;
      if (!data.ok) { subtitle.textContent = data.error || "无法读取下载选项"; return; }
      const { local, host } = data;
      const convertible = !["gif-video", "ugoira", "svg"].includes(payload.targetKind) && !payload.pixivId;
      const supports = local && convertible;
      subtitle.textContent = [badge, payload.metadata?.resolution, local ? "本机加速" : "浏览器下载"].filter(Boolean).join(" · ");
      const formats = {
        video: [["", "自动选择"], ["mp4", "MP4 · 仅封装"]],
        audio: [["", "默认 MP3"], ["copy", "原始音轨 · 不转码"], ["mp3-320", "MP3 · 320 kbps"],
          ["mp3-192", "MP3 · 192 kbps"], ["m4a", "M4A · AAC"], ["flac", "FLAC"]],
        image: [["", "原图"], ["png", "PNG"], ["jpg", "JPEG"], ["webp", "WebP"]]
      };
      const hls = payload.streamKind === "hls" || /\.m3u8(?:[?#]|$)/i.test(payload.url);
      const single = !hls && ["media-url", "direct-image", "canvas", "data-url", "video-frame"].includes(payload.targetKind);
      let quality;
      if (mode === "video" && local && !single) {
        const choices = [["best", "最佳画质"], ...["2160", "1440", "1080", "720", "480"].map(h => [h, h + "p 以内"])];
        quality = select("画质", choices, data.quality);
        const note = el("div", { className: "choice-hint", text: "正在查询可用画质，可直接下载" });
        content.append(note);
        send({ ...info, probe: true }).then(response => {
          if (!dialog.open) return;
          const rows = response.formats || [];
          note.textContent = rows.length ? "按画质上限选择，估算大小可能不含音轨" : "未获取到具体规格，将按画质上限选择";
          if (!rows.length || quality.matches(":focus")) return;
          const value = quality.value;
          quality.replaceChildren(new Option("最佳画质", "best"));
          for (const row of rows) {
            quality.add(new Option(row.height + "p" + (row.size ? " · 约 " + bytes(row.size) : ""), String(row.height)));
          }
          if (![...quality.options].some(o => o.value === value)) quality.add(new Option(value + "p 以内", value));
          quality.value = value;
        });
      }
      const format = select("格式", supports ? formats[mode] : [["", mode === "audio" ? "原始音轨" : "自动选择"]], data.format);
      format.disabled = !supports;
      if (!supports || single || mode === "image") content.append(el("div", {
        className: "choice-hint", text: !local ? "更多格式与画质选项需要新版本机加速" :
          !convertible ? "保留动图或矢量格式" : mode === "image" ? "仅静态 PNG、JPEG、WebP 支持互转" : "直链按当前媒体规格下载"
      }));
      const choose = check(local ? "这次选择保存目录" : "这次另存为…", ctrl);
      const updateLabel = () => { confirm.textContent = choose.checked && local ? "选择目录" : "开始下载"; };
      choose.onchange = updateLabel;
      updateLabel();
      const remember = supports && host && check("记住 " + host + " 的格式与目录", false);
      confirm.disabled = false;
      confirm.onclick = () => finish({ chooseDir: choose.checked, remember: !!remember?.checked,
        format: format.value, quality: quality?.value });
      confirm.focus();
    });
  });
};

// Keep the frozen media in this tab. Each request is short, even when the
// system dialog is open for longer than the service worker's idle timeout.
UniDLDock.chooseDirectory = async function ({ directory, mode, el, send, dialog, subtitle, content, confirm, finish }) {
  let { initial, endpoint, canBrowse } = directory;
  let browsing = true;
  let id;
  const request = action => send({ type: "UNIDL_PICK_LOCAL_DIR", action, endpoint,
    ...(action === "start" ? { category: mode, initial } : { id }) });
  const cancel = () => {
    if (id) request("cancel").catch(() => {});
    id = null;
  };
  function manual(message) {
    browsing = false;
    cancel();
    subtitle.textContent = message || "输入完整路径，按回车开始下载";
    const field = el("input", { className: "choice-path", "aria-label": "保存目录",
      placeholder: "输入文件夹的完整路径", autocomplete: "off", spellcheck: "false" });
    field.value = initial;
    content.replaceChildren(field);
    confirm.textContent = "开始下载";
    confirm.onclick = () => {
      const path = field.value.trim().replace(/^"(.*)"$/, "$1");
      if (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)) return finish(path);
      subtitle.textContent = "请输入完整的绝对路径";
      field.focus();
    };
    field.onkeydown = e => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); confirm.click(); }
    };
    field.select();
  }
  if (!canBrowse) return manual("请直接输入目录，更新本机服务后可使用系统窗口");
  subtitle.textContent = "请在系统窗口中选择文件夹，未看到窗口可手动输入";
  confirm.textContent = "手动输入";
  confirm.onclick = () => manual();
  dialog.addEventListener("close", cancel, { once: true });
  try {
    const start = await request("start");
    id = start.id;
    if (!dialog.open || !browsing) return;
    if (!start.ok || !id) throw new Error(start.error);
    initial = start.initial || initial;
    while (dialog.open && browsing) {
      await new Promise(resolve => setTimeout(resolve, 400));
      if (!dialog.open || !browsing) break;
      const result = await request("poll");
      if (!dialog.open || !browsing) break;
      if (!result.ok) throw new Error(result.error);
      if (result.pending) continue;
      id = null;
      return finish(result.canceled ? null : result.path);
    }
  } catch (err) {
    if (dialog.open && browsing) manual(/目录|窗口/.test(err.message) ? err.message : "系统窗口未响应，请直接输入目录");
  } finally {
    cancel();
  }
};
