import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { setImmediate as flush, setTimeout as wait } from "node:timers/promises";
import "../extension/filename.js";
import { detectPlatform, extractStandalone, pageStateReader } from "../extension/standalone.js";

const { content_scripts } = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url)));
const pageUrl = "https://page.test/watch";
const mediaUrl = "https://media.test/clip.mp4";
const stream = { url: "https://media.test/live", kind: "hls", mime: "application/vnd.apple.mpegurl" };
const noop = async () => {};
const ignored = { addListener() {} };
const tab = { id: 18, url: pageUrl };
let instance = 0;
function checkDefaultNames(downloads, expected) {
  assert.equal(downloads.length, expected.length);
  downloads.forEach(({ filename }, i) => {
    assert.match(filename, /_\d{8}_\d{6}_\d{3}\.\w+$/);
    assert.equal(filename.replace(/_\d{8}_\d{6}_\d{3}(?=\.\w+$)/, ""), expected[i]);
  });
}

function gate() {
  let open;
  const wait = new Promise((resolve) => { open = resolve; });
  return { open, wait };
}

// Import a new worker per test to simulate a cold MV3 start. No browser/network access.
async function setup(t, options = {}, existingDownloads = [], browser = {}) {
  const state = {
    modePref: "standalone", standaloneTasks: [],
    remoteReleaseCache: { checkedAt: Date.now() }, ...options
  };
  const downloads = [], messages = [], requests = [], rules = [], alarms = [], badges = [], opened = [];
  const browsers = new Map(existingDownloads.map(item => [item.id, item]));
  let receive, changed, onAlarm, startup, clickAction;
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    if (ms === 1200) browser.watch = fn;
    return 0;
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  const api = globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: "0.5.1", content_scripts, ...browser.manifest }),
      getURL: (path) => "chrome-extension://mock/" + path.replace(/^\//, ""),
      onInstalled: { addListener(fn) { (browser.installed ||= []).push(fn); } },
      onStartup: { addListener(fn) { startup = fn; } },
      onMessage: { addListener(fn) { receive = fn; } },
      sendMessage: async (msg) => {
        messages.push(msg);
        if (msg.action === "cancel" || msg.action === "revoke") return { ok: true };
        return { ok: true, blobUrl: "blob:" + msg.taskId, frameCount: 3, segmentCount: 2,
          ext: ["convertToGif", "convertUgoira"].includes(msg.action) ? "gif" : msg.extractAudio ? "aac" : "ts" };
      }
    },
    offscreen: { createDocument: noop, closeDocument: noop },
    alarms: {
      get: async () => browser.alarm,
      create: async (name, details) => alarms.push({ name, ...details }),
      onAlarm: { addListener(fn) { onAlarm = fn; } }
    },
    action: { setIcon: noop, setBadgeText: async d => badges.push(d.text), setPopup: noop, setBadgeBackgroundColor: noop,
      onClicked: { addListener(fn) { clickAction = fn; } } },
    storage: { session: browser.session, local: {
      get: async defaults => structuredClone({ ...defaults, ...state }),
      set: async update => Object.assign(state, structuredClone(update))
    }},
    tabs: { onRemoved: ignored, onUpdated: { addListener(fn) { browser.updated = fn; } }, onActivated: ignored, sendMessage: noop,
      create: async ({url}) => opened.push(url) },
    cookies: { getAll: async () => [{ domain: "page.test", name: "sample", path: "/", value: "fixture" }] },
    webRequest: {
      onSendHeaders: { addListener(fn) { browser.sent = fn; } },
      onHeadersReceived: { addListener(fn) { browser.received = fn; } }
    },
    declarativeNetRequest: { updateSessionRules: async change => rules.push(change) },
    downloads: {
      onChanged: { addListener(fn) { changed = fn; } }, setUiOptions: noop, cancel: noop,
      download: async options => {
        const id = downloads.push(options);
        browsers.set(id, { id, state: "in_progress", paused: false });
        return id;
      },
      pause: async id => { browsers.get(id).paused = true; },
      resume: async id => { browsers.get(id).paused = false; },
      search: async ({ id, state }) => [...browsers.values()].filter(item => id ? id === item.id : item.state === state)
    }
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, ...init });
    if (url.endsWith("/api/health")) {
      return Response.json({ ok: true, app: "uni-dl", extension_auto_auth: true, ...browser.health });
    }
    if (url.endsWith("/manifest.json")) return Response.json({ version: browser.fileVersion || "0.5.1" });
    if (url.startsWith("https://api.github.com/") && browser.release) return Response.json(browser.release);
    if (browser.local && url.includes("/api/")) return browser.local(url.split("/api/")[1], init);
    if (url.endsWith("/api/tasks")) {
      return Response.json({ tasks: [{ id: "new", status: "done", created_at: Date.now() / 1000 }] });
    }
    if (url.endsWith("/api/download")) return Response.json({ ok: true, count: 1 });
    if (url.startsWith("https://www.pixiv.net/ajax/illust/") && browser.pixiv) {
      return Response.json(browser.pixiv[url.split("/illust/")[1]] || { error: true });
    }
    if (url.startsWith("https://cdn.syndication.twimg.com/tweet-result?") && browser.tweet) {
      return Response.json(browser.tweet);
    }
    return new Response(null, { status: 404 });
  });
  await import("../extension/background.js?instance=" + ++instance);
  const send = (type, extra = {}) => new Promise(done => receive({ type, ...extra }, { tab }, done));
  const drop = (payload) => send("UNIDL_DROP_DOWNLOAD", { payload: { pageUrl, ...payload } });
  const sniff = mode => send("UNIDL_DOWNLOAD_SNIFFED", { mode, stream, pageUrl });
  return { state, api, messages, downloads, requests, rules, send, drop, sniff, changed, browsers,
    alarms, badges, opened, onAlarm, startup, clickAction };
}

test("an existing local guide needs successful extension authentication in the same profile", async t => {
  const tab = { id: 47, url: "http://127.0.0.1:17890/setup/" };
  let authorized = false;
  const browser = { local: path => Response.json({ ok: authorized, app: "uni-dl" }, {
    status: authorized ? 200 : 401
  }) };
  const { api, requests, state } = await setup(t, { modePref:"auto", token:"private-setup-token" }, [], browser);
  const signals = [];
  api.scripting = { executeScript: async ({target, args}) => {
    assert.equal(target.tabId, 47);
    signals.push(args);
  }};
  api.tabs.query = async () => [tab, { id:48, url:"https://example.org/setup/" }];
  await Promise.all(browser.installed.map(fn => fn()));
  await flush();
  assert.deepEqual(signals, [[tab.url, "auth", "0.5.1"]]);
  const request = requests.find(r => r.url.endsWith("/api/setup-check"));
  assert.equal(request.method, "POST");
  assert.equal(request.headers.Authorization, "Bearer private-setup-token");
  authorized = true;
  const ready = async () => { browser.updated(tab.id, {status:"complete"}, tab); await flush(); };
  await ready();
  assert.deepEqual(signals.at(-1), [tab.url, "connected", "0.5.1"]);
  state.modePref = "standalone";
  await ready();
  assert.equal(signals.at(-1)[1], "standalone");
  state.modePref = "auto";
  state.endpoint = "https://example.org:17890";
  await ready();
  assert.equal(signals.at(-1)[1], "endpoint");
  tab.url = "http://localhost.attacker.test:17890/setup/";
  await ready();
  assert.equal(signals.length, 4);
  assert.equal(requests.filter(r => r.url.endsWith("/api/setup-check")).length, 2);
});

test("a large standalone gallery keeps four transfers active, isolates errors and retries only its failed positions", async t => {
  const { api, browsers, changed, downloads, drop, send, state } = await setup(t);
  const urls = Array.from({ length: 37 }, (_, i) => `https://cdn.test/${i}.jpg?sig=private`);
  const attempts = [], notifications = [];
  api.tabs.sendMessage = async (_, msg) => { if (msg.type === "UNIDL_TASK_FINISHED") notifications.push(msg.task); };
  const download = api.downloads.download;
  api.downloads.download = async options => {
    attempts.push(options);
    if (options.url === urls[1] && attempts.length < 5) throw new Error("network unavailable");
    return download(options);
  };
  const result = await drop({ mode: "image", targetKind: "gallery-urls", title: "album", urls: [...urls, urls[0]] });
  assert.equal(result.count, urls.length);
  assert.equal(downloads.length, 4);
  async function drain(fail = false) {
    for (let i = 0; i < 18; i++) {
      const running = [...browsers.values()].filter(b => b.state === "in_progress");
      if (!running.length) break;
      assert.ok(running.length <= 4);
      for (const item of running) {
        item.state = fail && item.id === 1 ? "interrupted" : "complete";
        changed({ id: item.id, state: { current: item.state } });
      }
      await flush();
    }
  }
  await drain(true);
  const group = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(group.message, "已完成 35/37 · 失败 2");
  assert.ok(group.can_retry);
  assert.equal(notifications.length, 1);
  assert.ok(!JSON.stringify(state.standaloneTasks).includes("sig=private"));
  assert.equal(attempts.length, 37);
  assert.deepEqual(attempts.map(d => d.url), urls);
  const retry = () => send("UNIDL_TASK_ACTION", { source: "gallery", id: group.id, action: "retry" });
  assert.ok((await retry()).ok);
  assert.ok(!(await retry()).ok);
  assert.deepEqual(attempts.slice(-2), attempts.slice(0, 2));
  await drain();
  const finished = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(finished.message, "已完成 37/37");
  assert.equal(finished.status, "done");
  assert.equal(notifications.length, 2);
});

test("local gallery watches results outside recent history and retries a failed task plus a rejected submission", async t => {
  const tasks = [], attempts = [], retries = [];
  let watched;
  const browser = { local: (path, init) => {
    const body = JSON.parse(init.body || "{}");
    if (path === "download") {
      attempts.push(body);
      if (attempts.length === 2) return Response.json({ error: "try again" }, { status: 503 });
      const task = { id: tasks.length.toString(16).padStart(12, "0"), status: "queued" };
      tasks.push(task);
      return Response.json({ ok: true, tasks: [task], count: 1 });
    }
    if (path === "tasks") {
      watched = body.watch;
      return Response.json({ ok: true, tasks: tasks.filter((v, i) => i >= tasks.length - 50 || watched?.includes(v.id)) });
    }
    retries.push(path);
    tasks[0].status = "queued";
    return Response.json({ ok: true, task: tasks[0] });
  }};
  const { send, drop } = await setup(t, { modePref: "local" }, [], browser);
  const urls = Array.from({ length: 54 }, (_, i) => `https://cdn.test/${i}.jpg`);
  const response = await drop({ mode: "image", targetKind: "gallery-urls", urls });
  assert.equal(response.count, 54);
  assert.equal(tasks.length, 53);
  assert.deepEqual(attempts.map(a => a.filename_index), urls.map((_, i) => i + 1));
  assert.equal(new Set(attempts.map(a => a.filename_timestamp)).size, 1);
  tasks.forEach((t, i) => t.status = i ? "done" : "failed");
  await browser.watch();
  assert.equal(watched.length, 53);
  const row = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(row.message, "已完成 52/54 · 失败 2");
  assert.ok(row.can_retry);
  const result = await send("UNIDL_TASK_ACTION", { source: "gallery", id: row.id, action: "retry" });
  assert.ok(result.ok);
  assert.deepEqual(retries, ["tasks/" + tasks[0].id + "/retry"]);
  assert.equal(attempts.length, 55);
  assert.deepEqual(attempts[54], attempts[1]);
  tasks.forEach(t => t.status = "done");
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].message, "已完成 54/54");
});

test("a failed selection capture and canceled transfer are counted separately and never retried as page drops", async t => {
  const { send, drop, downloads } = await setup(t);
  const region = { mode: "image", regionCount: 2, selectedAt: Date.now() };
  await drop({ ...region, regionIndex: 1, regionError: "unreadable frame" });
  await drop({ ...region, regionIndex: 2, targetKind: "direct-image", url: "https://cdn.test/one.png" });
  const group = (await send("UNIDL_GET_STATE")).tasks[0];
  await send("UNIDL_CANCEL_TASK", { source: "standalone", id: group.children[0].id });
  const row = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(row.message, "已完成 0/2 · 失败 1 · 取消 1");
  assert.ok(!row.can_retry);
  assert.equal(downloads.length, 1);
});

test("large local galleries roll past the daemon history limit while retaining the first failed position", async t => {
  const attempts = [], tasks = [];
  const browser = { local: (path, init) => {
    if (path === "download") {
      attempts.push(JSON.parse(init.body));
      const task = { id: tasks.length.toString(16).padStart(12, "0"), status: "queued" };
      tasks.push(task);
      return Response.json({ ok: true, tasks: [task], count: 1 });
    }
    if (path === "tasks") {
      tasks.forEach((t, i) => t.status = i ? "done" : "failed");
      return Response.json({ ok: true, tasks: tasks.slice(-200), active_count: 0 });
    }
    return Response.json({ ok: false }, { status: 404 });
  }};
  const { send, drop } = await setup(t, { modePref: "local" }, [], browser);
  const urls = Array.from({ length: 211 }, (_, i) => `https://cdn.test/${i}.jpg`);
  assert.equal((await drop({ mode: "image", targetKind: "gallery-urls", urls })).count, urls.length);
  assert.ok(tasks.length < urls.length);
  for (let i = 0; i < 6; i++) { await browser.watch(); await flush(); }
  const group = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(group.message, "已完成 210/211 · 失败 1");
  assert.deepEqual(attempts.map(a => a.url), urls);
  assert.ok((await send("UNIDL_TASK_ACTION", { source: "gallery", id: group.id, action: "retry" })).ok);
  assert.equal(attempts.length, 212);
  assert.deepEqual(attempts.at(-1), attempts[0]);
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].message, "已完成 211/211");
});

test("a cold worker continues a suspended gallery from its browser session without replaying completed files", async t => {
  const memory = {};
  const session = {
    get: async () => structuredClone(memory),
    set: async data => Object.assign(memory, structuredClone(data))
  };
  const urls = Array.from({ length: 7 }, (_, i) => `https://cdn.test/${i}.jpg?sig=oneuse`);
  const first = await setup(t, { token: "never-copy" }, [], { session });
  await first.drop({ mode: "image", targetKind: "gallery-urls", urls });
  assert.equal(first.downloads.length, 4);
  await wait(100);
  assert.ok(!JSON.stringify(memory).includes("never-copy"));
  assert.ok(!JSON.stringify(first.state).includes("oneuse"));
  for (const item of first.browsers.values()) item.state = "complete";
  const second = await setup(t, first.state, [...first.browsers.values()], { session });
  second.api.downloads.download = async options => {
    const id = 4 + second.downloads.push(options);
    second.browsers.set(id, { id, state: "complete" });
    return id;
  };
  await second.send("UNIDL_GET_STATE");
  await flush();
  assert.deepEqual(second.downloads.map(d => d.url), urls.slice(4));
  const group = (await second.send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(group.message, "已完成 7/7");
});

test("navigation ends an interrupted box selection without losing accepted downloads or claiming success", async t => {
  const browser = {};
  const { send, drop, downloads, browsers } = await setup(t, {}, [], browser);
  const selectedAt = Date.now();
  for (let i = 1; i <= 2; i++) {
    await drop({ mode: "image", targetKind: "direct-image", url: `https://cdn.test/${i}.png`,
      selectedAt, regionIndex: i, regionCount: 4 });
  }
  browser.updated(tab.id, { status: "loading" }, tab);
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].status, "running");
  for (const b of browsers.values()) b.state = "complete";
  const group = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(group.status, "failed");
  assert.equal(group.message, "已完成 2/4 · 失败 2");
  assert.ok(group.children.some(c => /重新框选/.test(c.error)));
  assert.ok(!group.can_retry);
  assert.equal(downloads.length, 2);
});

test("a selection waits for automatic renewal even if the UI polls a provisional 403", async t => {
  const renewal = gate(), notices = [];
  const tasks = [
    { id: "123456789abc", status: "failed", can_refresh: true, media_hint: "video", error: "HTTP 403" },
    { id: "456789abcdef", status: "done" }
  ];
  let index = 0;
  const browser = { local: path => {
    if (path === "download") return Response.json({ ok: true, count: 1, tasks: [tasks[index++]] });
    if (path === "tasks") return Response.json({ ok: true, tasks, active_count: 0 });
    if (path === "tasks/123456789abc/refresh") {
      Object.assign(tasks[0], { status: "running", error: "", can_refresh: false });
      return Response.json({ ok: true, task: tasks[0], active_count: 1 });
    }
    throw Error("unexpected endpoint " + path);
  }};
  const { api, send, drop } = await setup(t, { modePref: "local" }, [], browser);
  api.tabs.sendMessage = async (_, msg) => notices.push(msg.task);
  api.scripting = { executeScript: async () => {
    await renewal.wait;
    return [{ result: mediaUrl + "?sig=fresh" }];
  }};
  const selectedAt = Date.now();
  for (const regionIndex of [1, 2]) {
    await drop({ mode: "video", targetKind: "media-url",
      url: regionIndex === 1 ? mediaUrl + "?sig=old" : "https://cdn.test/other.mp4",
      selectedAt, regionIndex, regionCount: 2 });
  }
  const polling = browser.watch();
  await flush();
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].status, "running");
  assert.equal(notices.length, 0);
  renewal.open();
  await polling;
  tasks[0].status = "done";
  await browser.watch();
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].message, "已完成 2/2");
  assert.deepEqual(notices.map(t => t.status), ["done"]);
});

test("older local service without watch support resolves only missing gallery IDs via its single-task endpoint", async t => {
  const tasks = [], queried = [];
  const browser = { health: { task_controls: true }, local: (path, init) => {
    if (path === "download") {
      const task = { id: tasks.length.toString(16).padStart(12, "0"), status: "queued" };
      tasks.push(task);
      return Response.json({ ok: true, count: 1, tasks: [task] });
    }
    if (path === "tasks") return Response.json({ ok: true, tasks: tasks.slice(-50), active_count: 0 });
    assert.equal(init.method, "POST");
    const id = path.split("/")[1];
    queried.push(id);
    return Response.json({ ok: true, task: tasks.find(t => t.id === id) });
  }};
  const { send, drop } = await setup(t, { modePref: "local" }, [], browser);
  const urls = Array.from({ length: 57 }, (_, i) => `https://cdn.test/${i}.jpg`);
  await drop({ mode: "image", targetKind: "gallery-urls", urls });
  tasks.forEach((t, i) => t.status = i ? "done" : "failed");
  await browser.watch();
  const group = (await send("UNIDL_GET_STATE")).tasks[0];
  assert.equal(group.message, "已完成 56/57 · 失败 1");
  assert.deepEqual(queried, tasks.slice(0, 7).map(t => t.id));
  assert.ok(group.can_retry);
});

test("filename templates produce safe stems, retaining millisecond precision and sequence numbers", () => {
  const names = globalThis.UniDLFilename;
  const timestamp = names.timestamp(new Date(2026, 0, 2, 3, 4, 5, 6));
  assert.equal(timestamp, "20260102_030405_006");
  const values = { timestamp, title: "潮汐", site: "site.test", index: 4 };
  assert.equal(names.format("{site} {title}_{date}_{time}_{index}", values), "site.test 潮汐_20260102_030405_006_04");
  for (const bad of ["", "{foo}", "{{title}}", "literal", "../{title}", "{title}\\..", "{site}\u202e", "{title}" + "x".repeat(94)]) {
    assert.ok(names.validate(bad), bad);
  }
  assert.equal(names.format("{title}", { title: "con.notes" }), "_con.notes");
  assert.equal(names.format("{title}", { title: "../非法\\文件:名" }), "_非法_文件_名");
  assert.equal(names.format("{title}", { title: "{index}" }), "{index}");
  const long = names.format(names.DEFAULT_TEMPLATE, { ...values, title: "海🦊".repeat(130), total: 5 });
  assert.ok(Buffer.byteLength(long) <= 200 && !long.includes("�"));
  assert.ok(long.endsWith("_20260102_030405_006_04"));
});

test("saved templates cover galleries, converted clips, inline SVG and pasted links", async t => {
  const { send, drop, downloads, state } = await setup(t);
  const save = filenameTemplate => send("UNIDL_SAVE_SETTINGS", { settings: { filenameTemplate } });
  assert.equal((await save("{title}/../")).ok, false);
  assert.equal(state.filenameTemplate, undefined);
  const urls = ["https://cdn.test/one.jpg", "https://cdn.test/two.jpg"];
  await drop({ mode: "image", targetKind: "gallery-urls", title: "图", urls });
  const prefix = downloads[0].filename.slice(0, -7);
  assert.match(prefix, /^uni-dl\/image\/图_\d{8}_\d{6}_\d{3}$/);
  assert.deepEqual(downloads.map(d => d.filename), [prefix + "_01.jpg", prefix + "_02.jpg"]);
  assert.ok((await save("[{site}] {index}_{title}")).ok);
  await drop({ mode: "image", targetKind: "gallery-urls", title: "海", urls });
  await drop({ mode: "image", targetKind: "svg", title: "帆.svg", svgText: "<svg/>" });
  await drop({ mode: "image", targetKind: "gif-video", isSingleDirect: true, url: mediaUrl,
    title: "https://www.example.test/clip.mp4?token=private" });
  assert.deepEqual(downloads.slice(2).map(d => d.filename), [
    "uni-dl/image/[page.test] 01_海.jpg", "uni-dl/image/[page.test] 02_海.jpg",
    "uni-dl/image/[page.test] 01_帆.svg", "uni-dl/image/[page.test] 01_clip.gif"
  ]);
  await save("{site}-{index}");
  await send("UNIDL_BATCH", { payload: { text: "https://www.a.test/a.mp4 https://b.test/b.mp4" } });
  assert.deepEqual(downloads.slice(6).map(d => d.filename), ["uni-dl/video/a.test-01.mp4", "uni-dl/video/b.test-02.mp4"]);
  assert.ok(downloads.every(d => d.conflictAction === "uniquify"));
});

test("mixed selections keep a shared timestamp and visual order in each transport", async t => {
  const {send, drop, downloads, requests} = await setup(t, {}, [],
    {local: () => Response.json({ok: true, count: 1, tasks: []})});
  const selectedAt = Date.now();
  const stamp = globalThis.UniDLFilename.timestamp(new Date(selectedAt));
  const pick = {mode: "image", title: "选区", regionCount: 2, selectedAt};
  for (const modePref of ["standalone", "local"]) {
    await send("UNIDL_SAVE_SETTINGS", {settings: {modePref}});
    assert.ok((await drop({...pick, regionIndex: 1, targetKind: "canvas",
      videoFrame: true, dataUrl: "data:image/png;base64,iVBORw0KGgo="})).ok);
    assert.ok((await drop({...pick, regionIndex: 2, targetKind: "direct-image", url: "https://cdn.test/photo.jpg"})).ok);
  }
  assert.deepEqual(downloads.map(d => d.filename), [
    "uni-dl/image/选区_" + stamp + "_01.png", "uni-dl/image/选区_" + stamp + "_02.jpg"]);
  const jobs = requests.filter(r => /\/api\/(download|save-data)$/.test(r.url)).map(r => JSON.parse(r.body));
  assert.deepEqual(jobs.map(j => [j.filename_timestamp, j.filename_index]), [[stamp,1], [stamp,2]]);
});

test("media requests pass naming metadata to local service, including saved DOM data", async t => {
  const { requests, drop, sniff, send } = await setup(t, { modePref: "local", filenameTemplate: "{title}_{time}" },
    [], { local: () => Response.json({ok: true, count: 1, tasks: []}) });
  await sniff("video");
  await drop({ mode: "image", targetKind: "svg", svgText: "<svg/>" });
  await drop({ mode: "image", targetKind: "gallery-urls", urls: ["https://media.test/a.jpg"] });
  await send("UNIDL_BATCH", {payload:{ text: mediaUrl }});
  const jobs = requests.filter(r => /\/api\/(download|save-data)$/.test(r.url)).map(r => JSON.parse(r.body));
  assert.equal(jobs.length, 4);
  for (const job of jobs) {
    assert.equal(job.filename_template, "{title}_{time}");
    assert.match(job.filename_timestamp, /^\d{8}_\d{6}_\d{3}$/);
  }
});

test("action supplies the saved theme on first toggle and after reinjection", async t => {
  const dockPos = { top: 40, right: 12 };
  const { api, clickAction, opened, send } = await setup(t, { theme: "dark", dockPos, token: "private" });
  const toggles = [];
  api.tabs.sendMessage = async (id, msg) => {
    toggles.push(msg);
    if (toggles.length === 1) throw new Error("tab needs injection");
    return { ok: true };
  };
  const injected = [];
  api.scripting = { executeScript: async options => injected.push(options) };
  clickAction(tab);
  await flush();
  const files = content_scripts.find(group => group.js.includes("dock.js")).js;
  assert.deepEqual(injected, [{ target: { tabId: tab.id }, files }]);
  assert.ok(!files.includes("file_links.js"));
  const expected = { type: "UNIDL_TOGGLE_DOCK", theme: "dark", dockPos };
  assert.deepEqual(toggles, [expected, expected]);
  await send("UNIDL_OPEN_PANEL");
  assert.deepEqual(opened, ["chrome-extension://mock/panel.html#dark"]);
});

test("unknown X players resolve just one slot; a video is never coerced to an animated GIF", async t => {
  const clip = (type, id) => ({ type, video_info: { variants: [
    { content_type: "video/mp4", url: "https://video.twimg.com/" + id + ".mp4" }
  ] } });
  const tweet = { mediaDetails: [
    {type:"photo"}, clip("video","ordinary"), clip("animated_gif","moving")
  ] };
  const { send, drop, requests, downloads } = await setup(t, {}, [], { tweet });
  const url = "https://x.com/user/status/12345";
  const probe = (twitterMediaIndex, link = url) => send("UNIDL_TWEET_KIND", { url: link, twitterMediaIndex });
  assert.equal((await probe(1)).ok, false);
  assert.equal((await probe()).ok, false);
  assert.equal((await probe(2, url + "/video/3")).ok, false);
  assert.equal((await probe(3, "https://other.test/status/12345")).ok, false);
  assert.deepEqual(await probe(2), { ok: true, animated: false, url: "https://video.twimg.com/ordinary.mp4" });
  assert.deepEqual(await probe(3), { ok: true, animated: true, url: "https://video.twimg.com/moving.mp4" });
  assert.equal((await probe(undefined, url + "/video/3")).animated, true);
  const wrong = await drop({ mode:"image", targetKind:"gif-video", url, twitterMediaIndex:2 });
  assert.equal(wrong.ok, false);
  assert.equal(downloads.length, 0);
  assert.ok(!requests.some(r => r.url.endsWith("/api/download")));
  tweet.mediaDetails.pop();
  assert.equal((await probe()).animated, false);
});

test("native GIF and animated WebP bytes are direct downloads; unknown images use the real detected extension", async t => {
  const { api, drop, messages, downloads } = await setup(t);
  const raw = api.runtime.sendMessage;
  api.runtime.sendMessage = async m => ({ ...await raw(m), ext:"gif" });
  for (const suffix of [".gif", ".webp", ""]) {
    const result = await drop({ mode:"image", targetKind:"direct-image", url:"https://media.test/art" + suffix });
    assert.ok(result.ok, result.error);
  }
  assert.deepEqual(messages.map(m => m.action), ["fetchImage"]);
  assert.deepEqual(downloads.slice(0, 2).map(d => d.url), ["https://media.test/art.gif", "https://media.test/art.webp"]);
  checkDefaultNames(downloads, ["uni-dl/image/media.gif", "uni-dl/image/media.webp", "uni-dl/image/media.gif"]);
});

for (const modePref of ["standalone", "local"]) {
  test("video-frame saves only the requested PNG through " + modePref, async t => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const { api, drop, requests, messages, downloads } = await setup(t, { modePref }, [], {
      local: () => Response.json({ ok: true, filename: "still.png" })
    });
    const payload = { mode:"image", targetKind:"video-frame", url:mediaUrl, frameTime:26.52 };
    const raw = api.runtime.sendMessage;
    api.runtime.sendMessage = async m => {
      const res = await raw(m);
      return m.action === "captureFrame" ? { ok:true, dataUrl } : res;
    };
    for (const invalid of [{url:"blob:private"}, {url:stream.url+".m3u8"}, {frameTime:-1}, {frameTime:NaN}]) {
      assert.equal((await drop({...payload,...invalid})).ok, false);
    }
    const res = await drop(payload);
    assert.ok(res.ok, res.error);
    assert.deepEqual([messages[0].action,messages[0].frameTime,messages[0].url], ["captureFrame",26.52,mediaUrl]);
    assert.ok(!requests.some(r => r.url.endsWith("/api/download")));
    if (modePref === "local") {
      assert.equal(downloads.length, 0);
      assert.equal(JSON.parse(requests.find(r => r.url.endsWith("/api/save-data")).body).data_url, dataUrl);
    } else {
      assert.deepEqual(messages.map(m=>m.action), ["captureFrame", "createBlob"]);
      assert.equal(messages[1].dataUrl, dataUrl);
      checkDefaultNames(downloads, ["uni-dl/image/media.png"]);
    }
    api.runtime.sendMessage = async () => ({ok:false, error:"no frame"});
    assert.equal((await drop(payload)).ok, false);
    assert.ok(!requests.some(r => r.url.endsWith("/api/download")));
    assert.equal(downloads.length, modePref === "local" ? 0 : 1);
  });

  test("a single X GIF is resolved by media position in " + modePref, async t => {
    const clip = id => ({ type: "animated_gif", video_info: { variants: [
      { content_type: "video/mp4", url: "https://video.twimg.com/tweet_video/" + id + ".mp4" }
    ] } });
    const tweet = { mediaDetails: [{ type: "photo" }, clip("wanted"), clip("unrelated")] };
    const { drop, downloads, messages, requests } = await setup(t, { modePref }, [], { tweet });
    const payload = { mode: "image", targetKind: "gif-video", url: "https://x.com/u/status/9878" };
    const result = await drop({ ...payload, twitterMediaIndex: 2 });
    assert.equal(result.ok, true, result.error);
    // Neither a missing position with two clips nor a mismatched photo may expand to the post.
    assert.equal((await drop(payload)).ok, false);
    assert.equal((await drop({ ...payload, twitterMediaIndex: 1 })).ok, false);
    const jobs = requests.filter(r => r.url.endsWith("/api/download")).map(r => JSON.parse(r.body));
    const expected = "https://video.twimg.com/tweet_video/wanted.mp4";
    if (modePref === "local") {
      assert.deepEqual(jobs.map(j => [j.url, j.category, j.as_gif]), [[expected, "image", true]]);
      assert.equal(downloads.length, 0);
    } else {
      assert.deepEqual(messages.filter(m => m.action === "convertToGif").map(m => m.url), [expected]);
      checkDefaultNames(downloads, ["uni-dl/image/media.gif"]);
      assert.equal(jobs.length, 0);
    }
  });
}

const art = "https://www.pixiv.net/artworks/12345";
const archive = "https://i.pximg.net/img-zip-ugoira/img/12345_ugoira1920x1080.zip";
const frames = [{ file: "000000.jpg", delay: 80 }, { file: "000001.jpg", delay: 125 }];
const pixiv = {
  "12345": { body: { illustType: 2 } },
  "12345/ugoira_meta": { body: { originalSrc: archive, src: archive.replace("1920", "600"), frames } },
  "45678": { body: { illustType: 0 } }
};

for (const modePref of ["standalone", "local"]) {
  test("Pixiv canvas, poster, recommendation and artwork resolve the animation in " + modePref, async t => {
    const { drop, downloads, messages, requests, rules } = await setup(t, { modePref }, [], { pixiv });
    const picks = [
      { targetKind: "canvas", pageUrl: art, pixivId: "12345" },
      { targetKind: "direct-image", pageUrl: art, pixivId: "12345", pixivUgoira: true,
        url: "https://i.pximg.net/img-original/12345_ugoira0.png" },
      { targetKind: "direct-image", pageUrl: art + "9", pixivId: "12345",
        url: "https://i.pximg.net/img-master/12345_p0_square1200.jpg" },
      { targetKind: "permalink", url: "https://www.pixiv.net/en/artworks/12345?lang=en" },
      { targetKind: "page", pageUrl: art, url: art }
    ];
    for (const pick of picks) {
      const result = await drop({ mode: "image", forceDownload: true, ...pick });
      assert.equal(result.ok, true, result.error);
    }
    assert.ok(!requests.some(r => r.url.endsWith("/api/save-data")));
    const jobs = requests.filter(r => r.url.endsWith("/api/download")).map(r => JSON.parse(r.body));
    assert.ok(requests.filter(r => r.url.includes("/ajax/")).every(r => r.credentials === "include"));
    if (modePref === "local") {
      assert.equal(jobs.length, picks.length);
      for (const j of jobs) {
        assert.deepEqual([j.url, j.referer, j.engine, j.media_hint, j.category, j.as_gif],
          [art, art, "gallery", "ugoira", "image", true]);
      }
      assert.equal(downloads.length, 0);
      assert.equal(messages.length, 0);
    } else {
      assert.equal(jobs.length, 0);
      assert.equal(messages.length, picks.length);
      assert.equal(downloads.length, picks.length);
      for (const m of messages) assert.deepEqual([m.action, m.url, m.frames], ["convertUgoira", archive, frames]);
      checkDefaultNames(downloads, picks.map(() => "uni-dl/image/12345_ugoira.gif"));
      const rule = rules.find(r => r.addRules?.[0].condition.urlFilter === "|" + archive + "|").addRules[0];
      assert.equal(rule.action.requestHeaders.find(h => h.header === "referer").value, "https://www.pixiv.net/");
      assert.ok(rules.some(r => !r.addRules && r.removeRuleIds.includes(rule.id)));
    }
  });
  test("Pixiv ordinary pages remain single-image drops in " + modePref, async t => {
    const { drop, downloads, messages, requests } = await setup(t, { modePref }, [], { pixiv });
    const urls = [0, 1].map(n => "https://i.pximg.net/img-original/45678_p" + n + ".png");
    for (const url of urls) {
      const result = await drop({ mode: "image", targetKind: "direct-image", url, pageUrl: art, pixivId: "45678" });
      assert.equal(result.ok, true, result.error);
    }
    const jobs = requests.filter(r => r.url.endsWith("/api/download")).map(r => JSON.parse(r.body));
    assert.deepEqual((modePref === "local" ? jobs : downloads).map(item => item.url), urls);
    assert.equal(messages.length, 0);
    assert.equal(requests.filter(r => r.url.includes("/ajax/")).length, 1);
  });
}

test("auto mode keeps the Ugoira selection if the daemon goes offline before submission", async t => {
  const { drop, downloads, messages } = await setup(t, { modePref: "auto" }, [], { pixiv });
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url.endsWith("/api/health")) throw new TypeError("offline");
    return original(url, init);
  };
  const result = await drop({ mode: "image", targetKind: "canvas", pageUrl: art, pixivId: "12345" });
  assert.equal(result.modeUsed, "standalone", result.error);
  assert.deepEqual(messages.map(m => m.action), ["convertUgoira"]);
  checkDefaultNames(downloads, ["uni-dl/image/12345_ugoira.gif"]);
});

test("unavailable or incomplete Pixiv Ugoira never silently downloads a single frame", async t => {
  const { drop, downloads, messages } = await setup(t, {}, [], { pixiv: {
    "12345": { body: { id: "12345" } },
    "111/ugoira_meta": { body: { src: archive, frames: frames.slice(0, 1) } },
    "222/ugoira_meta": { body: { src: "https://i.pximg.net.other.test/fake.zip", frames } }
  } });
  const poster = await drop({ mode: "image", pageUrl: art, targetKind: "direct-image", pixivId: "12345",
    url: "https://i.pximg.net/img-master/12345_p0_square1200.jpg" });
  assert.equal(poster.ok, false);
  assert.match(poster.error, /Pixiv/);
  for (const pixivId of ["111", "222", "333"]) {
    const result = await drop({ mode: "image", pageUrl: art, targetKind: "canvas", pixivId });
    assert.equal(result.ok, false);
    assert.match(result.error, /Pixiv/);
  }
  assert.equal(messages.length, 0);
  assert.equal(downloads.length, 0);
});

test("half-hour check works with no open panel and only offers releases from the project", async t => {
  const browser = { release: { tag_name: "v0.5.10", html_url: "https://elsewhere.test/" } };
  const { alarms, badges, opened, requests, send, onAlarm, state } = await setup(t, { remoteReleaseCache: null }, [], browser);
  assert.equal(alarms.length, 1);
  const [alarm] = alarms;
  assert.equal(alarm.periodInMinutes, 30);
  await onAlarm({ name: "other" });
  assert.equal(requests.length, 0);
  await Promise.all([onAlarm(alarm), onAlarm(alarm)]);
  const github = requests.filter(r => r.url.startsWith("https://api.github.com/"));
  assert.equal(github.length, 1);
  assert.equal(github[0].credentials, "omit");
  assert.equal(badges.at(-1), "↑");
  const first = (await send("UNIDL_GET_STATE")).remoteUpdate;
  assert.equal(first.latest, "0.5.10");
  assert.equal(first.action, "release");
  assert.ok(first.announce);
  assert.ok(!(await send("UNIDL_GET_STATE")).remoteUpdate.announce);
  assert.ok((await send("UNIDL_OPEN_UPDATE", { action: first.action })).ok);
  assert.deepEqual(opened, ["https://github.com/kkchara/uni-dl/releases/latest"]);
  await send("UNIDL_DISMISS_UPDATE", { key: first.key });
  assert.equal(state.dismissedUpdate, first.key);
  assert.equal(badges.at(-1), "");
  assert.ok((await send("UNIDL_GET_STATE")).remoteUpdate.dismissed);
  browser.fileVersion = "0.5.10";
  const synced = (await send("UNIDL_GET_STATE", { force: true })).versionMismatch;
  assert.equal(synced.kind, "reload");
  assert.ok(synced.announce && !synced.dismissed);
  await send("UNIDL_OPEN_UPDATE", { action: synced.action });
  assert.equal(opened.at(-1), "chrome://extensions/");
});

test("recent daemon result avoids duplicate GitHub polling and checks this actual unpacked directory", async t => {
  const browser = {
    health: { version: "0.5.2", update_status: {
      checked_at: Math.floor(Date.now() / 1000), latest_version: "0.5.2",
      extension_version: "0.5.2", extension_updated: true
    }},
    alarm: { periodInMinutes: 30 }
  };
  const { send, requests, alarms, startup } = await setup(t, { modePref: "auto", remoteReleaseCache: null }, [], browser);
  await startup();
  assert.deepEqual(alarms, []);
  const info = await send("UNIDL_GET_STATE");
  assert.equal(info.remoteUpdate.kind, "available");
  assert.equal(info.versionMismatch, null);
  assert.equal(requests.some(r => r.url.startsWith("https://api.github.com/")), false);
  browser.fileVersion = "0.5.2";
  const ready = (await send("UNIDL_GET_STATE", { force: true })).versionMismatch;
  assert.equal(ready.kind, "reload");
  assert.equal(ready.action, "manage");
});

test("Firefox reload guidance and inactive update checks never clobber a download count", async t => {
  const browser = { manifest: {browser_specific_settings: {gecko: {}}}, fileVersion: "0.5.2" };
  const { send, opened, badges, api } = await setup(t, { standaloneTasks: [
    { id: "active", status: "running", downloadId: 1 }
  ] }, [{ id: 1, state: "in_progress" }], browser);
  const info = (await send("UNIDL_GET_STATE")).versionMismatch;
  assert.equal(info.kind, "reload");
  assert.equal(info.announce, undefined);
  assert.equal(badges.at(-1), "1");
  await send("UNIDL_OPEN_UPDATE", { action: info.action });
  assert.deepEqual(opened, ["about:debugging#/runtime/this-firefox"]);
  api.tabs.create = async () => { throw new Error("restricted page"); };
  const fallback = await send("UNIDL_OPEN_UPDATE", { action: info.action });
  assert.equal(fallback.ok, false);
  assert.match(fallback.error, /about:debugging/);
});

test("transient release errors are throttled when the panel polls, future alarms recover", async t => {
  const browser = {};
  const { requests, onAlarm, alarms, state, send } = await setup(t, { remoteReleaseCache: null }, [], browser);
  await onAlarm(alarms[0]);
  for (let i = 0; i < 3; i++) await send("UNIDL_GET_STATE");
  assert.equal(requests.filter(r => r.url.startsWith("https://api.github.com/")).length, 1);
  browser.release = {tag_name: "v0.6.0"};
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 30 * 60 * 1000);
  await onAlarm(alarms[0]);
  assert.equal(state.remoteReleaseCache.latest, "0.6.0");
  assert.equal(requests.filter(r => r.url.startsWith("https://api.github.com/")).length, 2);
});

test("new daemon rows from the seconds-based API survive the history cut", async t => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: "old" + i, status: "done", created_at: Date.now() - 86400000 }));
  const { send } = await setup(t, { modePref: "auto", standaloneTasks: rows });
  const result = await send("UNIDL_GET_STATE");
  assert.equal(result.tasks[0].id, "new");
});

test("signed media links remain usable without keeping their signatures in task history", async t => {
  const { state, downloads, drop } = await setup(t);
  const url = mediaUrl + "?sig=private";
  assert.ok((await drop({ mode:"video", targetKind:"media-url", url })).ok);
  assert.equal(downloads[0].url, url);
  assert.ok(!JSON.stringify(state.standaloneTasks).includes("sig=private"));
});

test("native completion rejects empty files and HTML/JSON masquerading as media", async t => {
  const { send, drop, browsers, changed } = await setup(t);
  const results = [
    [{ fileSize: 0, bytesReceived: 0 }, "空文件"],
    [{ mime: "TEXT/HTML; charset=UTF-8" }, "网页"],
    [{ mime: "application/problem+json" }, "接口"],
    [{ mime: "image/svg+xml", fileSize: 200 }, ""],
    [{ mime: "application/octet-stream", fileSize: -1 }, ""]
  ];
  for (const [fields, error] of results) {
    const res = await drop({ mode: "video", targetKind: "media-url", url: mediaUrl });
    assert.ok(res.ok, res.error);
    const id = browsers.size;
    Object.assign(browsers.get(id), { state:"complete", ...fields });
    changed({ id, state:{ current:"complete" } });
    await flush();
    const task = (await send("UNIDL_GET_STATE")).tasks.find(t => t.downloadId === id);
    assert.equal(task.status, error ? "failed" : "done");
    if (error) assert.match(task.error, new RegExp(error));
  }
});

test("restart reconciles persisted native and interrupted offscreen tasks", async t => {
  const { send } = await setup(t, { standaloneTasks: [
    { id: "saved", status: "running", downloadId: 9 },
    { id: "lost", status: "running" }
  ] }, [{ id: 9, state: "complete" }]);
  const result = await send("UNIDL_GET_STATE");
  assert.equal(result.activeCount, 0);
  assert.deepEqual(result.tasks.map(t => t.status), ["done", "failed"]);
});

test("GIF batch and direct video image drops send only GIFs to the image directory", async t => {
  const { send, drop, messages, downloads, changed } = await setup(t);
  const batch = await send("UNIDL_BATCH", { payload: { text: mediaUrl, mode: "gif" } });
  assert.ok(batch.ok, batch.error);
  const direct = await drop({ mode: "image", targetKind: "gif-video", isSingleDirect: true, url: mediaUrl });
  assert.ok(direct.ok, direct.error);
  assert.deepEqual(messages.map(m => m.action), ["convertToGif", "convertToGif"]);
  checkDefaultNames(downloads, ["uni-dl/image/media.gif", "uni-dl/image/media.gif"]);
  changed({ id: 1, state: { current: "complete" } });
  changed({ id: 2, state: { current: "interrupted" } });
  await flush();
  assert.equal(messages.filter(m => m.action === "revoke").length, 2);
});

test("sniffed extensionless HLS keeps its kind and audio intent", async t => {
  const { sniff, messages, downloads, rules } = await setup(t);
  assert.equal((await sniff("audio")).ok, true);
  assert.equal(messages[0].action, "mergeHls");
  assert.equal(messages[0].extractAudio, true);
  checkDefaultNames(downloads, ["uni-dl/audio/media.aac"]);
  assert.deepEqual(rules[0].addRules[0].condition.initiatorDomains, ["mock"]);
  assert.deepEqual(rules.at(-1).removeRuleIds, [rules[0].addRules[0].id]);
});

test("cancel blocks a late offscreen result and revokes it", async t => {
  const { api, state, send, sniff, messages, downloads } = await setup(t);
  const held = gate(), started = gate();
  const original = api.runtime.sendMessage;
  api.runtime.sendMessage = async msg => {
    if (msg.action === "mergeHls") {
      started.open();
      await held.wait;
    }
    return original(msg);
  };
  const pending = sniff("video");
  await started.wait;
  const { id } = state.standaloneTasks[0];
  assert.ok((await send("UNIDL_CANCEL_TASK", { source: "standalone", id })).ok);
  held.open();
  assert.ok((await pending).canceled);
  assert.equal(state.standaloneTasks[0].status, "canceled");
  assert.deepEqual(downloads, []);
  assert.equal(messages.find(m => m.action === "cancel").taskId, id);
  assert.equal(messages.find(m => m.action === "revoke").blobUrl, "blob:" + id);
});

test("native cancel uses the stored browser id and ignores late completion", async t => {
  const { api, drop, send, state, changed, rules } = await setup(t);
  assert.ok((await drop({ mode: "video", targetKind: "media-url", url: mediaUrl })).ok);
  const task = state.standaloneTasks[0];
  const rule = rules[0].addRules[0];
  assert.equal(rule.condition.urlFilter, "|" + mediaUrl + "|");
  assert.deepEqual(rule.condition.tabIds, [-1]);
  api.downloads.cancel = async id => {
    assert.equal(id, task.downloadId);
    changed({ id, state: { current: "interrupted" } });
  };
  const cancel = await send("UNIDL_CANCEL_TASK", { source: "standalone", id: task.id });
  assert.ok(cancel.ok, cancel.error);
  changed({ id: task.downloadId, state: { current: "complete" } });
  await flush();
  assert.equal(state.standaloneTasks[0].status, "canceled");
  assert.deepEqual(rules.at(-1).removeRuleIds, [rule.id]);
});

const action = (send, id, action, source = "standalone") =>
  send("UNIDL_TASK_ACTION", { id, source, action });

test("native pause, speed, bulk controls, clearing history and cancel while paused", async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const { drop, send, browsers, changed, downloads } = await setup(t);
  const payload = { mode: "video", targetKind: "media-url", url: mediaUrl };
  await drop(payload);
  assert.equal((await drop(payload)).duplicate, "active");
  await drop({ ...payload, forceDownload: true });
  assert.equal(downloads.length, 2);
  const first = browsers.get(1);
  Object.assign(first, { bytesReceived: 512, totalBytes: 4096 });
  let info = await send("UNIDL_GET_STATE");
  const { id } = info.tasks.find(row => row.downloadId === 1);
  assert.ok(info.tasks.every(row => row.can_pause && !row.can_resume));
  first.bytesReceived += 1024;
  now += 1000;
  const row = (await send("UNIDL_GET_STATE")).tasks.find(r => r.id === id);
  assert.equal(row.progress, 37.5);
  assert.match(row.message, /1 KB\/s.*剩 3 秒/);
  assert.ok((await action(send, id, "pause")).ok);
  assert.equal((await action(send, id, "pause")).ok, false);
  assert.ok((await action(send, null, "pause-all")).ok);
  await send("UNIDL_CLEAR_TASKS");
  info = await send("UNIDL_GET_STATE");
  assert.equal(info.activeCount, 0);
  assert.equal(info.tasks.length, 2);
  assert.ok(info.tasks.every(r => r.status === "paused" && r.can_resume));
  assert.ok((await action(send, null, "resume-all")).ok);
  assert.equal((await send("UNIDL_GET_STATE")).activeCount, 2);
  first.paused = true;
  changed({ id: 1, paused: { current: true } });
  await flush();
  assert.ok((await send("UNIDL_CANCEL_TASK", { id, source: "standalone" })).ok);
  changed({ id: 1, state: { current: "complete" } });
  await flush();
  assert.equal((await send("UNIDL_GET_STATE")).tasks.find(r => r.id === id).status, "canceled");
});

test("native pause survives a worker restart and failed conversions retry with their original intent", async t => {
  const { send, drop, api, messages, downloads } = await setup(t,
    { standaloneTasks: [{ id: "kept", status: "paused", downloadId: 15 }] },
    [{ id: 15, state: "in_progress", paused: true }]);
  assert.ok((await action(send, "kept", "resume")).ok);
  const post = api.runtime.sendMessage;
  api.runtime.sendMessage = async () => ({ ok: false, error: "network" });
  assert.equal((await drop({ mode: "image", targetKind: "gif-video", isSingleDirect: true, url: mediaUrl })).ok, false);
  api.runtime.sendMessage = post;
  const job = (await send("UNIDL_GET_STATE")).tasks.find(t => t.status === "failed");
  assert.ok(job.can_retry && !job.can_pause);
  assert.ok((await action(send, job.id, "retry")).ok);
  assert.deepEqual(messages.map(m => m.action), ["convertToGif"]);
  checkDefaultNames(downloads, ["uni-dl/image/media.gif"]);
  const active = (await send("UNIDL_GET_STATE")).tasks.find(t => t.id === job.id);
  assert.ok(!active.can_retry && !active.can_pause && active.status === "running");
});

test("opt-in ordinary links are sent only to a capable loopback daemon", async t => {
  const browser = { health: { task_controls: true } };
  const { send, requests } = await setup(t, { modePref: "auto" }, [], browser);
  const url = "https://files.test/setup.zip?sig=one";
  const click = () => send("UNIDL_FILE_CLICK", { url });
  const save = settings => send("UNIDL_SAVE_SETTINGS", { settings });
  assert.equal((await click()).ok, false);
  await send("UNIDL_GET_STATE");
  assert.equal(requests.find(r => r.url.endsWith("/api/tasks")).method, "POST");
  await save({ captureFiles: true });
  assert.ok((await click()).ok);
  await save({ modePref: "standalone" });
  assert.equal((await click()).ok, false);
  await save({ modePref: "auto", endpoint: "https://remote.test", token: "test" });
  assert.equal((await click()).ok, false);
  browser.health.task_controls = false;
  await save({ endpoint: "http://127.0.0.1:17890" });
  assert.equal((await click()).ok, false);
  const jobs = requests.filter(r => r.url.endsWith("/api/download")).map(r => JSON.parse(r.body));
  assert.deepEqual(jobs.map(j => [j.url, j.category, j.media_hint, j.engine]), [[url, "file", "file", "direct"]]);
  assert.ok(!("filename_template" in jobs[0]) && !("filename_timestamp" in jobs[0]));
});

test("file capture leaves normal clicks alone and hands failed submissions back to the browser", async () => {
  let change, listener, fallback, handled = 0;
  const chrome = {
    storage: {
      local: { get: async defaults => defaults },
      onChanged: { addListener: callback => { change = callback; } }
    },
    runtime: { id: "fixture", sendMessage: async () => ({ ok: ++handled === 1 }) }
  };
  const window = {
    addEventListener: (type, fn) => { if (type === "click") listener = fn; },
    removeEventListener: () => { listener = null; }
  };
  const document = { createElement: () => ({ click() { fallback = this; } }) };
  runInNewContext(readFileSync(new URL("../extension/file_links.js", import.meta.url), "utf8"),
    { chrome, window, document });
  await flush();
  assert.equal(listener, null);
  change({ captureFiles: { newValue: true } }, "local");
  const anchor = Object.assign(new URL("https://example.org/data.ZIP?token=demo"), {
    download: "file.zip", hasAttribute: key => key === "download", relList: { contains: () => false }
  });
  const event = { isTrusted: true, button: 0, cancelable: true, target: { closest: () => anchor } };
  let prevented = 0;
  event.preventDefault = () => { prevented++; };
  for (const override of [{ isTrusted: false }, { ctrlKey: true }, { defaultPrevented: true }, { button: 2 }]) {
    await listener({ ...event, ...override });
  }
  const href = anchor.href;
  for (const u of ["blob:https://a.test/id", "https://a.test/watch?x=.zip", mediaUrl]) {
    anchor.href = u;
    await listener(event);
  }
  assert.equal(prevented, 0);
  anchor.href = href;
  await listener(event);
  assert.equal(prevented, 1);
  assert.ok(!fallback);
  await listener(event);
  assert.equal(fallback.href, href);
  assert.equal(fallback.download, anchor.download);
  change({ modePref: { newValue: "standalone" } }, "local");
  assert.equal(listener, null);
});

test("expired link is refreshed at most once from the original tab, then can be explicitly rebound", async t => {
  const id = "a123456789ab", url = mediaUrl + "?sig=old";
  const task = { id, status: "failed", url, can_refresh: true, media_hint: "video", error: "HTTP 403" };
  const browser = {
    local: endpoint => {
      if (endpoint === "download") return Response.json({ ok: true, count: 1, tasks: [task] });
      if (endpoint === "tasks") return Response.json({ ok: true, active_count: 0, tasks: [task] });
      if (endpoint.startsWith("tasks/" + id)) return Response.json({ ok: true, task, active_count: 1 });
      throw Error("unexpected endpoint " + endpoint);
    }
  };
  const { api, send, drop, requests } = await setup(t, { modePref: "local" }, [], browser);
  const drag = url => drop({ mode: "video", targetKind: "media-url", url });
  const urls = () => requests.filter(r => r.url.endsWith("/refresh")).map(r => JSON.parse(r.body).url);
  api.scripting = { executeScript: async ({ target, args }) => {
    assert.equal(target.tabId, tab.id);
    assert.equal(args[0], pageUrl);
    return [{ result: mediaUrl + "?sig=new" }];
  }};
  assert.ok((await drag(url)).ok);
  await browser.watch();
  await browser.watch();
  assert.deepEqual(urls(), [mediaUrl + "?sig=new"]);
  assert.ok((await action(send, id, "refresh", "boost")).ok);
  assert.equal((await send("UNIDL_GET_STATE")).tasks[0].refresh_pending, true);
  assert.equal((await drag(mediaUrl + ".other")).ok, false);
  assert.ok((await drag(mediaUrl + "?sig=manual")).ok);
  assert.deepEqual(urls(), [mediaUrl + "?sig=new", mediaUrl + "?sig=manual"]);
  assert.equal(requests.filter(r => r.url.endsWith("/api/download")).length, 1);
  assert.ok(!(await send("UNIDL_GET_STATE")).tasks[0].refresh_pending);
  for (const a of ["pause", "resume", "retry", "promote"]) {
    assert.ok((await action(send, id, a, "boost")).ok);
    assert.equal(requests.at(-1).url.split("/").pop(), a);
  }
  assert.equal((await action(send, id, "shutdown", "boost")).ok, false);
});

test("daemon rejection is surfaced instead of confirming cancellation", async t => {
  const { send } = await setup(t, { modePref: "local" });
  const response = await send("UNIDL_CANCEL_TASK", { source: "boost", id: "finished" });
  assert.equal(response.ok, false);
  assert.ok(response.error);
});

test("concurrent DOM exports share creation and rejected saves reach failed", async t => {
  const { api, drop, state, messages } = await setup(t);
  const held = gate(), started = gate();
  let opened = 0;
  api.offscreen.createDocument = async () => { opened++; started.open(); await held.wait; };
  api.downloads.download = async () => { throw new Error("mock save error"); };
  const tasks = [1, 2].map(() => drop({ targetKind: "svg", mode: "image", svgText: "<svg/>" }));
  await started.wait;
  await flush();
  held.open();
  const results = await Promise.all(tasks);
  assert.equal(opened, 1);
  assert.ok(results.every(r => !r.ok));
  assert.deepEqual(state.standaloneTasks.map(t => t.status), ["failed", "failed"]);
  assert.equal(messages.filter(m => m.action === "revoke").length, 2);
});

test("locked local mode rejects DOM fallback and unrelated services", async t => {
  const { drop, downloads, requests } = await setup(t, { modePref: "local" });
  globalThis.fetch = async () => { throw new TypeError("offline"); };
  assert.equal((await drop({ targetKind: "svg", mode: "image", svgText: "<svg/>" })).ok, false);
  globalThis.fetch = async () => Response.json({ ok: true, app: "other" });
  assert.equal((await drop({ mode: "video", targetKind: "media-url", url: mediaUrl })).ok, false);
  assert.deepEqual(downloads, []);
  assert.deepEqual(requests, []);
});

test("local auto-connect, explicit remote credentials, no remote page cookies", async t => {
  const { send, sniff, requests, api } = await setup(t, { modePref: "auto" });
  assert.ok((await sniff("video")).ok);
  const local = JSON.parse(requests.at(-1).body);
  assert.equal(local.cookies.length, 1);
  assert.equal(local.engine, "ytdlp");
  const save = (endpoint, token) => send("UNIDL_SAVE_SETTINGS", { settings: { endpoint, token } });
  const count = requests.length;
  assert.equal((await save("http://media.test", "fixture")).ok, false);
  assert.equal((await save("https://media.test", "")).ok, false);
  assert.equal(requests.length, count);
  const getCookies = t.mock.method(api.cookies, "getAll");
  assert.ok((await save("https://media.test", "fixture")).ok);
  assert.ok((await sniff("audio")).ok);
  assert.equal(getCookies.mock.callCount(), 0);
  const remote = requests.at(-1);
  assert.equal(remote.url, "https://media.test/api/download");
  assert.equal(remote.headers.Authorization, "Bearer fixture");
  assert.equal(remote.redirect, "error");
  assert.equal(remote.credentials, "omit");
  assert.deepEqual(JSON.parse(remote.body).cookies, []);
});

function observe(browser, url, { frameId = 0, documentUrl = pageUrl, size = 100000, mime = "video/mp4", defer } = {}) {
  const details = {
    url, requestId: url, tabId: tab.id, frameId, documentUrl, statusCode: 200,
    responseHeaders: [{name: "Content-Type", value: mime}, {name: "Content-Length", value: String(size)}]
  };
  browser.sent(details);
  if (!defer) browser.received(details);
  return details;
}

for (const modePref of ["standalone", "local"]) {
  test(`${modePref}: a video and its audio use the same pointed player, never the largest file`, async t => {
    const browser = {};
    const { drop, downloads, requests, messages } = await setup(t, { modePref }, [], browser);
    browser.updated(tab.id, { url: pageUrl }, tab);
    const url = "https://cdn.test/clip1234/target.mp4";
    observe(browser, url);
    observe(browser, "https://cdn.test/clip12345/another.mp4", { size: 20000000 });
    observe(browser, "https://cdn.test/other.mp3", { mime: "audio/mpeg" });
    observe(browser, "https://cdn.test/clip1234/advert.mp4", { frameId: 1, documentUrl: "https://ad.test/", size: 9000000 });
    const mediaContext = { player: "video", documentUrl: pageUrl, topUrl: pageUrl, otherPlayers: true };
    const payload = { targetKind: "page", mode: "video", url: pageUrl, mediaContext };
    const ambiguous = await drop(payload);
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error, /手动选择/);
    assert.equal(downloads.length, 0);
    assert.equal(requests.filter(r => r.url.endsWith("/api/download")).length, 0);
    mediaContext.mediaId = "clip1234";
    assert.ok((await drop(payload)).ok);
    assert.ok((await drop({ ...payload, mode: "audio" })).ok);
    if (modePref === "local") {
      const jobs = requests.filter(r => r.url.endsWith("/api/download")).map(r => JSON.parse(r.body));
      assert.deepEqual(jobs.map(job => job.url), [url, url]);
      assert.equal(jobs[1].audio_only, true);
    } else {
      assert.equal(downloads[0].url, url);
      assert.equal(messages.find(m => m.action === "extractAudio")?.url, url);
    }
  });
}

test("sniffed streams do not leak into pasted links, another post or the next SPA route", async t => {
  const browser = {};
  const { send, drop, downloads } = await setup(t, {}, [], browser);
  browser.updated(tab.id, { url: pageUrl }, tab);
  observe(browser, "https://cdn.test/previous.mp4");
  const state = await send("UNIDL_GET_STATE");
  assert.equal(state.sniffedCount, 1);
  assert.equal((await drop({ mode: "video", targetKind: "permalink", url: "https://page.test/another" })).ok, false);
  assert.equal((await send("UNIDL_BATCH", { payload: { text: pageUrl, mode: "video" } })).ok, false);
  const delayed = observe(browser, "https://cdn.test/late.mp4", { defer: true });
  const url = "https://page.test/next";
  browser.updated(tab.id, { url }, { ...tab, url });
  browser.received(delayed);
  assert.equal((await send("UNIDL_GET_STATE")).sniffedCount, 0);
  const stale = await send("UNIDL_DOWNLOAD_SNIFFED", { stream: state.sniffedStreams[0], mode: "video", pageUrl });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /页面已切换/);
  assert.equal(downloads.length, 0);
});

test("frame and X player drops cannot widen to other videos", async t => {
  const clip = url => ({ type: "video", video_info: { variants: [{ content_type: "video/mp4", url }] } });
  const browser = { tweet: { mediaDetails: [clip("https://cdn.test/other.mp4"), clip(mediaUrl)] } };
  const { api, drop, downloads } = await setup(t, {}, [], browser);
  browser.updated(tab.id, { url: pageUrl }, tab);
  const frame = "https://frame.test/embed/4";
  const url = "https://cdn.test/frame.mp4";
  observe(browser, "https://cdn.test/root.mp4");
  observe(browser, url, { frameId: 8, documentUrl: "https://frame.test/" });
  observe(browser, "https://cdn.test/ad.mp4", { frameId: 7, documentUrl: "https://frame.test/" });
  api.scripting = { executeScript: async ({ target, args }) => {
    assert.deepEqual(target.frameIds.sort(), [7, 8]);
    assert.deepEqual(args, [frame]);
    return [{ frameId: 7, result: null }, { frameId: 8, result: Date.now() - 1000 }];
  } };
  const target = { mode: "video", targetKind: "permalink" };
  assert.ok((await drop({ ...target, url: frame,
    mediaContext: { frame: true, topUrl: pageUrl, documentUrl: frame } })).ok);
  const tweet = "https://x.com/user/status/12345";
  assert.ok((await drop({ ...target, url: tweet + "/video/2" })).ok);
  const ambiguous = await drop({ ...target, url: tweet,
    mediaContext: { player: "video", topUrl: pageUrl, documentUrl: pageUrl } });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /手动选择/);
  const protectedClip = "https://video.twimg.com/ext_tw_video/9950/vid/normal.mp4";
  observe(browser, protectedClip);
  assert.ok((await drop({ ...target, url: tweet, mediaContext: {
    player: "video", topUrl: pageUrl, documentUrl: pageUrl, mediaId: "9950", otherPlayers: true
  } })).ok);
  assert.deepEqual(downloads.map(item => item.url), [url, mediaUrl, protectedClip]);
});

test("site adapters read only the expected document and retain their standalone routes", async () => {
  const note = "0123456789abcdef01234567";
  const cases = [
    ["bilibili", "https://www.bilibili.com/video/BV1abcdef123", {
      __INITIAL_STATE__: { bvid: "BV1abcdef123" },
      __playinfo__: { data: { durl: [{ url: mediaUrl }] } }
    }],
    ["kuaishou", "https://www.kuaishou.com/short-video/abcd", {
      __APOLLO_STATE__: { defaultClient: { "VisionVideoDetailPhoto:abcd": { photoUrl: mediaUrl } } }
    }],
    ["xiaohongshu", "https://www.xiaohongshu.com/explore/" + note, {
      __INITIAL_STATE__: { note: { noteDetailMap: { [note]: { note: {
        type: "video", video: { media: { stream: { h264: [{ masterUrl: mediaUrl }] } } }
      } } } } }
    }]
  ];
  for (const [platform, url, window] of cases) {
    assert.equal(detectPlatform(url), platform);
    // executeScript serializes the function without the module's lexical scope.
    const func = pageStateReader(platform);
    const read = expected => runInNewContext("("+func.toString()+")(expected)", {
      location: new URL(url), window, expected
    });
    assert.equal(read(url + "/another"), null);
    const result = await extractStandalone(platform, url, "video", { liveState: read(url) });
    assert.equal(result.platform, platform);
    assert.equal(result.items[0].url, mediaUrl);
    if (platform === "bilibili") {
      window.__INITIAL_STATE__.bvid = "BV1otherpost";
      assert.equal(read(url), null);
    }
  }
  assert.equal(pageStateReader("youtube"), null);
});

test("standalone dispatch preserves Douyin fallback, ambiguous players and generic HTML handling", async t => {
  const url = "https://www.douyin.com/video/123456789012345678";
  const blocked = async () => { throw new Error("limited"); };
  const sniffed = [{ kind: "video", url: mediaUrl }];
  const opts = { fetchTextWithHeaders: blocked, sniffed };
  const result = await extractStandalone("douyin", url, "audio", opts);
  assert.equal(result.items[0].url, mediaUrl);
  assert.equal(result.items[0].extractAudio, true);
  sniffed.push({ kind: "video", url: "https://cdn.test/other.mp4" });
  await assert.rejects(extractStandalone("douyin", url, "video", opts), { name: "StreamSelectionError" });
  const headers = { "Content-Type": "text/html" };
  t.mock.method(globalThis, "fetch", async () =>
    new Response('<meta property="og:video" content="' + mediaUrl + '">', { headers }));
  const generic = await extractStandalone("generic", pageUrl, "video", {});
  assert.equal(generic.items[0].url, mediaUrl);
  t.mock.method(globalThis, "fetch", async () => new Response("no media", { headers }));
  await assert.rejects(extractStandalone("youtube", "https://www.youtube.com/embed/a", "video", {}), /youtube/);
});

test("independent mode never polls localhost and three panel reads share one authenticated queue fetch", async t => {
  const { send, requests, state } = await setup(t);
  await Promise.all([false, true, true].map(force => send("UNIDL_GET_STATE", { force })));
  assert.equal(requests.filter(r => r.url.includes("/api/health")).length, 0);
  state.modePref = "auto";
  await Promise.all([1, 2, 3].map(() => send("UNIDL_GET_STATE", { passive: true })));
  await send("UNIDL_GET_STATE", { passive: true });
  assert.equal(requests.filter(r => r.url.endsWith("/api/health")).length, 1);
  assert.equal(requests.filter(r => r.url.endsWith("/api/tasks")).length, 1);
});

test("concurrent drops coalesce, saved files prompt, removed files start again, and Ctrl requests saveAs", async t => {
  const { drop, downloads, changed, browsers } = await setup(t);
  const image = { mode: "image", targetKind: "direct-image", url: "https://cdn.test/media.jpg" };
  const both = await Promise.all([drop(image), drop(image)]);
  assert.ok(both.some(r => r.duplicate === "active"));
  assert.equal(downloads.length, 1);
  Object.assign(browsers.get(1), { state: "complete", exists: true, filename: "folder/picture.jpg" });
  changed({ id: 1, state: { current: "complete" } });
  await flush();
  const completed = await drop(image);
  assert.equal(completed.duplicate, "saved");
  assert.deepEqual(completed.existing.files, ["folder/picture.jpg"]);
  browsers.get(1).exists = false;
  await drop(image);
  assert.equal(downloads.length, 2);
  await drop({ ...image, options: { chooseDir: true } });
  assert.equal(downloads[2].saveAs, true);
});

test("Ctrl drop resolves the local destination before submission and never redirects a chosen path", async t => {
  const calls = [];
  const browser = { health: { download_options: true, directory_picker: true }, local: (path, init) => {
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    if (path === "pick-dir") return Response.json({ ok: true, id: "dialog" });
    if (path === "history") return Response.json({ ok: true, tasks: [] });
    if (path === "download") return Response.json({ ok: true, count: 1 });
    throw Error(path);
  }};
  const { drop, send, downloads, state } = await setup(t, { modePref: "auto" }, [], browser);
  const payload = { mode: "image", pageUrl, targetKind: "direct-image", url: "https://cdn.test/image.jpg" };
  const { directory } = await send("UNIDL_OPTIONS", { payload, directory: true });
  assert.equal(directory.canBrowse, true);
  assert.equal(calls.length, 0);
  const endpoint = directory.endpoint;
  assert.equal((await send("UNIDL_PICK_LOCAL_DIR", { action: "start", category: "image", endpoint })).id, "dialog");
  assert.deepEqual(calls, [{ path: "pick-dir", body: { action: "start", category: "image" } }]);
  const options = { localEndpoint: endpoint, outputDir: "D:\\图片\\本次" };
  assert.equal((await drop({ ...payload, options })).modeUsed, "boost");
  assert.equal(calls.filter(c => c.path === "download").length, 1);
  assert.equal(calls.at(-1).body.output_dir, options.outputDir);
  assert.equal(state.siteRules, undefined);
  assert.match((await drop({ ...payload, options: { ...options, outputDir: "relative" } })).error, /绝对路径/);
  state.modePref = "standalone";
  assert.equal((await send("UNIDL_OPTIONS", { payload, directory: true })).directory, null);
  assert.match((await drop({ ...payload, options })).error, /重新选择目录/);
  assert.equal(downloads.length, 0);
});

test("lost local acknowledgement uses receipt and never launches a second browser task", async t => {
  let count = 0, receipt;
  const browser = { health: { download_options: true }, local: (path, init) => {
    const body = JSON.parse(init.body || "{}");
    if (path === "history") return Response.json({ ok: true, tasks: [] });
    if (path === "download") {
      count++;
      receipt = body.request_id;
      throw new TypeError("Failed to fetch");
    }
    if (path === "receipt" && receipt && body.request_id === receipt) {
      return Response.json({ ok:true, tasks: [{id:"112233445566", status:"queued"}] });
    }
    throw Error(path);
  }};
  const { drop, downloads } = await setup(t, {modePref:"auto"}, [], browser);
  const result = await drop({ mode:"video", targetKind:"media-url", url:mediaUrl });
  assert.equal(result.modeUsed, "boost", result.error);
  assert.equal(count, 1);
  assert.equal(downloads.length, 0);
});

test("empty receipt replays the same request id and uncertain legacy delivery stays out of browser", async t => {
  const ids = [];
  const browser = { health: { download_options: true }, local: (path, init) => {
    if (["history","receipt"].includes(path)) return Response.json({ok:true,tasks:[]});
    if (path === "download") ids.push(JSON.parse(init.body).request_id);
    if (ids.length === 2) return Response.json({ok:true,count:1});
    throw new TypeError("offline");
  }};
  const { send, drop, downloads } = await setup(t, {modePref:"auto"}, [], browser);
  const payload = { mode:"video", targetKind:"media-url", url:mediaUrl };
  assert.equal((await drop(payload)).modeUsed, "boost");
  assert.ok(ids[0] && ids[0] === ids[1]);
  browser.health.download_options = false;
  await send("UNIDL_GET_STATE", {force:true});
  assert.match((await drop(payload)).error, /回执/);
  assert.equal(downloads.length,0);
});

test("per-site format and folder apply to drops and batch parsing never sends cookies", async t => {
  const jobs = [];
  const browser = { health:{ download_options:true }, local: (path, init) => {
    if (path === "history") return Response.json({ok:true, tasks:[]});
    if (path === "parse") return Response.json({ok:true, urls:["https://a.test/a.mp4","https://b.test/b.mp4"]});
    if (path === "download") {
      jobs.push(JSON.parse(init.body));
      return Response.json({ok:true,tasks:[{id:String(jobs.length),status:"queued"}],count:1});
    }
    throw Error(path);
  }};
  const { send, drop, api } = await setup(t,{modePref:"auto"},[],browser);
  let reads = 0;
  api.cookies.getAll = async () => { reads++; return []; };
  const prefs = { imageFormat:"webp", cookies:false, folderTemplate:"{author}", filenameTemplate:"{post_id}_{title}" };
  assert.ok((await send("UNIDL_SITE_RULE",{host:new URL(pageUrl).hostname, rule:prefs})).ok);
  assert.ok((await drop({mode:"image", targetKind:"direct-image", url:"https://cdn.test/x.png"})).ok);
  assert.equal(jobs[0].output_format, "webp");
  assert.equal(jobs[0].as_gif, false);
  assert.equal(jobs[0].folder_template, "{author}");
  assert.equal(jobs[0].filename_template, "{post_id}_{title}");
  assert.ok((await send("UNIDL_BATCH",{payload:{mode:"video",text:"BV1xxx some share text"}})).ok);
  assert.equal(jobs.length,3);
  assert.ok(jobs.every(t => t.allow_cookies === false && !t.cookies.length));
  assert.equal(reads,0);
});

test("batch preserves the failed URL and retry-local never repeats a successful member", async t => {
  const failure = "https://page.test/unknown?sig=private";
  const { send, downloads, state, changed, browsers, requests } = await setup(t);
  const batch = await send("UNIDL_BATCH", {payload:{mode:"video",text:mediaUrl + "\n" + failure}});
  assert.ok(batch.ok, batch.error);
  assert.equal(downloads.length, 1);
  Object.assign(browsers.get(1), { state:"complete" });
  changed({id:1,state:{current:"complete"}});
  await flush();
  const [group] = (await send("UNIDL_GET_STATE")).tasks;
  assert.ok(group.batch && group.partial && group.can_retry && group.failedLinks);
  assert.equal(group.children.length,2);
  const data = {source:"gallery",id:group.id};
  assert.deepEqual((await send("UNIDL_TASK_ACTION",{...data,action:"links"})).links,[failure]);
  assert.ok(!JSON.stringify(state).includes("sig=private"));
  state.modePref="auto";
  await send("UNIDL_TASK_ACTION",{...data,action:"retry-local"});
  const jobs=requests.filter(r=>r.url.endsWith("/api/download")).map(r=>JSON.parse(r.body));
  assert.deepEqual(jobs.map(j=>j.url),[failure]);
  assert.equal(jobs[0].allow_cookies,false);
  assert.equal(downloads.length,1);
});
