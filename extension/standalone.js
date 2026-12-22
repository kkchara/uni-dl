/* Pure-JS Standalone Media Parser & Resolver for uni-dl extension.
 * Enables zero-backend downloads for direct media, images and animations,
 * Douyin, Xiaohongshu, Kuaishou, X/Twitter, Bilibili audio/durl, and
 * generic sniffed streams (MP4/WebM/M4A/MP3/HLS) inside Chrome/Edge.
 */

import { extractBilibiliStandalone, readBilibiliState } from "./sites/bilibili.js";
import { extractDouyinStandalone } from "./sites/douyin.js";
import { extractGenericStandalone } from "./sites/generic.js";
import { extractKuaishouStandalone, readKuaishouState } from "./sites/kuaishou.js";
import { extractTwitterStandalone } from "./sites/twitter.js";
import { extractXhsStandalone, readXhsState } from "./sites/xiaohongshu.js";

// Keep the public parser API available to existing callers.
export * from "./sites/common.js";
export * from "./sites/streams.js";
export * from "./sites/pixiv.js";
export { parseDouyinRouterData } from "./sites/douyin.js";
export { parseXhsNoteFromState } from "./sites/xiaohongshu.js";
export { resolveTweetVideo } from "./sites/twitter.js";
export {
  extractBilibiliStandalone, extractDouyinStandalone, extractGenericStandalone,
  extractKuaishouStandalone, extractTwitterStandalone, extractXhsStandalone
};

export function pageStateReader(platform) {
  switch (platform) {
    case "xiaohongshu": return readXhsState;
    case "bilibili": return readBilibiliState;
    case "kuaishou": return readKuaishouState;
    default: return null;
  }
}

// The caller scopes live state and streams to the target document before dispatch.
export async function extractStandalone(platform, url, mode, { liveState, sniffed, title, context, fetchTextWithHeaders }) {
  const helpers = { fetchTextWithHeaders };
  switch (platform) {
    case "douyin":
      try {
        return await extractDouyinStandalone(url, mode, helpers);
      } catch (error) {
        // On rate limiting, try the active page. Preserve ambiguous-player errors.
        const fallback = await extractGenericStandalone(url, mode, sniffed, title, context).catch(err => {
          if (err.name === "StreamSelectionError") throw err;
          return null;
        });
        if (!fallback) throw error;
        return fallback;
      }
    case "xiaohongshu": return extractXhsStandalone(url, mode, liveState, helpers);
    case "kuaishou": return extractKuaishouStandalone(url, mode, liveState, helpers);
    case "twitter": return extractTwitterStandalone(url, mode, sniffed, context);
    case "bilibili": return extractBilibiliStandalone(url, mode, liveState, title);
    default: return extractGenericStandalone(url, mode, sniffed, title, context);
  }
}
