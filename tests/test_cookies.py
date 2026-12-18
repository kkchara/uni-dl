"""Tests for Netscape cookie jar serialization and URL cookie matching."""

from pathlib import Path

from uni_dl.cookies import cookies_for_url, load_netscape_cookies, write_netscape_cookies


def test_netscape_cookie_roundtrip(tmp_path: Path):
    sample = [
        {
            "domain": ".example.com",
            "hostOnly": False,
            "path": "/",
            "secure": True,
            "expirationDate": 1900000000,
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
