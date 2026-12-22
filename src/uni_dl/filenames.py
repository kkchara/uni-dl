"""Browser media names. Bind request metadata once, then name each final output."""

from __future__ import annotations

import re
from datetime import datetime
from urllib.parse import unquote, urlsplit

_TOKEN = re.compile(r"\{(?:title|timestamp|date|time|site|index|author|author_id|post_id|upload_date|resolution|duration)\}")
_UNSAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]+')
_DEVICE = re.compile(r"^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)", re.I)
_MAX_BYTES = 200  # Leave room for a counter and the real extension.


def clean_title(title: str) -> str:
    """A tab title can be a full media URL including a signed query."""
    title = title.strip()
    if re.fullmatch(r"https?://\S+", title, re.I):
        try:
            return unquote(urlsplit(title).path.rsplit("/", 1)[-1])
        except ValueError:
            return ""
    return re.sub(r"https?://\S+", "", title, flags=re.I).strip()


def prepare_template(template: str, stamp: str) -> str:
    """Validate before enqueueing any items. Older clients omit the template."""
    if not isinstance(template, str):
        raise ValueError("文件命名模板应为文本")
    template = template.strip()
    if not template:
        return ""
    if len(template) > 100 or _UNSAFE.search(template):
        raise ValueError("文件命名模板过长或含非法字符")
    rest = _TOKEN.sub("", template)
    if rest == template or "{" in rest or "}" in rest:
        raise ValueError("请使用有效的文件命名变量")
    try:
        if not isinstance(stamp, str) or not re.fullmatch(r"[0-9]{8}_[0-9]{6}_[0-9]{3}", stamp):
            raise ValueError
        datetime.strptime(stamp, "%Y%m%d_%H%M%S_%f")
    except ValueError:
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")[:-3]
    return template.replace("{timestamp}", stamp).replace("{date}", stamp[:8]).replace("{time}", stamp[9:])


def _fit(text: str, limit: int) -> str:
    return text.encode("utf-8")[:max(0, limit)].decode("utf-8", errors="ignore")


def _insert(pattern: str, token: str, value: str) -> str:
    # Reserve the fixed parts (including timestamps) before trimming long fields.
    count = pattern.count(token)
    if not count:
        return pattern
    available = _MAX_BYTES - len(pattern.replace(token, "").encode("utf-8"))
    return pattern.replace(token, _fit(value, available // count))


def bind_template(template: str, referer: str, url: str, index: int = 0, gallery: bool = False) -> str:
    """Freeze site and batch position across retries without storing a referrer URL."""
    if not template:
        return ""
    if index:
        if gallery and "{index}" not in template:
            template += "_{index}"
        template = template.replace("{index}", f"{index:02d}")
    if "{site}" not in template:
        return template
    for source in (referer, url):
        try:
            host = (urlsplit(source).hostname or "").removeprefix("www.")
            if host:
                # Never let a host introduce new template variables.
                site = _UNSAFE.sub("_", host.replace("{", "_").replace("}", "_"))
                return _insert(template, "{site}", site)
        except ValueError:
            continue
    return template.replace("{site}", "media")


def bind_metadata(template: str, metadata: dict) -> str:
    for key in ("author", "author_id", "post_id", "upload_date", "resolution", "duration"):
        value = str(metadata.get(key) or "")[:256]
        value = _UNSAFE.sub("_", clean_title(value)).translate(str.maketrans("{}", "__"))
        template = _insert(template, "{" + key + "}", value or "unknown")
    return template


def render_stem(template: str, title: str, index: int = 0, metadata: dict | None = None) -> str:
    """Apply to the stem only, after media conversion and extension detection."""
    if not template:
        return title
    if index and "{index}" not in template:
        template += "_{index}"
    template = template.replace("{index}", f"{index or 1:02d}")
    template = bind_metadata(template, metadata or {})
    stem = _insert(template, "{title}", _UNSAFE.sub("_", clean_title(title)) or "media")
    stem = re.sub(r"\s+", " ", _UNSAFE.sub("_", stem)).strip(" .") or "media"
    if _DEVICE.match(stem):
        stem = "_" + stem
    return _fit(stem, _MAX_BYTES).rstrip(" .") or "media"
