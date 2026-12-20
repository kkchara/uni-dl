import { installDock } from "./dock.js";
import { extractAudioFromMp4 } from "./mp4_audio.js";
import { bundle } from "./zip.js";

const video = document.querySelector("video");
const audio = document.querySelector("audio");
const byId = id => document.getElementById(id);
const post = data => parent.postMessage(data, location.origin);
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
if (reduced) {
  video.autoplay = false;
  video.pause();
}
new ResizeObserver(() => post({height: document.querySelector("main").offsetHeight})).observe(document.body);

function playback(media, button, name) {
  function update() {
    button.setAttribute("aria-label", (media.paused ? "播放" : "暂停") + name);
    button.classList.toggle("paused", media.paused);
  }
  for (const event of ["play", "pause", "ended"]) media.addEventListener(event, update);
  button.onclick = () => media.paused ? media.play().catch(update) : media.pause();
  update();
}
playback(video, byId("play"), "视频");
playback(audio, byId("listen"), "原声");
video.onvolumechange = () => {
  byId("volume").classList.toggle("unmuted", !video.muted);
  byId("volume").setAttribute("aria-label", video.muted ? "打开声音" : "静音");
};
byId("volume").onclick = () => {
  audio.pause();
  video.muted = !video.muted;
};
audio.onplay = () => { video.muted = true; };
video.ontimeupdate = () => {
  byId("progress").style.transform = "scaleX(" + (video.currentTime / video.duration || 0) + ")";
};
const samples = [5,9,13,7,10,22,12,27,20,14,10,18,32,21,15,26,16,9,19,27,14,35,31,20,15,12,28,19,14,19,10,16,27,15,13,17,20,14,8,13,9,5];
const bars = samples.map(h => {
  const bar = document.createElement("i");
  bar.style.height = h + "px";
  byId("wave").append(bar);
  return bar;
});
audio.ontimeupdate = () => bars.forEach((b, i) => b.classList.toggle("played", i < audio.currentTime / audio.duration * bars.length));

// No extension privileges, arbitrary URL fetches or uploads. Limit the save
// adapter to these five files and a frame taken by dock.js from our own video.
const assets = new Map(["pulse.jpg", "wave.jpg", "echo.jpg", "orbit.m4a", "orbit.mp4"]
  .map(name => [new URL("./assets/" + name, location.href).href, name]));
async function resolveFiles(payload) {
  if (payload.videoFrame && /^data:image\/png;base64,/.test(payload.dataUrl)) {
    return [{name: "orbit-frame.png", blob: await (await fetch(payload.dataUrl)).blob()}];
  }
  const urls = payload.targetKind === "gallery-urls" ? payload.urls : [payload.url];
  return Promise.all(urls.map(async url => {
    const name = assets.get(url);
    if (!name) throw new Error("请把按钮拖到示例视频、海报或原声上");
    const response = await fetch(url, {redirect:"error"});
    if (!response.ok || !/^(image|video|audio)\//.test(response.headers.get("content-type"))) {
      throw new Error("示例加载失败，请刷新后重试");
    }
    if (payload.mode === "audio" && name === "orbit.mp4") {
      const track = extractAudioFromMp4(await response.arrayBuffer());
      if (!track?.sampleCount) throw new Error("未能读取音轨");
      return {name:"orbit." + track.ext, blob:new Blob([track.bytes], {type:"audio/aac"})};
    }
    return {name, blob:await response.blob()};
  }));
}

const selections = new Map();
async function save(payload) {
  let items = [payload];
  if (payload.regionCount > 1) {
    items = selections.get(payload.selectedAt) || [];
    items.push(payload);
    if (payload.regionIndex < payload.regionCount) {
      selections.set(payload.selectedAt, items);
      return {ok:true};
    }
    selections.delete(payload.selectedAt);
  }
  const files = (await Promise.all(items.map(resolveFiles))).flat();
  const link = document.createElement("a");
  const multiple = files.length > 1;
  link.download = multiple ? "uni-dl-" + files.length + ".zip" : files[0].name;
  link.href = URL.createObjectURL(multiple ? await bundle(files) : files[0].blob);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  const detail = multiple ? files.length + " 个文件已打包为 ZIP" : link.download;
  post({hint: "已发起下载 · " + detail});
  return {ok:true, label:"已发起下载", detail, selectionDetail:detail, count:files.length};
}

let receive;
installDock({
  storage: {local: {get: async () => ({theme:"light"})}},
  runtime: {
    onMessage: {addListener(fn) { receive = fn; }},
    sendMessage(msg, reply) {
      if (msg.type === "UNIDL_DROP_DOWNLOAD") {
        save(msg.payload).then(reply, error => {
          const message = error.message || "请刷新后重试";
          post({hint:message});
          reply({ok:false, error:message});
        });
      } else reply({ok:true, settings:{theme:"light"}, engineMode:"standalone", tasks:[]});
    }
  }
});
receive({type:"UNIDL_TOGGLE_DOCK", theme:"light"}, {}, () => {});
const shadow = document.querySelector("uni-dl-dock").shadowRoot;
const style = document.createElement("style");
style.textContent = `
  #dock {left:50%!important;top:20px!important;right:auto!important;bottom:auto!important;transform:translateX(-50%);--dock-scale:1}
  #bar .grip,#bar .sep,#bar .icon-btn,#tip {display:none!important}
  .toast.show {pointer-events:none}
  .dock.dragging-action ~ .toast,#root:has(#region-layer) .toast {opacity:0}
  #bar {border-radius:18px;gap:6px;padding:7px;background:white;border-color:#dbe2f1;box-shadow:0 8px 20px -5px #27418a33,0 2px 4px #2641850d}
  #bar .pill {border-radius:12px;width:clamp(68px,25vw,99px);height:41px;padding:0;justify-content:center;font-size:15px;gap:7px;color:#1d2a42;background:#f3f6fb}
  #bar .pill svg {width:19px;height:19px;color:var(--tone)}
  #bar [data-mode=video] {--tone:#2457fa}
  #bar [data-mode=audio] {--tone:#05976b}
  #bar [data-mode=image] {--tone:#e86c0a}
  #bar .pill:hover,#bar .pill:focus-visible {background:color-mix(in srgb,var(--tone) 10%, white);color:var(--tone);border-color:var(--tone)}
  @media(max-width:730px){#dock{top:13px!important}}
`;
shadow.append(style);

// The teaching cursor is decorative. Only real input can start a download.
const cursor = byId("cursor");
let gesture;
window.addEventListener("pointerdown", () => gesture?.cancel(), true);
window.addEventListener("message", event => {
  if (event.source !== parent || event.origin !== location.origin || event.data !== "gesture") return;
  gesture?.cancel();
  const from = shadow.querySelector('[data-mode="audio"]').getBoundingClientRect();
  const to = video.getBoundingClientRect();
  const at = box => "translate(" + (box.left + box.width / 2) + "px," + (box.top + box.height / 2) + "px)";
  const a = at(from), b = at(to);
  const frames = reduced ? [{transform:b,opacity:1}, {transform:b,opacity:1}] : [
    {transform:a,opacity:0}, {transform:a,opacity:1,offset:.14},
    {transform:a + " scale(.85)",opacity:1,offset:.26},
    {transform:b,opacity:1,offset:.7}, {transform:b,opacity:1,offset:.9},
    {transform:b,opacity:0}
  ];
  post({hint:"按住「音频」，拖到视频画面上再松手，就能保存原声。"});
  gesture = cursor.animate(frames, {duration:2600, easing:"ease-in-out"});
});
