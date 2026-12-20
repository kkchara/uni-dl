const byId = id => document.getElementById(id);
const version = document.body.dataset.version;
const data = document.documentElement.dataset;
let online = false;
const advice = {
  standalone: "已识别扩展。请在扩展面板里将下载模式改为「自动」或「本机加速」。",
  endpoint: "扩展使用了其他服务地址。请在扩展设置中核对本机地址 " + location.origin + "。",
  auth: "扩展未通过验证。请检查扩展的本机服务设置和授权。",
  offline: "扩展暂时无法访问本机服务。请检查站点权限并重新检测。"
};
function render() {
  const connected = online && data.connection === "connected";
  byId("daemon").textContent = online ? "本机服务已启动" : "本机服务未响应";
  byId("daemon").classList.toggle("ok", online);
  byId("connection").textContent = connected ? "扩展已连接" : data.extension ? "已检测到扩展" : "等待浏览器扩展";
  byId("connection").classList.toggle("ok", connected);
  byId("instructions").hidden = connected;
  byId("success").hidden = !connected;
  document.body.classList.toggle("done", connected);
  const title = connected ? ["安装完成，", "可以开拖了"] : ["最后一步，", "连接浏览器"];
  const accent = document.createElement("em");
  accent.textContent = title[1];
  byId("headline").replaceChildren(title[0], accent);
  byId("feedback").textContent = !online ? "请运行 udl serve --bg 启动本机服务，然后重新检测。" :
    connected ? "当前浏览器的 uni-dl v" + data.extension + " 已通过本机验证。" :
    advice[data.connection] || "在新标签页完成以下操作，这里会自动确认连接。";
  byId("helper").textContent = connected ? "现在可以关闭安装器和这个页面。" : "已加载扩展？请检查站点访问权限，再重新检测。";
}
async function check() {
  try {
    const res = await fetch("/api/health", {cache:"no-store", redirect:"error", signal:AbortSignal.timeout(2500)});
    online = res.ok && (await res.json()).app === "uni-dl";
  } catch { online = false; }
  render();
}
uniInstall.tabs((key, name, address, toggle, load) => {
  const firefox = key === "firefox";
  byId("manager").textContent = address;
  byId("method").textContent = firefox ? "下载 Firefox 专用 ZIP，保留压缩包" : "开启「" + toggle + "」，点击「" + load + "」";
  byId("mock").hidden = firefox;
  byId("switch").textContent = toggle;
  byId("load").textContent = load;
  byId("firefox").hidden = !firefox;
  byId("firefox").href = uniInstall.extension(key, version);
  byId("choose").textContent = firefox ? "点击「" + load + "」，选择刚下载的 ZIP" : "在文件夹选择窗口粘贴以下路径";
  const missing = !byId("directory").textContent;
  byId("path").hidden = firefox || missing;
  byId("tip").textContent = firefox ? "请授予扩展站点访问权限。Firefox 重启后需重新临时载入。" :
    missing ? "未找到扩展目录，请重新运行安装器或从 GitHub 下载并解压扩展。" :
    "扩展已随本机服务安装，无需另行解压。已有旧版时，点扩展卡片上的「重新加载」。";
});
uniInstall.copy(byId("copy-manager"), byId("manager"));
uniInstall.copy(byId("copy-path"), byId("directory"));
byId("retry").onclick = () => online ? location.reload() : check();
new MutationObserver(render).observe(document.documentElement, {attributeFilter:["data-connection"]});
window.addEventListener("focus", check);
check();
