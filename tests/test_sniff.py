"""Tests for static webpage HTML/JSON media sniffer."""

from uni_dl.engines.sniff_engine import extract_page_title, sniff_html_media


def test_sniff_html_media_finds_hls_json_and_video_tags():
    html = """
    <html>
      <head>
        <meta property="og:title" content="Demo Clip &amp; Test" />
      </head>
      <body>
        <script>
          const playerCfg = {"url": "https:\\/\\/cdn.example.org\\/hls\\/master.m3u8?sig=1", "type": "hls"};
          const ad = "https://cdn.example.org/ads/preroll.mp4";
        </script>
        <video src="/media/fallback.mp4"></video>
      </body>
    </html>
    """
    assert extract_page_title(html) == "Demo Clip & Test"
    found = sniff_html_media(html, "https://site.example.org/watch/1")
    urls = [item.url for item in found]
    assert urls[0] == "https://cdn.example.org/hls/master.m3u8?sig=1"
    assert found[0].kind == "hls"
    assert "https://site.example.org/media/fallback.mp4" in urls
    assert all("preroll" not in u for u in urls)
