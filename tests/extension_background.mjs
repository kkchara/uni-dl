import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";

const pageUrl = "https://page.test/watch";
const mediaUrl = "https://media.test/clip.mp4";
const stream = { url: "https://media.test/live", kind: "hls", mime: "application/vnd.apple.mpegurl" };
const noop = async () => {};
const ignored = { addListener() {} };
const tab = { id: 18, url: pageUrl };
let instance = 0;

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
  t.mock.method(globalThis, "setInterval", () => 0);
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  const api = globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: "0.5.1", ...browser.manifest }),
      getURL: (path) => "chrome-extension://mock/" + path.replace(/^\//, ""),
      onInstalled: ignored, onStartup: { addListener(fn) { startup = fn; } },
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
    storage: { local: {
      get: async defaults => structuredClone({ ...defaults, ...state }),
      set: async update => Object.assign(state, structuredClone(update))
    }},
    tabs: { onRemoved: ignored, onUpdated: ignored, onActivated: ignored, sendMessage: noop,
      create: async ({url}) => opened.push(url) },
    cookies: { getAll: async () => [{ domain: "page.test", name: "sample", path: "/", value: "fixture" }] },
    webRequest: { onSendHeaders: ignored, onHeadersReceived: ignored },
    declarativeNetRequest: { updateSessionRules: async change => rules.push(change) },
    downloads: {
      onChanged: { addListener(fn) { changed = fn; } }, setUiOptions: noop, cancel: noop,
      download: async options => {
        const id = downloads.push(options);
        browsers.set(id, { id, state: "in_progress" });
        return id;
      },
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
  return { state, api, messages, downloads, requests, rules, send, drop, sniff, changed,
    alarms, badges, opened, onAlarm, startup, clickAction };
}

test("action supplies the saved theme on first toggle and after reinjection", async t => {
  const dockPos = { top: 40, right: 12 };
  const { api, clickAction, opened, send } = await setup(t, { theme: "dark", dockPos, token: "private" });
  const toggles = [];
  api.tabs.sendMessage = async (id, msg) => {
    toggles.push(msg);
    if (toggles.length === 1) throw new Error("tab needs injection");
    return { ok: true };
  };
  api.scripting = { executeScript: noop };
  clickAction(tab);
  await flush();
  const expected = { type: "UNIDL_TOGGLE_DOCK", theme: "dark", dockPos };
  assert.deepEqual(toggles, [expected, expected]);
  await send("UNIDL_OPEN_PANEL");
  assert.deepEqual(opened, ["chrome-extension://mock/panel.html#dark"]);
});

for (const modePref of ["standalone", "local"]) {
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
      assert.deepEqual(downloads.map(d => d.filename), ["uni-dl/image/media.gif"]);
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
      const result = await drop({ mode: "image", ...pick });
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
      for (const d of downloads) assert.equal(d.filename, "uni-dl/image/12345_ugoira.gif");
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
    if (url.endsWith("/api/download")) throw new TypeError("offline");
    return original(url, init);
  };
  const result = await drop({ mode: "image", targetKind: "canvas", pageUrl: art, pixivId: "12345" });
  assert.equal(result.modeUsed, "standalone", result.error);
  assert.deepEqual(messages.map(m => m.action), ["convertUgoira"]);
  assert.deepEqual(downloads.map(d => d.filename), ["uni-dl/image/12345_ugoira.gif"]);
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
  assert.deepEqual(downloads.map(d => d.filename), ["uni-dl/image/media.gif", "uni-dl/image/media.gif"]);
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
  assert.equal(downloads[0].filename, "uni-dl/audio/media.aac");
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
