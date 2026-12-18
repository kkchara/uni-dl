"""Smart URL extraction from raw CLI args, messy share texts, files, and clipboard."""

from __future__ import annotations

import base64
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

_URL_RE = re.compile(r"https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+", re.I)
# Standalone Bilibili BV id (case-sensitive BV1 + 9 alnum)
_BV_RE = re.compile(r"(?<![A-Za-z0-9])(BV1[0-9A-Za-z]{9})(?![A-Za-z0-9])")
# Legacy thunder:// / flashget:// / qqdl:// wrapped links
_WRAPPED_RE = re.compile(r"\b(thunder|flashget|qqdl)://([A-Za-z0-9+/=_%-]+)(?:&[^\s]*)?", re.I)
# Bare domain shorthand for common platforms when user omits https://
_BARE_HOST_RE = re.compile(
    r"(?<![A-Za-z0-9@./:])("
    r"(?:www\.|m\.|v\.)?(?:youtube\.com|youtu\.be|bilibili\.com|b23\.tv|x\.com|twitter\.com|"
    r"douyin\.com|iesdouyin\.com|tiktok\.com|xiaohongshu\.com|xhslink\.(?:com|cn)|"
    r"kuaishou\.com|instagram\.com|weibo\.(?:com|cn)|pixiv\.net|reddit\.com|redd\.it|"
    r"imgur\.com|twitch\.tv|vimeo\.com)/[^\s\"'<>，。；！？、（）【】《》「」]+"
    r")",
    re.I,
)


def unwrap_legacy_links(text: str) -> str:
    """Decode thunder://, flashget://, qqdl:// base64-wrapped links."""
    if not text:
        return ""

    def _decode(m: re.Match[str]) -> str:
        kind = m.group(1).lower()
        body = urllib.parse.unquote(m.group(2)).replace("-", "+").replace("_", "/").rstrip("=")
        try:
            raw = base64.b64decode(body + "=" * (-len(body) % 4))
        except ValueError:
            return m.group(0)
        decoded = ""
        for enc in ("utf-8", "gb18030"):
            try:
                decoded = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if not decoded:
            return m.group(0)
        if kind == "thunder":
            decoded = decoded[2:-2] if decoded.startswith("AA") and decoded.endswith("ZZ") else ""
        elif kind == "flashget":
            decoded = decoded.replace("[FLASHGET]", "")
        decoded = decoded.strip()
        if re.match(r"https?://", decoded, re.I):
            safe = "%/:?#[]@!$&'()*+,;=~"
            return f" {urllib.parse.quote(decoded, safe=safe)} "
        return m.group(0)

    return _WRAPPED_RE.sub(_decode, text)


def _trim_trailing_punct(url: str) -> str:
    """Strip trailing punctuation while preserving balanced (), [], {} inside URLs."""
    pairs = {")": "(", "]": "[", "}": "{"}
    while url and url[-1] in ".,;:!?'\"`)]}>":
        last = url[-1]
        opener = pairs.get(last)
        if opener and url.count(opener) >= url.count(last):
            break
        url = url[:-1]
    return url


def extract_urls(text: str) -> list[str]:
    """Extract deduplicated, order-preserving HTTP(S) URLs from arbitrary share text."""
    cleaned = unwrap_legacy_links(text or "")
    results: list[str] = []
    seen: set[str] = set()

    def _add(url: str) -> None:
        url = _trim_trailing_punct(url.strip())
        if len(url) > 10 and url not in seen:
            seen.add(url)
            results.append(url)

    for m in _URL_RE.finditer(cleaned):
        _add(m.group(0))

    # Mask already-captured http(s) URLs before scanning bare domains or BV IDs
    masked = _URL_RE.sub(" ", cleaned)

    for m in _BARE_HOST_RE.finditer(masked):
        _add("https://" + m.group(1))

    for m in _BV_RE.finditer(masked):
        bv = m.group(1)
        if any(bv in existing for existing in results):
            continue
        _add(f"https://www.bilibili.com/video/{bv}")

    return results


def load_urls_from_file(path: str | Path) -> list[str]:
    """Read URLs from a text file (ignores blank lines and # comment lines)."""
    p = Path(path)
    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
    active_lines = [line for line in lines if line.strip() and not line.lstrip().startswith("#")]
    return extract_urls("\n".join(active_lines))


def read_clipboard() -> str:
    """Read text from the OS clipboard without extra GUI dependencies."""
    if sys.platform == "win32":
        res = subprocess.run(
            ["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return res.stdout or ""
    if sys.platform == "darwin":
        res = subprocess.run(["pbpaste"], capture_output=True, text=True, timeout=5)
        return res.stdout or ""
    for cmd in (["xclip", "-o", "-selection", "clipboard"], ["xsel", "-ob"], ["wl-paste"]):
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
            if res.returncode == 0:
                return res.stdout or ""
        except FileNotFoundError:
            continue
    return ""
