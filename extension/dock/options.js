// Native modal focus, Escape and Tab handling, inside the same themed shadow tree.
UniDLDock.choose = function ({ root, el, send, payload, badge, saved, ctrl, bytes }) {
  root.querySelector(".download-choice")?.close();
  return new Promise(resolve => {
    const mode = payload.mode || "video";
    const button = (text, primary = false) => el("button", { type: "button", text,
      className: "choice-btn" + (primary ? " primary" : "") });
    const title = saved ? "文件已保存" : ({ audio: "保存音频", image: "保存图片", video: "保存视频" })[mode];
    const subtitle = el("div", { className: "choice-hint", text: saved?.files?.[0] || badge || payload.title });
    const content = el("div", { className: "choice-fields" });
    const cancel = button("取消");
    const confirm = button(saved ? "查看文件" : "开始下载", true);
    const actions = el("div", { className: "choice-actions" }, [cancel, confirm]);
    const dialog = el("dialog", { className: "download-choice", "aria-label": title }, [
      el("strong", { text: title }), subtitle, content, actions
    ]);
    let result = null;
    const finish = value => { result = value; dialog.close(); };
    cancel.onclick = () => finish(null);
    dialog.onclose = () => { dialog.remove(); resolve(result); };
    dialog.onclick = ev => {
      if (ev.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) finish(null);
    };
    dialog.onkeydown = ev => ev.stopPropagation();
    root.append(dialog);
    dialog.showModal();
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
      const remember = supports && host && check("记住 " + host + " 的格式与目录", false);
      confirm.disabled = false;
      confirm.onclick = () => finish({ chooseDir: choose.checked, remember: !!remember?.checked,
        format: format.value, quality: quality?.value });
      confirm.focus();
    });
  });
};
