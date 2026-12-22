// Shared by the settings page (classic script) and the MV3 worker (module).
// A template describes one stem only. The downloader owns the path and extension.
(() => {
  const DEFAULT_TEMPLATE = "{title}_{timestamp}";
  const token = /\{(title|timestamp|date|time|site|index|author|author_id|post_id|upload_date|resolution|duration)\}/g;
  const unsafe = /[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]+/gu;
  const encoder = new TextEncoder();

  function timestamp(now = new Date()) {
    const pad = n => String(n).padStart(2, "0");
    const date = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate());
    const clock = pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    return date + "_" + clock + "_" + String(now.getMilliseconds()).padStart(3, "0");
  }

  function validate(template) {
    if (typeof template !== "string" || !template.trim()) return "请输入文件名模板";
    if ([...template.trim()].length > 100) return "模板最多 100 个字符";
    if (template.search(unsafe) !== -1) return "不能包含目录路径或文件名禁用字符";
    const rest = template.replace(token, "");
    if (/[{}]/.test(rest)) return "请使用下方列出的变量，并检查花括号";
    if (rest === template) return "请至少加入一个变量";
    return "";
  }

  function clean(value) {
    return String(value || "").replace(unsafe, "_").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "");
  }

  // Truncate by bytes without splitting a UTF-8 character.
  function fit(text, limit) {
    let result = "";
    for (const ch of text) {
      limit -= encoder.encode(ch).length;
      if (limit < 0) break;
      result += ch;
    }
    return result;
  }

  function format(template, { title, timestamp: stamp = timestamp(), site, index = 1, total = 1, metadata = {} }) {
    if (validate(template)) template = DEFAULT_TEMPLATE;
    template = template.trim();
    const values = {
      title: clean(title) || "media", site: clean(site) || "media",
      timestamp: stamp, date: stamp.slice(0, 8), time: stamp.slice(9),
      index: String(index).padStart(2, "0")
    };
    const extra = ["author", "author_id", "post_id", "upload_date", "resolution", "duration"];
    for (const key of extra) values[key] = clean(metadata[key]) || "unknown";
    if (total > 1 && !template.includes("{index}")) template += "_{index}";
    const render = () => clean(template.replace(token, (_, key) => values[key]));
    for (const key of ["title", "site", ...extra]) {
      const excess = encoder.encode(render()).length - 200;
      if (excess <= 0) break;
      const count = template.split("{" + key + "}").length - 1;
      if (count) {
        const budget = encoder.encode(values[key]).length - Math.ceil(excess / count);
        values[key] = fit(values[key], Math.max(4, budget));
      }
    }
    let name = render() || "media";
    if (/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) name = "_" + name;
    return clean(fit(name, 200)) || "media";
  }

  globalThis.UniDLFilename = Object.freeze({ DEFAULT_TEMPLATE, timestamp, validate, format });
})();
