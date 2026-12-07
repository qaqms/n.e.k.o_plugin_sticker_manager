"""Load the dependency-free bundled archive reader for standalone tools."""

import importlib.util
import os
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "sticker_bundled_pack_tool", Path(__file__).resolve().parents[1] / "services/bundled_pack.py",
)
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
open_pack = reader.open_pack

# 2026-12-07：官方表情包源文件移出插件仓库，默认放在仓外 market/src/official/（与其它套图包源文件一起）。
OFFICIAL_SOURCE = Path(
    os.environ.get("STICKER_OFFICIAL_SOURCE")
    or Path(__file__).resolve().parents[2] / "market" / "src" / "official" / "official_pack.zip"
)
