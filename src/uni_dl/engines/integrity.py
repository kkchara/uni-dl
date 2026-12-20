"""Bounded media integrity checks, without a second decode of the download."""

from __future__ import annotations

import codecs
import re
from pathlib import Path
from typing import BinaryIO


def check_response(head: bytes) -> None:
    """A login/error document can have a 200 status and even a media MIME type."""
    if not head:
        raise ValueError("下载文件为空")
    prefix = head.lstrip().removeprefix(b"\xef\xbb\xbf").lstrip()
    # Consume each comment only once, even in a malformed prefix.
    prefix = re.sub(rb"^(?:<!--.*?-->\s*|<\?xml[^>]*>\s*)++", b"", prefix, flags=re.S)
    if re.match(rb"<(?:!doctype\s+html|html|head|body|script|meta|title|form|error)\b", prefix, re.I):
        raise ValueError("服务器返回了网页或错误信息，请检查登录状态或刷新链接")
    if re.match(rb'(?:\{\s*["}]|\[\s*[\[{"\]])', prefix):
        raise ValueError("服务器返回了 JSON 数据，未获取到文件")


def text_response(head: bytes) -> bool:
    """Catch plain-text CDN denials, including UTF-8 cut at the probe boundary."""
    try:
        text, _ = codecs.utf_8_decode(head)
    except UnicodeDecodeError:
        return False
    return all(c.isprintable() or c.isspace() for c in text.removeprefix("\ufeff"))


def _check_gif(fp: BinaryIO, head: bytes, animated: bool) -> None:
    """Read GIF block boundaries, not marker bytes inside compressed frames."""
    if (len(head) < 13 or head[:6] not in (b"GIF87a", b"GIF89a")
            or head[6:8] == b"\0\0" or head[8:10] == b"\0\0"):
        raise ValueError("GIF 文件头不完整")

    def skip_table(flags: int) -> None:
        if flags & 128:
            fp.seek(6 << (flags & 7), 1)

    fp.seek(13)
    skip_table(head[10])
    frames = 0
    while True:
        block = fp.read(1)
        if block == b";" and frames:
            if animated and frames < 2:
                raise ValueError("GIF 转换结果只有一帧，未生成完整动图")
            return
        if block == b",":
            desc = fp.read(9)
            if len(desc) != 9 or desc[4:6] == b"\0\0" or desc[6:8] == b"\0\0":
                break
            skip_table(desc[8])
            if not b"\x01" <= fp.read(1) <= b"\x08":  # LZW minimum code size
                break
            frames += 1
        elif block == b"!":
            fp.read(1)  # extension label
        else:
            break
        n = fp.read(1)
        if block == b"," and n == b"\0":
            break
        while n and n != b"\0":
            fp.seek(n[0], 1)
            n = fp.read(1)
    raise ValueError("GIF 动画数据损坏或被截断")


def _check_movie(fp: BinaryIO, size: int) -> None:
    """Skip payloads and check only the top-level ISO BMFF box sizes."""
    fp.seek(0)
    found = set()
    while fp.tell() < size:
        start = fp.tell()
        header = fp.read(8)
        if len(header) != 8:
            raise ValueError("视频容器头不完整")
        length = int.from_bytes(header[:4], "big") or size - start
        if length == 1:
            length = int.from_bytes(fp.read(8), "big")
        if length < fp.tell() - start or start + length > size:
            raise ValueError("媒体容器数据损坏或被截断")
        if header[4:] in (b"moov", b"mdat") and start + length > fp.tell():
            found.add(header[4:])
        fp.seek(start + length)
    if len(found) != 2:
        raise ValueError("媒体文件缺少完整的索引或数据")


def check_structure(path: Path, head: bytes, ext: str, *, animated: bool = False) -> None:
    size = path.stat().st_size
    with path.open("rb") as fp:
        if ext == "gif":
            _check_gif(fp, head, animated)
        elif ext in ("jpg", "jpeg"):
            # A motion photo may include an entire MP4 after the JPEG end marker.
            fp.seek(max(0, size - 4096))
            if size < 32 or not head.startswith(b"\xff\xd8\xff") or (
                b"\xff\xd9" not in fp.read(4096) and b"MotionPhoto" not in head and b"MicroVideo" not in head
            ):
                raise ValueError("JPEG 图片损坏或被截断")
        elif ext == "png":
            fp.seek(max(0, size - 4096))
            if size < 57 or head[12:16] != b"IHDR" or b"IEND\xaeB\x60\x82" not in fp.read(4096):
                raise ValueError("PNG 图片损坏或被截断")
        elif head[:4] == b"RIFF":
            declared = int.from_bytes(head[4:8], "little")
            if not (ext == "wav" and declared == 0xFFFFFFFF) and not 4 < declared <= size - 8:
                raise ValueError("RIFF 媒体数据损坏或被截断")
        elif ext in ("mp4", "mov", "m4a") or (ext == "m4v" and head[4:8] == b"ftyp"):
            _check_movie(fp, size)
        elif ext == "webp" or (ext in ("webm", "mkv") and not head.startswith(b"\x1aE\xdf\xa3")):
            raise ValueError("媒体容器头无效")
        elif len(head) < 16 or not any(head) or text_response(head):
            raise ValueError("未获取到有效的媒体数据")
