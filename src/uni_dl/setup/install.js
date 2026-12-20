// Shared by the public installation section and the loopback-only guide.
const uniInstall = (() => {
  const browsers = {
    chrome: ["Chrome", "chrome://extensions", "开发者模式", "加载已解压的扩展程序"],
    edge: ["Edge", "edge://extensions", "开发人员模式", "加载解压缩的扩展"],
    firefox: ["Firefox", "about:debugging#/runtime/this-firefox", "", "临时载入附加组件"]
  };
  const ua = navigator.userAgent;
  const os = /Android|iPhone|iPad|Mobile/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
    ? "mobile" : /Windows/.test(ua) ? "windows" : /Macintosh/.test(ua) ? "mac" : /Linux/.test(ua) ? "linux" : "";
  const current = /Firefox\//.test(ua) ? "firefox" : /Edg\//.test(ua) ? "edge" : "chrome";
  const release = version => "https://github.com/kkchara/uni-dl/releases/download/v" + version + "/";
  function extension(key, version) {
    return release(version) + "uni-dl-extension" + (key === "firefox" ? "-firefox" : "") + "-v" + version + ".zip";
  }
  function tabs(update) {
    const options = document.querySelectorAll("[data-browser]");
    function render(key) {
      for (const tab of options) tab.setAttribute("aria-pressed", tab.dataset.browser === key);
      update(key, ...browsers[key]);
    }
    for (const tab of options) tab.onclick = () => render(tab.dataset.browser);
    render(current);
  }
  function copy(button, source) {
    const label = button.textContent;
    let timer;
    button.onclick = async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(source.textContent);
        button.textContent = "已复制 ✓";
      } catch {
        window.getSelection().selectAllChildren(source);
        button.textContent = "已选中，请复制";
      }
      timer = setTimeout(() => { button.textContent = label; }, 1700);
    };
  }
  return { os, current, tabs, copy, release, extension };
})();
