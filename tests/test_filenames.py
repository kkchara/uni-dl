"""Media naming at the extension API and engine publication boundaries."""

import re
from pathlib import Path

import pytest

from media_samples import ANIMATED, JPEG, MP4
from uni_dl.engines import base, gallery_engine
from uni_dl.filenames import bind_template, clean_title, prepare_template, render_stem

STAMP = "20261220_081212_005"


def test_template_binding_and_filename_limits():
    fmt = prepare_template("{site} {title}_{date}_{time}_{index}", STAMP)
    bound = bind_template(fmt, "https://www.site.test/art?sig=abc", "https://cdn.test/data.jpg", 4)
    assert render_stem(bound, "秋天") == "site.test 秋天_20261220_081212_005_04"
    assert render_stem("{title}", "con.notes") == "_con.notes"
    assert render_stem("{title}", "../非法\\文件:名") == "_非法_文件_名"
    assert render_stem("{title}", "{index}") == "{index}"
    assert clean_title("https://user:pass@cdn.test/path/file.svg?sig=private#user") == "file.svg"
    assert render_stem("", "legacy") == "legacy"
    long = render_stem(prepare_template("{title}_{timestamp}", STAMP), "海🦊" * 130, 2)
    assert len(long.encode()) <= 200 and long.endswith(f"_{STAMP}_02")
    assert re.fullmatch(r"\d{8}_\d{6}_\d{3}", prepare_template("{timestamp}", "20261235_999999_000"))


@pytest.mark.parametrize("invalid", ["literal", "{missing}", "{title}/{index}", "{title:>10}", "{{title}}",
                                     "{site}\\..", "{title}" + "x" * 94, "{title}\u202e"])
def test_invalid_template(invalid):
    with pytest.raises(ValueError):
        prepare_template(invalid, STAMP)


@pytest.mark.parametrize("convert", [True, False])
def test_template_applied_after_conversion_and_never_to_existing_files(tmp_path, monkeypatch, convert):
    req = base.DownloadRequest("https://site.test/post", str(tmp_path), as_gif=convert,
                               filename_template=prepare_template("{title}_{timestamp}", STAMP))
    album = tmp_path / "album"
    album.mkdir()
    previous = album / "clip.mp4"
    previous.write_bytes(b"existing")
    collision = album / f"img_{STAMP}_01.jpg"
    collision.write_bytes(b"old")

    def download(req, work, progress, cancel):
        dest = work / "album"
        dest.mkdir()
        (dest / "img.jpg").write_bytes(JPEG)
        (dest / "clip.mp4").write_bytes(MP4)
        return [str(previous), str(dest / "img.jpg"), str(dest / "clip.mp4")]

    def gif(src, **kw):
        assert src.read_bytes() == MP4
        out = src.with_suffix(".gif")
        out.write_bytes(ANIMATED)
        return out

    monkeypatch.setattr(gallery_engine, "_download", download)
    monkeypatch.setattr(base, "convert_to_gif", gif)
    result = gallery_engine.run(req)
    assert result.ok, result.error
    photo, clip = map(Path, result.files)
    assert photo == album / f"img_{STAMP}_01 (2).jpg" and photo.read_bytes() == JPEG
    assert clip == album / f"clip_{STAMP}_02.{'gif' if convert else 'mp4'}"
    assert clip.read_bytes() == (ANIMATED if convert else MP4)
    assert previous.read_bytes() == b"existing" and collision.read_bytes() == b"old"
    assert not list(tmp_path.glob(".udl-*"))
