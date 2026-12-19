"""Tests for Netscape cookie jar serialization and URL cookie matching."""

import json
import time
from pathlib import Path
from types import SimpleNamespace

from uni_dl.cookies import cookies_for_url, get_with_cookies, load_netscape_cookies, write_netscape_cookies


def test_netscape_cookie_roundtrip(tmp_path: Path):
    sample = [
        {
            "domain": ".example.com",
            "hostOnly": False,
            "path": "/",
            "secure": True,
            "expirationDate": int(time.time()) + 86400,
            "name": "session_id",
            "value": "abc123",
        },
        {
            "domain": "api.example.com",
            "hostOnly": True,
            "path": "/v1",
            "secure": False,
            "expirationDate": 0,
            "name": "token",
            "value": "xyz",
        },
    ]
    jar_path = write_netscape_cookies(sample, directory=tmp_path)
    assert jar_path is not None and jar_path.is_file()
    loaded = load_netscape_cookies(jar_path)
    assert len(loaded) == 2

    matched_https = cookies_for_url(loaded, "https://api.example.com/v1/feed")
    assert matched_https == {"session_id": "abc123", "token": "xyz"}

    matched_http = cookies_for_url(loaded, "http://api.example.com/v1/feed")
    assert matched_http == {"token": "xyz"}  # secure cookie excluded on http

    matched_other = cookies_for_url(loaded, "https://other.com/")
    assert matched_other == {}


def test_redirect_reselects_valid_cookies_and_drops_stale_header():
    cookies = [
        dict(domain="page.test", name="login", value="ok", secure=True, path="/watch"),
        dict(domain="page.test", name="expired", value="no", expirationDate=1),
        dict(domain="cdn.test", name="cdn", value="ok"),
    ]
    requests = []
    redirects = iter(["/poster", "https://cdn.test/media", ""])

    def get(url, *, headers, allow_redirects):
        assert not allow_redirects
        requests.append(headers)
        target = next(redirects)
        return SimpleNamespace(status_code=302 if target else 200, headers={"Location": target}, close=lambda: None)

    get_with_cookies(SimpleNamespace(get=get), "https://page.test/watch/1",
                     headers={"cookie": "stale", "Referer": "https://page.test/"}, cookies=cookies)
    assert [h.get("Cookie") for h in requests] == ["login=ok", None, "cdn=ok"]
    assert all("cookie" not in h and h["Referer"] == "https://page.test/" for h in requests)


def test_xhs_page_cookies_do_not_become_cdn_headers(monkeypatch, tmp_path):
    from uni_dl.engines import cn_social
    from uni_dl.engines.base import DownloadRequest

    note_id = "a" * 24
    note = {"type": "normal", "imageList": [{"urlDefault": "https://media.test/img.jpg"}]}
    state = {"note": {"noteDetailMap": {note_id: {"note": note}}}}
    req = DownloadRequest(url=f"https://www.xiaohongshu.com/explore/{note_id}", output_dir=str(tmp_path),
                          cookies=[dict(domain="www.xiaohongshu.com", name="login", value="demo")])

    def page(url, headers, **kwargs):
        assert headers["Cookie"] == "login=demo"
        return SimpleNamespace(text="window.__INITIAL_STATE__=" + json.dumps(state), status_code=200)

    monkeypatch.setattr(cn_social, "make_http_session", lambda **kw: SimpleNamespace(get=page))
    media = cn_social._extract_xiaohongshu(req).items[0]
    assert media.url == "https://media.test/img.jpg"
    assert "Cookie" not in media.headers


def test_browser_cookies_stay_in_memory_until_an_external_engine_needs_them(tmp_path, monkeypatch):
    from dataclasses import replace
    from uni_dl import router
    from uni_dl.engines.base import DownloadRequest, DownloadResult

    calls = []

    def record_jar(cookies):
        path = write_netscape_cookies(cookies, tmp_path)
        calls.append(path)
        return path

    def run(name, req, **kwargs):
        if name in ("cn", "direct"):
            assert not calls and not req.cookies_file
        else:
            assert Path(req.cookies_file).is_file()
        return DownloadResult(name in ("direct", "ytdlp"), req.url, name)

    monkeypatch.setattr(router, "write_netscape_cookies", record_jar)
    monkeypatch.setattr(router, "_dispatch_engine", run)
    req = DownloadRequest("https://www.xiaohongshu.com/explore/" + "a" * 24, str(tmp_path),
                          cookies=[dict(domain="www.xiaohongshu.com", name="demo", value="sample")])
    assert router.execute(req).ok
    assert len(calls) == 1 and not calls[0].exists()
    calls.clear()
    assert router.execute(replace(req, url="https://www.xiaohongshu.com/image.jpg")).ok
    assert not calls
