"""Generate crisp Gemini Minis pastel three-Mini app icons (PNGs + multi-size ICO).

Uses a supersampled rounded-square alpha mask over the supplied reference artwork
and emits all Tauri icon targets plus the Studio brand logo copy.
"""
from __future__ import annotations

import io
import struct
import sys
from pathlib import Path

from PIL import Image, ImageDraw

DEFAULT_SOURCE = Path(
    r"C:\Users\user\.gemini\antigravity\brain\e5f0e7c0-2488-4a57-8227-f6c5d2e1a9ec"
    r"\.user_uploaded\media_1798477068216_6973b1ba.jpg"
)
REPO_ROOT = Path(__file__).resolve().parents[2]
TAURI_ICONS = REPO_ROOT / "apps" / "desktop" / "src-tauri" / "icons"
BRAND_LOGO = REPO_ROOT / "apps" / "desktop" / "public" / "brand" / "gemini-bots-logo.png"


def make_rounded_mask(size: int, radius_ratio: float = 0.224, inset: int = 2) -> Image.Image:
    """Create an anti-aliased rounded-square alpha mask via 4x supersampling."""
    scale = 4
    big = size * scale
    pad = inset * scale
    radius = int(round(size * radius_ratio * scale))
    mask = Image.new("L", (big, big), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([pad, pad, big - 1 - pad, big - 1 - pad], radius=radius, fill=255)
    return mask.resize((size, size), Image.Resampling.LANCZOS)


def build_master_rgba(src_path: Path) -> Image.Image:
    img = Image.open(src_path).convert("RGBA")
    w, h = img.size
    if w != h:
        side = min(w, h)
        left = (w - side) // 2
        top = (h - side) // 2
        img = img.crop((left, top, left + side, top + side))
        w = h = side

    # Apply a smooth supersampled rounded-square alpha mask (inset slightly to remove white edge halo).
    mask = make_rounded_mask(w, radius_ratio=0.226, inset=3)
    img.putalpha(mask)

    # Zero RGB values on fully transparent pixels to prevent fringe bleed on scaling.
    px = img.load()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                px[x, y] = (0, 0, 0, 0)
    return img


def resize_crisp(master: Image.Image, size: int) -> Image.Image:
    # Step down cleanly in RGBA using premultiplied alpha so edges never darken or halo.
    r, g, b, a = master.split()
    premul = Image.merge(
        "RGBA",
        (
            Image.eval(r, lambda v: v),
            Image.eval(g, lambda v: v),
            Image.eval(b, lambda v: v),
            a,
        ),
    )
    out = premul.convert("RGBa").resize((size, size), Image.Resampling.LANCZOS).convert("RGBA")
    return out


def write_png_ico(master: Image.Image, out_path: Path, sizes: tuple[int, ...] = (16, 32, 48, 64, 128, 256)) -> None:
    blobs: list[tuple[int, bytes]] = []
    for sz in sizes:
        buf = io.BytesIO()
        resize_crisp(master, sz).save(buf, format="PNG", optimize=True)
        blobs.append((sz, buf.getvalue()))

    header = struct.pack("<HHH", 0, 1, len(blobs))
    offset = 6 + 16 * len(blobs)
    entries = bytearray()
    for sz, data in blobs:
        dim = 0 if sz >= 256 else sz
        entries.extend(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(data), offset))
        offset += len(data)

    out_path.write_bytes(header + bytes(entries) + b"".join(d for _, d in blobs))


def main() -> int:
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SOURCE
    if not src.exists():
        print(f"Source image not found: {src}", file=sys.stderr)
        return 1

    TAURI_ICONS.mkdir(parents=True, exist_ok=True)
    BRAND_LOGO.parent.mkdir(parents=True, exist_ok=True)

    master = build_master_rgba(src)
    targets = {
        TAURI_ICONS / "32x32.png": 32,
        TAURI_ICONS / "128x128.png": 128,
        TAURI_ICONS / "128x128@2x.png": 256,
        TAURI_ICONS / "icon.png": 512,
        BRAND_LOGO: 256,
    }
    for path, sz in targets.items():
        resize_crisp(master, sz).save(path, format="PNG", optimize=True)
        print(f"wrote {path} ({sz}x{sz} RGBA, {path.stat().st_size} bytes)")

    ico_path = TAURI_ICONS / "icon.ico"
    write_png_ico(master, ico_path)
    print(f"wrote {ico_path} (6 sizes, {ico_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
