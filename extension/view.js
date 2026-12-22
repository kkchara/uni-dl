// Classic script shared by the closed dock and the settings page.
var UniDLView = (() => {
  function explain(raw) {
    const text = String(raw || "");
    for (const [pattern, message] of [
      [/no space|disk full|FILE_NO_SPACE|磁盘空间|errno 28/i, "保存空间不足，请换个目录或清理磁盘后重试"],
      [/403|410 gone|expired|过期|forbidden/i, "链接可能已过期，请刷新原页面后换链接或重新拖放"],
      [/401|sign.in|log.in|login|登录|authentication required|cookies required/i, "请先登录原站点，再从原页面重新下载"],
      [/ffmpeg.{0,30}(not found|missing|未安装)|未找到.*ffmpeg/i, "需要 FFmpeg，请安装并重启本机服务后重试"],
      [/260\s*MB|out of memory|内存|文件过大|too large/i, "浏览器处理空间不足，请改用本机加速"],
      [/多个播放器|多个视频|多个媒体|无法确定.*播放/, "请单独播放目标视频，再从嗅探列表选择对应的流"],
      [/unable to extract|unsupported url|提取失败|未能从目标|解析失败/i, "未能解析媒体，请打开作品详情页重试，或更新本机解析器"],
      [/目录选择超时/, "目录选择超时，请重新选择或直接输入目录"],
      [/timeout|timed out|超时/i, "连接超时，请检查网络或代理后重试"]
    ]) if (pattern.test(text)) return message;
    return text || "下载失败，请重试";
  }

  function details(row, task) {
    if (task.status !== "failed" || !task.error || task.refresh_pending || task.children) return;
    const box = document.createElement("details");
    box.className = "error-details";
    box.onclick = event => event.stopPropagation();
    const title = document.createElement("summary");
    title.textContent = "错误详情";
    const raw = document.createElement("div");
    raw.textContent = task.error.replace(/(https?:\/\/[^?\s]+)\?\S+/g, "$1?…");
    box.append(title, raw);
    if (/^https?:\/\//i.test(task.source_page || "")) {
      const link = document.createElement("a");
      link.textContent = "打开原页面";
      link.href = task.source_page;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      box.append(link);
    }
    row.append(box);
  }

  // Reuse unchanged nodes with their focus, open details and pending actions intact.
  function reconcile(container) {
    for (const node of [...container.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE) node.remove();
    }
    let cursor = 0;
    const old = new Map([...container.children].map(n => [n.dataset.rowId, n]));
    function place(node) {
      const pos = container.children[cursor++];
      if (pos !== node) container.insertBefore(node, pos || null);
    }
    return {
      reuse(task, armed, expanded, boost) {
        const id = task.id || "position-" + cursor;
        const prior = old.get(id);
        this.id = id;
        this.signature = JSON.stringify([task, armed, expanded, boost]);
        if (!prior || prior._signature !== this.signature) return false;
        place(prior);
        return true;
      },
      add(row, task) {
        row.dataset.rowId = this.id;
        row._signature = this.signature;
        details(row, task);
        place(row);
      },
      done() { while (container.children.length > cursor) container.lastElementChild.remove(); }
    };
  }

  async function copyLinks(result) {
    if (!result.links) return;
    try {
      await navigator.clipboard.writeText(result.links.join("\n"));
      result.detail = "已复制 " + result.links.length + " 条失败链接";
    } catch {
      result.ok = false;
      result.error = "无法访问剪贴板，请在扩展面板重试";
    }
  }

  function poll(read, interval) {
    let timer, busy = false, stopped = false;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(tick, interval());
    };
    async function tick() {
      if (busy || stopped || document.hidden) return;
      busy = true;
      try { await read(); } finally { busy = false; schedule(); }
    }
    const visibility = () => { clearTimeout(timer); if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", visibility);
    schedule();
    return { schedule, stop() {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    } };
  }

  return { explain, reconcile, copyLinks, poll };
})();
