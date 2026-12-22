// File checks are user-triggered. Polling the live queue never scans history.
const live = t => ["queued", "running", "pausing", "paused"].includes(t.status);
const localRow = t => ({ ...t, source: "boost", created_at: t.created_at * 1000 });

async function browserFile(task) {
  if (task.downloadId == null || task.status !== "done") return task;
  try {
    const [file] = await chrome.downloads.search({ id: task.downloadId });
    if (!file) return { ...task, unavailable: true };
    return { ...task, files: file.filename ? [file.filename] : [], missing: file.exists === false,
      size: file.fileSize > 0 ? file.fileSize : file.bytesReceived || 0 };
  } catch { return { ...task, unavailable: true }; }
}

export async function duplicate(key, browser, lookup) {
  const matches = browser.filter(t => t.media_key === key && (live(t) || t.status === "done"));
  if (lookup) {
    const { tasks } = await lookup({ media_key: key });
    matches.push(...tasks.map(localRow));
  }
  const active = matches.find(live);
  if (active) return { ok: true, duplicate: "active", existing: active, label: "已在下载队列中" };
  for (const t of matches) {
    if (t.status !== "done") continue;
    const row = t.source === "standalone" ? await browserFile(t) : t;
    if (!row.missing && !row.missing_count && !row.unavailable && row.files?.length) {
      return { ok: true, duplicate: "saved", existing: row, label: "文件已保存" };
    }
  }
  return null;
}

export async function libraryQuery(browser, lookup, limit) {
  const rows = [];
  if (lookup) {
    const { tasks } = await lookup({});
    const expired = tasks.filter(t => !live(t)).slice(limit);
    if (expired.length) await lookup({ remove: expired.map(t => t.id) });
    rows.push(...tasks.filter(t => !expired.includes(t)).map(localRow));
  }
  for (let i = 0; i < browser.length; i += 8) {
    rows.push(...await Promise.all(browser.slice(i, i + 8).map(browserFile)));
  }
  return rows.sort((a, b) => b.created_at - a.created_at).map(({ blobUrl, ...row }) => row);
}
