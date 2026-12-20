const byId = id => document.getElementById(id);
const lab = byId("lab");
const statusText = byId("feedback");
const intro = statusText.textContent;
window.addEventListener("message", ({source, origin, data}) => {
  if (source !== lab.contentWindow || origin !== location.origin) return;
  if (data?.height > 0 && data.height < 1600) lab.style.height = data.height + "px";
  if (data?.hint) statusText.textContent = data.hint;
});
byId("reset").onclick = () => {
  statusText.textContent = intro;
  lab.src = "try.html";
};
byId("show").onclick = () => {
  lab.scrollIntoView({block:"center"});
  lab.contentWindow.postMessage("gesture", location.origin);
};

const browsers = {
  chrome: ["Chrome", "chrome://extensions", "开启「开发者模式」，点击「加载已解压的扩展程序」，选择解压后的文件夹。"],
  edge: ["Edge", "edge://extensions", "开启「开发人员模式」，点击「加载解压缩的扩展」，选择解压后的文件夹。"],
  firefox: ["Firefox", "about:debugging#/runtime/this-firefox", "在 Firefox 128 或更高版本中，点击「临时载入附加组件」，选择解压后的 manifest.json。重启浏览器后需重新载入。"]
};
const tabs = document.querySelectorAll("[data-browser]");
const download = byId("download");
const manager = byId("manager");
function selectBrowser(key) {
  const [name, url, method] = browsers[key];
  for (const tab of tabs) tab.setAttribute("aria-pressed", tab.dataset.browser === key);
  manager.textContent = url;
  byId("method").textContent = method;
  const version = "v" + download.dataset.version;
  const suffix = key === "firefox" ? "-firefox" : "";
  download.href = "https://github.com/kkchara/uni-dl/releases/download/" + version + "/uni-dl-extension" + suffix + "-" + version + ".zip";
  download.querySelector("span").textContent = "下载 " + name + " 扩展 · " + version;
}
for (const tab of tabs) tab.onclick = () => selectBrowser(tab.dataset.browser);
selectBrowser(/Firefox\//.test(navigator.userAgent) ? "firefox" : /Edg\//.test(navigator.userAgent) ? "edge" : "chrome");
byId("copy").onclick = async () => {
  const value = manager.textContent;
  if (value === "已复制 ✓") return;
  try {
    await navigator.clipboard.writeText(value);
    if (manager.textContent !== value) return;
    manager.textContent = "已复制 ✓";
    setTimeout(() => { if (manager.textContent === "已复制 ✓") manager.textContent = value; }, 1100);
  } catch {
    window.getSelection().selectAllChildren(manager);
  }
};
