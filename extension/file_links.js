// Only opt-in, ordinary left clicks. Never cancel an existing browser download.
(() => {
  if (chrome.extension?.inIncognitoContext) return;
  const formats = /\.(zip|rar|7z|tar|gz|bz2|xz|iso|dmg|exe|msi|pdf|doc|docx|xls|xlsx|ppt|pptx)$/i;
  let enabled = false, mode = "auto";

  async function onClick(event) {
    if (!event.isTrusted || event.defaultPrevented || !event.cancelable || event.button !== 0 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !chrome.runtime?.id) return;
    const link = event.target.closest?.("a[href]");
    if (!link || (link.target && link.target !== "_self") || link.hasAttribute("onclick") ||
        link.isContentEditable || !/^https?:$/.test(link.protocol) || link.username || link.password ||
        !formats.test(link.pathname)) return;

    const { href, download, rel, referrerPolicy } = link;
    const hasDownload = link.hasAttribute("download");
    event.preventDefault();
    try {
      const result = await chrome.runtime.sendMessage({
        type: "UNIDL_FILE_CLICK", url: href,
        noReferrer: link.relList.contains("noreferrer") || referrerPolicy === "no-referrer"
      });
      if (result?.ok) return;
    } catch { /* Extension or local service unavailable. */ }
    // Preserve the original navigation/download without firing the page's
    // click handler a second time, even if a SPA replaced the original link.
    const fallback = document.createElement("a");
    fallback.href = href;
    fallback.rel = rel;
    fallback.referrerPolicy = referrerPolicy;
    if (hasDownload) fallback.download = download;
    fallback.click();
  }

  let overrides = {};
  function apply() {
    if ((overrides[globalThis.location?.hostname]?.captureFiles ?? enabled) && mode !== "standalone") window.addEventListener("click", onClick);
    else window.removeEventListener("click", onClick);
  }
  chrome.storage.local.get({ siteRules: {}, captureFiles: false, modePref: "auto" }).then(settings => {
    overrides = settings.siteRules || {};
    enabled = settings.captureFiles === true;
    mode = settings.modePref;
    apply();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.captureFiles && !changes.modePref && !changes.siteRules)) return;
    if (changes.siteRules) overrides = changes.siteRules.newValue || {};
    if (changes.captureFiles) enabled = changes.captureFiles.newValue === true;
    if (changes.modePref) mode = changes.modePref.newValue;
    apply();
  });
})();
