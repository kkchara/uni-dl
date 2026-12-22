// Temporary session rules belong to one background worker. A new worker
// reconciles rules left by an interrupted fetch or download during startup.
import { isHttpUrl } from "./sites/common.js";

export function createHeaderRules() {
  const activeRuleIds = new Set();
  let nextDnrRuleId = 3000;

  async function clearStaleHeaderRules() {
    try {
      const dnr = chrome.declarativeNetRequest;
      if (!dnr?.getSessionRules) return;
      const rules = await dnr.getSessionRules();
      const removeRuleIds = rules.map((rule) => rule.id).filter((id) => id >= 3000 && id <= 3095);
      if (removeRuleIds.length) await dnr.updateSessionRules({ removeRuleIds });
    } catch {
      // DNR may be unavailable.
    }
  }

  function allocRuleId() {
    if (activeRuleIds.size >= 96) return null;
    while (activeRuleIds.has(nextDnrRuleId)) {
      nextDnrRuleId = nextDnrRuleId === 3095 ? 3000 : nextDnrRuleId + 1;
    }
    activeRuleIds.add(nextDnrRuleId);
    return nextDnrRuleId;
  }

  async function addTempHeaderRule(url, headersObj, purpose = "fetch") {
    if (!isHttpUrl(url) || !headersObj) return null;
    const entries = Object.entries(headersObj).filter(([, v]) => Boolean(v));
    if (!entries.length) return null;
    const condition = {};
    try {
      const target = new URL(url);
      target.hash = "";
      if (purpose === "download") {
        condition.tabIds = [chrome.tabs.TAB_ID_NONE ?? -1];
        condition.resourceTypes = ["other", "media", "image", "xmlhttprequest"];
      } else {
        condition.initiatorDomains = [new URL(chrome.runtime.getURL("/")).hostname];
        condition.resourceTypes = purpose === "frame" ? ["media", "xmlhttprequest"] : ["xmlhttprequest"];
      }
      if (purpose === "hls") {
        // Child playlists and segments use different paths on the media host.
        condition.requestDomains = [target.hostname];
      } else {
        if (/[|*^]/.test(target.href)) return null;
        condition.urlFilter = `|${target.href}|`;
        condition.isUrlFilterCaseSensitive = true;
      }
    } catch {
      return null;
    }
    const ruleId = allocRuleId();
    if (!ruleId) return null;
    const requestHeaders = entries.map(([header, value]) => ({
      header,
      operation: "set",
      value: String(value)
    }));
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [
          {
            id: ruleId,
            priority: 1,
            action: { type: "modifyHeaders", requestHeaders },
            condition
          }
        ]
      });
      return ruleId;
    } catch {
      activeRuleIds.delete(ruleId);
      return null;
    }
  }

  async function removeHeaderRule(ruleId) {
    if (!ruleId) return;
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
      activeRuleIds.delete(ruleId);
    } catch {
      // Ignore
    }
  }

  async function fetchTextWithHeaders(url, headersObj) {
    const ruleId = await addTempHeaderRule(url, headersObj);
    try {
      const resp = await fetch(url, { credentials: "include", redirect: "follow" });
      const text = await resp.text();
      return { finalUrl: resp.url || url, status: resp.status, text };
    } finally {
      await removeHeaderRule(ruleId);
    }
  }

  return { clearStaleHeaderRules, addTempHeaderRule, removeHeaderRule, fetchTextWithHeaders };
}
