"""Animation detection without adding a runtime image-codec dependency."""

from __future__ import annotations

# The host drops an inline chat image whose decode cost is over its ceiling
# (app/main_server/character_runtime.py `_inline_image_data_url_mime`): more
# than 300 frames, or frames x canvas width x height above 16,777,216 pixels.
# It only logs a warning, so the plugin must not hand such bytes over.
HOST_INLINE_MAX_PIXELS = 16_777_216
HOST_INLINE_MAX_FRAMES = 300


def _gif_cost(data: bytes) -> tuple[int, int, int] | None:
    if len(data) < 13 or data[:6] not in (b"GIF87a", b"GIF89a"):
        return None
    width = int.from_bytes(data[6:8], "little")
    height = int.from_bytes(data[8:10], "little")
    offset = 13
    if data[10] & 0x80:
        offset += 3 << ((data[10] & 0x07) + 1)
    frames = 0

    def skip_blocks(pos: int) -> int:
        while pos < len(data):
            size = data[pos]
            pos += 1 + size
            if size == 0:
                return pos
        return -1

    while 0 <= offset < len(data):
        kind = data[offset]
        if kind == 0x3B:
            break
        if kind == 0x21:
            offset = skip_blocks(offset + 2)
        elif kind == 0x2C:
            if offset + 10 > len(data):
                break
            frames += 1
            flags = data[offset + 9]
            offset += 10
            if flags & 0x80:
                offset += 3 << ((flags & 0x07) + 1)
            offset = skip_blocks(offset + 1)
        else:
            break
        if frames > HOST_INLINE_MAX_FRAMES:
            break
    return max(1, frames), width, height


def _webp_cost(data: bytes) -> tuple[int, int, int] | None:
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    end = min(len(data), int.from_bytes(data[4:8], "little") + 8)
    offset, frames, size = 12, 0, None
    while offset + 8 <= end:
        kind = data[offset:offset + 4]
        length = int.from_bytes(data[offset + 4:offset + 8], "little")
        start = offset + 8
        if kind == b"VP8X" and length >= 10 and start + 10 <= end:
            size = (
                1 + int.from_bytes(data[start + 4:start + 7], "little"),
                1 + int.from_bytes(data[start + 7:start + 10], "little"),
            )
        elif kind == b"ANMF":
            frames += 1
        offset = start + length + (length & 1)
    if size is None or frames == 0:
        return None  # a still image: no animation cost to bound
    return frames, size[0], size[1]


def animation_cost(data: bytes, mime: str) -> tuple[int, int, int] | None:
    """(frames, canvas width, canvas height) of a GIF or animated WebP, else None."""
    if mime == "image/gif":
        return _gif_cost(data)
    if mime == "image/webp":
        return _webp_cost(data)
    return None


def fits_host_inline(data: bytes, mime: str) -> bool:
    """Whether the host's inline decode ceiling accepts this image."""
    cost = animation_cost(data, mime)
    if cost is None:
        return True
    frames, width, height = cost
    return frames <= HOST_INLINE_MAX_FRAMES and frames * width * height <= HOST_INLINE_MAX_PIXELS


def preserves_animation(data: bytes, mime: str) -> bool:
    if mime == "image/gif":
        return True
    if mime != "image/webp" or len(data) < 12:
        return False
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return False
    end = min(len(data), int.from_bytes(data[4:8], "little") + 8)
    offset = 12
    while offset + 8 <= end:
        kind = data[offset:offset + 4]
        size = int.from_bytes(data[offset + 4:offset + 8], "little")
        start = offset + 8
        if start + size > end:
            return False
        if kind == b"VP8X" and size >= 10 and data[start] & 0x02:
            return True
        if kind in {b"ANIM", b"ANMF"}:
            return True
        offset = start + size + (size & 1)
    return False
