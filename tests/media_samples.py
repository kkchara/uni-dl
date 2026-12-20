"""Small local samples for tests that exercise file publication without codecs."""

from base64 import b64decode

GIF = (
    b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!"
    b"\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
)
ANIMATED = GIF[:-1] + GIF[19:]
JPEG = b64decode(
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYH"
    "BwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAA"
    "AAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhED"
    "EQA/AJ/AB//Z"
)
# Only a top-level ISO BMFF box fixture. Real codecs are exercised separately.
MP4 = b"\0\0\0\x10ftypisom\0\0\0\0\0\0\0\x10moov\0\0\0\x08free\0\0\0\x0cmdatdata"
