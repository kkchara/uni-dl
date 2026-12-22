// Keep one result per original position. A task disappearing from the visible
// history is not evidence that the file was saved.
const WIDTH = 4;
// Observe results before a burst of tiny files can cycle through the daemon's
// 200-entry history. Only this many submitted local items await confirmation.
const LOCAL_WINDOW = 64;
const terminal = status => ["done", "failed", "canceled"].includes(status);

function summary(group) {
  const { id, title, total, created_at, slots } = group;
  const count = status => slots.filter(s => s.status === status).length;
  const unsubmitted = group.closed ? Math.max(0, total - slots.length) : 0;
  const done = count("done"), failed = count("failed") + unsubmitted, canceled = count("canceled");
  const left = total - done - failed - canceled;
  const status = left ? (count("paused") && count("paused") + count("waiting") === left ? "paused" : "running")
    : failed ? "failed" : canceled ? "canceled" : "done";
  const message = [`已完成 ${done}/${total}`, failed && `失败 ${failed}`, canceled && `取消 ${canceled}`]
    .filter(Boolean).join(" · ");
  return {
    id, title, created_at, status, message, source: "gallery", progress: done * 100 / total, partial: !!(done && failed),
    batch: !!group.batch, failedLinks: slots.some(s => s.status === "failed" && s.job?.payload?.url),
    unsubmitted, can_retry: !left && slots.some(s => s.status === "failed" && s.job),
    error: failed ? message + " · 请在任务列表查看" : ""
  };
}

export class GalleryQueue {
  constructor(start, notify) {
    this.start = start;
    this.notify = notify;
    this.groups = new Map();
    this.members = new Map();
    this.busy = new Set();
  }

  // storage.session survives MV3 worker suspension, never a browser restart.
  // Never write URLs, retry descriptors or captured pixels to storage.local.
  save() {
    const storage = chrome.storage.session;
    if (!storage || this.saving) return;
    this.saving = setTimeout(() => {
      this.saving = null;
      const galleries = [...this.groups.values()].map(g => ({
        ...g, slots: g.slots.map(({ job, ...slot }) => ({
          ...slot, job: job?.payload?.dataUrl || job?.payload?.svgText ? null : job
        }))
      }));
      storage.set({ galleries }).catch(() => {});
    }, 60);
  }

  async restore(browserTasks) {
    const { galleries = [] } = await chrome.storage.session?.get("galleries").catch(() => ({})) || {};
    for (const group of galleries) {
      this.groups.set(group.id, group);
      if (group.slots.length < group.total) group.closed = true;
      for (const slot of group.slots) {
        if (slot.id) this.members.set(slot.id, { group, slot });
        if (terminal(slot.status)) continue;
        if (slot.status === "waiting" && slot.job) continue;
        if (slot.source === "standalone") {
          slot.status = browserTasks.find(t => t.id === slot.id)?.status || "failed";
        } else if (!slot.id || slot.status === "starting") {
          slot.status = "failed";
        }
      }
    }
  }

  create(tabId, label, total, id = `gallery_${Date.now()}_${Math.random()}`) {
    const group = { id, tabId, title: `${label} · ${total} 项`, total, slots: [], created_at: Date.now() };
    this.groups.set(id, group);
    this.clear(12);
    return group;
  }

  clear(keep = 0, completedOnly = false) {
    for (const g of [...this.groups.values()].reverse()) {
      const { status } = summary(g);
      if (!terminal(status) || (completedOnly && status !== "done") || keep-- > 0) continue;
      this.groups.delete(g.id);
      for (const s of g.slots) this.members.delete(s.id);
    }
    this.save();
  }

  bind(member, task, source) {
    const { slot } = member;
    if (terminal(slot.status) && !terminal(task.status)) member.group.notified = false;
    if (slot.id) this.members.delete(slot.id);
    slot.id = task.id;
    slot.source = source;
    slot.status = task.status || "queued";
    slot.error = task.error || "";
    if (slot.status === "failed") slot.resubmit = source === "boost" && task.can_retry === false;
    this.members.set(task.id, member);
    if (slot.status === "done" || slot.status === "canceled") {
      delete slot.job;
      slot.title = task.title;
      slot.downloadId = task.downloadId;
      slot.files = task.files?.slice(0, 1);
    }
    this.save();
  }

  watch(endpoint) {
    return [...this.members.values()].filter(({ slot }) =>
      slot.source === "boost" && slot.job?.endpoint === endpoint &&
      ["queued", "running", "paused", "pausing"].includes(slot.status)
    ).map(({ slot }) => slot.id);
  }

  observe(task) {
    const member = this.members.get(task.id);
    if (!member || member.slot.status === task.status || terminal(member.slot.status) ||
        member.slot.status === "waiting" || member.slot.status === "starting") return;
    this.bind(member, task, member.slot.source);
    if (terminal(task.status)) this.pump(member.group);
  }

  // The daemon manages its own transfer concurrency. Browser jobs retain a
  // slot until downloads.onChanged, not just until download() returns an ID.
  async pump(group) {
    if (this.busy.has(group)) return;
    this.busy.add(group);
    try {
      await Promise.resolve(); // Coalesce status updates in a single daemon response.
      while (true) {
        const active = group.slots.filter(s => !terminal(s.status) && s.status !== "waiting");
        const local = active.filter(s => s.source === "boost").length;
        const room = Math.min(WIDTH - (active.length - local), LOCAL_WINDOW - local);
        if (room <= 0) break;
        const batch = group.slots.filter(s => s.status === "waiting").slice(0, room);
        if (!batch.length) break;
        await Promise.all(batch.map(async slot => {
          slot.status = "starting";
          try {
            await this.start({ group, slot });
            if (slot.status === "starting") slot.status = "failed"; // no task ID returned
          } catch (error) {
            slot.status = error?.name === "AbortError" ? "canceled" : "failed";
            slot.error = error?.message;
          }
        }));
        this.save();
      }
    } finally {
      this.busy.delete(group);
    }
    const row = summary(group);
    if (terminal(row.status) && !group.notified) {
      group.notified = true;
      if (row.status !== "canceled") this.notify(row, group.tabId);
      this.save();
    }
  }

  async submit(tabId, jobs, batch = false) {
    const group = this.create(tabId, batch ? "批量下载" : "图集", jobs.length);
    group.batch = batch;
    group.slots = jobs.map(job => ({ job, status: "waiting" }));
    await this.pump(group);
    return summary(group);
  }

  async select(tabId, job) {
    const { regionIndex, regionCount, selectedAt, regionError } = job.payload;
    const id = `region_${tabId}_${selectedAt}_${job.modePref}`;
    const group = this.groups.get(id) || this.create(tabId, "框选", regionCount, id);
    if (group.closed) group.notified = false;
    group.closed = regionIndex === regionCount;
    group.slots.push(regionError ? { status: "failed", error: regionError } : { job, status: "waiting" });
    await this.pump(group);
    this.save();
    const error = group.slots.at(-1).error;
    return { ok: !error, error, count: 1 };
  }

  // The content script sends frame data one item at a time. After navigation
  // it can no longer submit the remainder, but accepted jobs still run.
  endSelections(tabId) {
    for (const group of this.groups.values()) {
      if (group.tabId !== tabId || group.closed || group.slots.length >= group.total) continue;
      group.closed = true;
      this.pump(group);
      this.save();
    }
  }

  // Replace a multi-file link with its individual transfers in the same
  // group, so retrying one child never downloads its siblings again.
  expand({ group, slot }, jobs) {
    const at = group.slots.indexOf(slot);
    group.slots.splice(at, 1, ...jobs.map(job => ({ job, status: "waiting" })));
    group.total += jobs.length - 1;
    group.title = (group.batch ? "批量下载" : "图集") + " · " + group.total + " 项";
    this.save();
  }

  failedLinks(id) {
    const slots = this.groups.get(id)?.slots || [];
    return [...new Set(slots.filter(s => s.status === "failed").map(s => s.job?.payload?.url).filter(Boolean))];
  }

  async retry(id, local) {
    const group = this.groups.get(id);
    if (!group || !summary(group).can_retry) throw new Error("没有可重试的失败项");
    const failed = group.slots.filter(s => s.status === "failed" && s.job);
    for (const slot of failed) {
      if (local && slot.source !== "boost" && slot.job.payload?.url) {
        this.members.delete(slot.id);
        delete slot.id;
        slot.source = "boost";
        slot.resubmit = true;
        slot.job.modePref = "local";
        slot.job.endpoint = local.endpoint;
        slot.job.useLocal = true;
      }
      slot.status = "waiting";
    }
    group.notified = false;
    await this.pump(group);
    return { ok: true, detail: `已重试 ${failed.length} 个失败项` };
  }

  rows(tasks) {
    const rows = new Map([...this.groups.values()].map(g => [g.id, { ...summary(g), children: [] }]));
    const result = [...rows.values()];
    for (const task of tasks) {
      const member = this.members.get(task.id);
      if (!member) result.push(task);
      else {
        const { blobUrl, ...child } = task;
        rows.get(member.group.id).children.push({ ...child, can_retry: false });
      }
    }
    for (const group of this.groups.values()) {
      const { children, unsubmitted } = rows.get(group.id);
      if (unsubmitted) children.push({
        title: `${unsubmitted} 项未提交`, status: "failed", error: "页面已切换或提交中断，请重新框选这些资源"
      });
      const shown = new Set(children.map(t => t.id).filter(Boolean));
      group.slots.forEach((s, i) => {
        if (terminal(s.status) && !shown.has(s.id)) {
          children.push({
            title: s.title || s.job?.payload?.url?.split(/[?#]/)[0] || `第 ${i + 1} 项`, status: s.status, id: s.id, source: s.source,
            error: s.error, files: s.files, downloadId: s.downloadId
          });
        }
      });
    }
    return result;
  }
}
