"""Rebuild fork icons with Python and Pillow."""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent
ICONS = ROOT / "icons"
APPS = ROOT.parent.parent / "packages/frontend/apps"
PNG_SIZES = (16, 32, 36, 48, 64, 72, 96, 144, 180, 192, 512, 1024)


def draw_icon() -> Image.Image:
    image = Image.new("RGB", (1024, 1024), "#11273d")
    draw = ImageDraw.Draw(image)
    bars = [(225, 490, "#eefcf9"), (451, 354, "#60e1cd"), (677, 490, "#eefcf9")]
    for top, width, color in bars:
        draw.rounded_rectangle((267, top, 267 + width, top + 122), 60, fill=color)
    draw.ellipse((635, 451, 757, 573), fill="#ffb568")
    return image


def main() -> None:
    ICONS.mkdir(exist_ok=True)
    image = draw_icon()
    for size in PNG_SIZES:
        scaled = image.resize((size, size), Image.Resampling.LANCZOS)
        scaled.save(ICONS / f"{size}.png")
    image.save(ICONS / "app.ico")
    image.save(ICONS / "app.icns")

    desktop_icon = (ICONS / "64.png").read_bytes()
    for file in APPS.glob("electron/resources/icons/icon_*_64x64.png"):
        file.write_bytes(desktop_icon)
    for file in APPS.glob("ios/App/App/Assets.xcassets/AppIcon.appiconset/*.png"):
        image.save(file)

    # Keep the pixel dimensions of each Android density bucket.
    for file in APPS.glob("android/App/app/src/main/res/mipmap-*/ic_launcher*.webp"):
        with Image.open(file) as original:
            dimensions = original.size
        image.resize(dimensions, Image.Resampling.LANCZOS).save(file, lossless=True)


if __name__ == "__main__":
    main()
