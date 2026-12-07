from io import BytesIO

import pytest
from conftest import FakeHostContext, build_plugin
from sticker_manager.core.configuration import SendSettings, StickerManagerSettings
from sticker_manager.core.media import (
    HOST_INLINE_MAX_FRAMES,
    HOST_INLINE_MAX_PIXELS,
    animation_cost,
    fits_host_inline,
    preserves_animation,
)


def webp_chunk(kind, payload):
    chunk = kind + len(payload).to_bytes(4, "little") + payload
    return chunk + (b"\0" if len(payload) % 2 else b"")


def animated_webp(size=64, *, width=1, height=1, frames=1):
    canvas = (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    payload = webp_chunk(b"VP8X", b"\x02" + b"\0" * 3 + canvas)
    payload += webp_chunk(b"ANIM", b"\0" * 6)
    for _ in range(frames):
        payload += webp_chunk(b"ANMF", b"\0" * size)
    return b"RIFF" + (4 + len(payload)).to_bytes(4, "little") + b"WEBP" + payload


def test_animation_cost_reads_canvas_and_frames():
    assert animation_cost(animated_webp(width=500, height=400, frames=7), "image/webp") == (7, 500, 400)
    payload = webp_chunk(b"VP8X", b"\0" * 10)
    still = b"RIFF" + (4 + len(payload)).to_bytes(4, "little") + b"WEBP" + payload
    assert animation_cost(still, "image/webp") is None
    assert animation_cost(b"\x89PNG", "image/png") is None


@pytest.mark.parametrize("fmt,mime", [("GIF", "image/gif"), ("WEBP", "image/webp")])
def test_animation_cost_matches_pillow(fmt, mime):
    image = pytest.importorskip("PIL.Image")
    frames = [image.new("RGB", (37, 21), (index * 40, 0, 255 - index * 40)) for index in range(5)]
    out = BytesIO()
    frames[0].save(out, format=fmt, save_all=True, append_images=frames[1:], duration=80, loop=0)
    data = out.getvalue()
    with image.open(BytesIO(data)) as decoded:
        assert animation_cost(data, mime) == (decoded.n_frames, *decoded.size) == (5, 37, 21)


def test_host_inline_ceiling_edges():
    # 64 x 64 x 4096 frames is exactly the pixel ceiling; the frame cap bites first.
    assert fits_host_inline(animated_webp(8, width=4096, height=4096, frames=1), "image/webp")
    assert not fits_host_inline(animated_webp(8, width=4096, height=4097, frames=1), "image/webp")
    assert fits_host_inline(animated_webp(8, frames=HOST_INLINE_MAX_FRAMES), "image/webp")
    assert not fits_host_inline(animated_webp(8, frames=HOST_INLINE_MAX_FRAMES + 1), "image/webp")
    # The case seen in the field: 500 x 500, 77 frames.
    assert 77 * 500 * 500 > HOST_INLINE_MAX_PIXELS
    assert not fits_host_inline(animated_webp(8, width=500, height=500, frames=77), "image/webp")
    assert fits_host_inline(b"\x89PNG", "image/png")


def test_detect_animation_flags_and_chunks():
    assert preserves_animation(animated_webp(), "image/webp")
    assert preserves_animation(b"GIF89a", "image/gif")
    payload = webp_chunk(b"VP8X", b"\0" * 10)
    static = b"RIFF" + (4 + len(payload)).to_bytes(4, "little") + b"WEBP" + payload
    assert not preserves_animation(static, "image/webp")
    assert not preserves_animation(b"broken", "image/webp")
    assert not preserves_animation(animated_webp()[:24], "image/webp")


def test_large_animated_webp_refuses_upload(tmp_path, run_async):
    plugin, host = build_plugin(FakeHostContext(data_root=tmp_path))
    plugin._library.load()
    data = animated_webp(400 * 1024)
    sticker, error = plugin._library.add(data=data, desc="animation", tags=[])
    assert not error
    result = run_async(plugin._sender.send(
        sticker, lanlan="K", source="tool", settings=StickerManagerSettings(enabled=True),
    ))
    assert result.code == "sticker_too_large"
    assert not host.images.calls and not host.push.calls


def test_small_animated_webp_keeps_exact_bytes(tmp_path, run_async):
    plugin, host = build_plugin(FakeHostContext(data_root=tmp_path))
    plugin._library.load()
    data = animated_webp()
    sticker, error = plugin._library.add(data=data, desc="animation", tags=[])
    assert not error
    result = run_async(plugin._sender.send(
        sticker, lanlan="K", source="tool", settings=StickerManagerSettings(enabled=True),
    ))
    assert result.ok
    assert host.push.calls[0]["parts"] == [{"type": "image", "data": data, "mime": "image/webp"}]
    assert not host.images.calls


def test_explicit_flatten_setting_still_supported(tmp_path, run_async):
    plugin, host = build_plugin(FakeHostContext(data_root=tmp_path))
    plugin._library.load()
    sticker, error = plugin._library.add(data=animated_webp(400 * 1024), desc="animation", tags=[])
    assert not error
    result = run_async(plugin._sender.send(
        sticker, lanlan="K", source="panel",
        settings=StickerManagerSettings(enabled=True, send=SendSettings(animated_via_upload=True)),
    ))
    assert result.ok and len(host.images.calls) == 1
