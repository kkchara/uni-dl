/* On-demand Chrome MV3 offscreen document wrapper delegating to shared media_worker.js. */
import { revokeBlobUrl, runMediaAction } from "./media_worker.js";

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "unidl-offscreen") return false;

  if (msg.action === "revoke" && msg.blobUrl) {
    revokeBlobUrl(msg.blobUrl);
    sendResponse({ ok: true });
    return false;
  }

  runMediaAction(msg)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({
      ok: false,
      error: err?.message || String(err),
      canceled: err?.name === "AbortError"
    }));
  return true;
});
