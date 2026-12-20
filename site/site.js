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

const download = byId("download");
const manager = byId("manager");
const platforms = document.querySelectorAll("[data-os]");
const command = byId("command");
const windowsCommand = command.textContent;
let browser;
let platform = uniInstall.os;

function selectSystem(key) {
  platform = key;
  const windows = key === "windows";
  for (const button of platforms) button.setAttribute("aria-pressed", button.dataset.os === key);
  const alt = byId("alt");
  if (alt) alt.textContent = key === "mac" ? "Option" : "Alt";
  byId("start").textContent = windows ? "双击安装器，按提示安装本机服务和依赖。" :
    "复制下方命令，在" + (key === "mac" ? " macOS " : " Linux ") + "终端中运行。";
  byId("add").textContent = (windows ? "跟随本机向导，" : "运行 udl ext --guide，") +
    (browser === "firefox" ? "按指引下载并临时载入 Firefox 专用包。" : "手动加载随附的浏览器扩展。");
  byId("setup").hidden = !windows;
  byId("shell-copy").hidden = windows;
  byId("commands").open = !windows;
  byId("commands").querySelector("summary").textContent = windows ? "使用 PowerShell 安装" : "终端安装命令";
  command.textContent = windows ? windowsCommand : "curl -LsSf https://raw.githubusercontent.com/kkchara/uni-dl/main/install.sh | bash";
}
for (const button of platforms) button.onclick = () => selectSystem(button.dataset.os);
uniInstall.tabs((key, name, address, toggle, load) => {
  browser = key;
  manager.textContent = address;
  const firefox = key === "firefox";
  byId("unzip").textContent = firefox ? "下载 Firefox 专用 ZIP，无需解压。" : "下载并解压扩展包。";
  byId("method").textContent = firefox ?
    "点击「临时载入附加组件」选择 ZIP，授予站点权限。Firefox 128+ 重启后需重新载入。" :
    "开启「" + toggle + "」，点击「" + load + "」，选择解压后的文件夹。";
  download.href = uniInstall.extension(key, download.dataset.version);
  download.querySelector("span").textContent = "下载 " + name + " 扩展 · v" + download.dataset.version;
  selectSystem(platform === "mac" || platform === "linux" ? platform : "windows");
});
if (uniInstall.os === "mobile") {
  byId("install-hint").textContent = "手机上可以直接体验。安装扩展和本机服务，请在电脑上打开此页。";
}
uniInstall.copy(byId("copy"), manager);
uniInstall.copy(byId("other-copy"), command);
uniInstall.copy(byId("shell-copy"), command);
