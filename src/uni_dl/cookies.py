"""Cookie conversion utilities (browser extension JSON <-> Netscape cookies.txt & HTTP headers)."""

from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

from .config import TEMP_COOKIE_DIR


def _valid_cookie(cookie: dict[str, Any]) -> bool:
    if not isinstance(cookie, dict) or not cookie.get("name") or not cookie.get("domain"):
        return False
    if any(ch in str(cookie.get(k, "")) for k in ("name", "domain", "path", "value") for ch in "\r\n\t"):
        return False
    try:
        expires = float(cookie.get("expirationDate", cookie.get("expires", 0)) or 0)
    except (TypeError, ValueError, OverflowError):
        return False
    return expires == 0 or time.time() < expires < float("inf")


def write_netscape_cookies(cookies: list[dict[str, Any]], directory: Path = TEMP_COOKIE_DIR) -> Path | None:
    """Serialize Chromium/WebExtension cookies list into a temporary Netscape cookies.txt file.

    Netscape format columns (tab-separated):
      domain  include_subdomains  path  secure  expiry  name  value
    """
    if not cookies:
        return None
    directory.mkdir(parents=True, exist_ok=True)
    lines = ["# Netscape HTTP Cookie File", "# Generated transiently by uni-dl", ""]
    count = 0
    for c in cookies:
        if not _valid_cookie(c):
            continue
        name = str(c.get("name") or "").strip()
        value = str(c.get("value") or "")
        domain = str(c.get("domain") or "").strip()
        if not name or not domain:
            continue
        host_only = bool(c.get("hostOnly", not domain.startswith(".")))
        include_sub = "FALSE" if host_only else "TRUE"
        if not host_only and not domain.startswith("."):
            domain = "." + domain
        cookie_path = str(c.get("path") or "/")
        secure = "TRUE" if c.get("secure") else "FALSE"
        exp_raw = c.get("expirationDate", c.get("expires", 0))
        try:
            expiry = max(0, int(float(exp_raw or 0)))
        except (TypeError, ValueError):
            expiry = 0
        lines.append("\t".join((domain, include_sub, cookie_path, secure, str(expiry), name, value)))
        count += 1
    if count == 0:
        return None
    fd, filename = tempfile.mkstemp(prefix="cookies_", suffix=".txt", dir=directory)
    path = Path(filename)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            fp.write("\n".join(lines) + "\n")
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path


def cookies_for_url(cookies: list[dict[str, Any]], url: str) -> dict[str, str]:
    """Select cookie key->value pairs matching a target URL's host/path/scheme."""
    if not cookies:
        return {}
    u = urlparse(url)
    host = (u.hostname or "").lower()
    req_path = u.path or "/"
    is_https = u.scheme.lower() == "https"
    matched: list[tuple[int, str, str]] = []
    for c in cookies:
        if not _valid_cookie(c):
            continue
        name = str(c.get("name") or "").strip()
        val = str(c.get("value") or "")
        dom = str(c.get("domain") or "").lower().strip()
        if not name or not dom:
            continue
        if c.get("secure") and not is_https:
            continue
        bare = dom.lstrip(".")
        host_only = bool(c.get("hostOnly", not dom.startswith(".")))
        if host_only:
            if host != bare:
                continue
        else:
            if host != bare and not host.endswith("." + bare):
                continue
        cpath = str(c.get("path") or "/")
        if req_path != cpath and not (req_path.startswith(cpath) and (cpath.endswith("/") or req_path[len(cpath)] == "/")):
            continue
        matched.append((len(cpath), name, val))
    matched.sort(key=lambda item: item[0])
    return {name: val for _, name, val in matched}


def get_with_cookies(
    session: Any, url: str, *, cookies: list[dict] | None = None,
    headers: dict[str, str] | None = None, **kwargs: Any,
) -> Any:
    """Apply browser cookies for each actual URL, including redirects and media mirrors."""
    base = {k: v for k, v in (headers or {}).items() if k.lower() != "cookie"}
    for _ in range(11):
        if urlparse(url).scheme not in ("http", "https"):
            raise ValueError("Only HTTP(S) media URLs are supported")
        request_headers = base.copy()
        matched = cookies_for_url(cookies or [], url)
        if matched:
            request_headers["Cookie"] = "; ".join(f"{key}={value}" for key, value in matched.items())
        response = session.get(url, headers=request_headers, allow_redirects=False, **kwargs)
        if response.status_code not in (301, 302, 303, 307, 308):
            return response
        location = response.headers.get("Location") or response.headers.get("location")
        response.close()
        if not location:
            raise OSError("Redirect without a Location header")
        url = urljoin(url, location)
    raise OSError("Too many redirects")


def load_netscape_cookies(path: str | Path) -> list[dict[str, Any]]:
    """Parse a Netscape cookies.txt file into extension-compatible cookie dicts."""
    p = Path(path)
    if not p.is_file():
        return []
    out: list[dict[str, Any]] = []
    for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("#HttpOnly_"):
            line = line[len("#HttpOnly_"):]
        elif line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) < 7:
            continue
        domain, include_sub, cpath, secure, expiry, name, value = parts[:7]
        out.append(
            {
                "domain": domain,
                "hostOnly": include_sub.upper() != "TRUE",
                "path": cpath or "/",
                "secure": secure.upper() == "TRUE",
                "expirationDate": int(expiry) if expiry.isdigit() else 0,
                "name": name,
                "value": value,
            }
        )
    return out


def remove_temp_cookie_file(path: Path | None) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
