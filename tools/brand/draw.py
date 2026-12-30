"""Draw the Hashieh pictures in assets/. Only needed when the logo changes.

    python3 draw.py TREE    (needs Pillow; TREE is an unbranded checkout, for
                             the pictures that only need a part redrawn)
"""

import io
import sys
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
OUT = HERE / "assets"
INK, ACCENT, WHITE = "#1b1d23", "#ff6a45", "#ffffff"
LAYOUT = "packages/frontend/component/src/components/affine-other-page-layout/assets/"


def curve(p0, p1, p2, p3, steps=400):
    for i in range(steps + 1):
        t, u = i / steps, 1 - i / steps
        yield tuple(
            u**3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t**3 * d
            for a, b, c, d in zip(p0, p1, p2, p3)
        )


def mark(size, letter=WHITE, line=ACCENT, scale=1.0, small=False):
    """The letter and the margin line, as in brand/icon.svg (icon-small.svg)."""
    zoom = 4 if size <= 512 else 2
    side = size * zoom
    image = Image.new("RGBA", (side, side))
    draw = ImageDraw.Draw(image)
    shift, widths, x = ((-3, -4), (14, 10), 82) if small else ((-2, -4), (11, 6), 79)
    k = side / 100 * scale
    origin = side * (1 - scale) / 2

    def stroke(points, width, color):
        r = width * k / 2
        for px, py in points:
            cx, cy = origin + (px + shift[0]) * k, origin + (py + shift[1]) * k
            draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=color)

    def straight(a, b):
        return [(a[0] + (b[0] - a[0]) * i / 400, a[1] + (b[1] - a[1]) * i / 400) for i in range(401)]

    letter_points = [
        *straight((27, 33), (63, 33)),
        *curve((63, 33), (42, 38), (27, 48), (27, 63)),
        *curve((27, 63), (27, 80), (46, 85), (63, 79)),
    ]
    stroke(letter_points, widths[0], letter)
    stroke(straight((x, 27), (x, 81)), widths[1], line)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def icon(size, radius=0.23, scale=1.0):
    """The mark on an ink tile. radius 0 is a full square, 0.5 a disc."""
    small = size <= 48
    side = size * 4 if size <= 1024 else size
    mask = Image.new("L", (side, side))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, side - 1, side - 1), side * radius, fill=255)
    tile = Image.new("RGBA", (size, size), INK)
    tile.putalpha(mask.resize((size, size), Image.Resampling.LANCZOS))
    tile.alpha_composite(mark(size, small=small, scale=scale))
    return tile


def on(canvas, picture, center):
    canvas.alpha_composite(picture, (center[0] - picture.width // 2, center[1] - picture.height // 2))
    return canvas


def notes(tree, save):
    """The pictures inside the sample notes that showed the old name or logo."""
    fonts = Path(tree) / "packages/frontend/core/public/fonts"
    templates = "packages/frontend/core/src/blocksuite/ai/components/ai-chat-messages/templates/"
    onboarding = "packages/frontend/templates/onboarding/onboarding.zip"

    def picture(archive, name):
        with zipfile.ZipFile(Path(tree) / archive) as z:
            return Image.open(io.BytesIO(z.read("assets/" + name))).convert("RGB")

    def write(image, at, text, size, color="#424149", bold=False, clear=None, paper=WHITE):
        draw = ImageDraw.Draw(image)
        if clear:
            draw.rectangle(clear, fill=paper)
        font = ImageFont.truetype(fonts / f"Inter-{'SemiBold' if bold else 'Regular'}.woff2", size)
        draw.text(at, text, font=font, fill=color, anchor="ls")
        return font.getlength(text)

    def paragraphs(image, x, y, width):
        size, step = 15, 23
        regular, semibold = (ImageFont.truetype(fonts / f"Inter-{n}.woff2", size) for n in ("Regular", "SemiBold"))
        draw = ImageDraw.Draw(image)
        for strong, text in (
            ("", "Hashieh AI is a professional and humorous copilot within Hashieh. It assists users in writing "
                 "documents, drawing diagrams, and planning tasks. These blocks can be used across various "
                 "interfaces, including:"),
            ("Block-based Docs Editor", ": For creating and editing text documents."),
            ("Infinite Canvas-based Edgeless Graphic Mode", ": For drawing diagrams and visualizing ideas without boundaries."),
            ("Multi-dimensional Table with Transformable Views", ": For organizing and managing data in a flexible manner."),
            ("", "Hashieh AI provides step-by-step guidance, detailed markdown plans, and respects user privacy."),
        ):
            left = x + 24 if strong else x
            if strong:
                draw.ellipse((x + 3, y - 8, x + 9, y - 2), fill="#1e96eb")
                draw.text((left, y), strong, font=semibold, fill="#424149", anchor="ls")
            at = left + (semibold.getlength(strong) if strong else 0)
            for i, word in enumerate(text.split(" ")):
                word = word if i == 0 else " " + word
                if at + regular.getlength(word) > x + width:
                    at, y, word = left, y + step, word.strip()
                draw.text((at, y), word, font=regular, fill="#424149", anchor="ls")
                at += regular.getlength(word)
            y += step + 10

    def logo(image):
        k = image.width / 2400
        box = [round(v * k) for v in (60, 84, 170, 182)]
        image.paste(image.crop([box[0], box[1] + round(110 * k), box[2], box[3] + round(110 * k)]), box[:2])
        image = image.convert("RGBA")
        return on(image, mark(round(120 * k), "#000000"), (round(115 * k), round(133 * k))).convert("RGB")

    save(logo(picture(templates + "TidyMindMapV3.zip", "Rh149JZeG_t7vPjn_OfI7k39KQweZG2-3S3NDFToIlk=.blob")), "note-mindmap.png", optimize=True)
    save(logo(picture(templates + "redHat.zip", "cLtzXGjvsFBzKc1mKsOBTWOLalMb88ryAFT17fblmu8=.blob")), "note-illustrate.png", optimize=True)

    image = picture(templates + "readAforeign.zip", "VSyLhU7XyZc4tx82gh9_toQENF9SR_qBEGXoZuA7a28=.blob")
    ImageDraw.Draw(image).rectangle((212, 100, 415, 156), fill=image.getpixel((205, 130)))
    width = write(image, (221, 149), "Hashieh ", 42, "#000000")
    write(image, (221 + width, 149), "AI", 42, "#1e96eb")
    save(image, "note-foreign.png", optimize=True)

    chat = templates + "freelyCommunicateWithAI.zip"
    image = logo(picture(chat, "yt-73uXOtu6nTdGl1UMGTm6fJtK9HmXIcpQfwekI5yU=.blob"))
    write(image, (1666, 408), "Introduce Hashieh AI.", 48, "#6f6e77", clear=(1660, 360, 2110, 425))
    write(image, (1654, 605), "Hashieh AI", 62, "#8c8c8c", clear=(1645, 545, 1930, 620))
    write(image, (1666, 705), "What is Hashieh AI?", 48, "#6f6e77", True, clear=(1660, 655, 2090, 722))
    ImageDraw.Draw(image).rectangle((1660, 730, 2399, 1110), fill=WHITE)
    for i, line in enumerate((
        "Hashieh AI is a professional and humorous",
        "copilot within Hashieh, a versatile productivity",
        "tool. It assists users in writing documents,",
        "drawing diagrams, and planning tasks.",
    )):
        write(image, (1666, 780 + i * 61), line, 48, "#6f6e77")
    save(image, "note-chat.png", optimize=True)

    for name, out, x, width, right in (
        ("UI84lc-NR4zmqmCiAhRjdSK6cJ1lwHGvA_B6a9BadtA=.blob", "note-chat-side.png", 105, 480, True),
        ("dMDt1SHwfD7VUoymlzsb695IrgqaLo_TuPvU1CjFvCg=.blob", "note-chat-full.png", 130, 750, False),
    ):
        image = picture(chat, name)
        write(image, (153, 40), "What is Hashieh AI?", 15, clear=(150, 22, 294, 48))
        write(image, (x, 138), "What is Hashieh AI?", 41, "#424149", True, clear=(x - 3, 95, x + 390, 155))
        # The moved title needs the room of the two small buttons beside it.
        ImageDraw.Draw(image).rectangle((296, 20, 370, 48), fill=WHITE)
        if right:
            write(image, (702, 137), "Hashieh AI", 14, "#8e8d91", clear=(698, 122, 775, 142))
        bottom = 712 if right else 610
        ImageDraw.Draw(image).rectangle((x - 3, 280, x + width - 8 if right else x + width + 4, bottom), fill=WHITE)
        paragraphs(image, x, 297, width)
        save(image, out, optimize=True)

    image = picture(chat, "Ar05RPwLjmt3KaGay0vk4Kt4ROwUIvsesAXmKMonCdM=.blob")
    write(image, (422, 73), "Hashieh AI", 7.5, "#8e8d91", clear=(420, 65, 462, 75))
    save(image, "note-chat-empty.png", optimize=True)

    image = picture(onboarding, "DZCQ5HoYfKNMdXmV-InmqflwfVWzJ0Eol4ayoEGz0cA=.png")
    write(image, (355, 327), "Hashieh Basics", 23, "#141414", clear=(352, 305, 512, 333))
    save(image, "note-tag.png", optimize=True)
    image = picture(onboarding, "hC5Z-gYeVnIOEvaGieVzneKIBUfJs2PRxBxLmR6tYf8=.png")
    write(image, (99, 303), "Hashieh Basics", 23, "#141414", clear=(96, 280, 260, 312))
    save(image, "note-folder.png", optimize=True)
    image = picture(onboarding, "JHrcbru2ztXmKH4JUuYL5ws7uQEvyfhtewbtRiTJY0I=.png")
    write(image, (527, 368), "Welcome to Hashieh!", 23, "#141414", clear=(520, 345, 750, 376))
    save(image, "note-share.png", optimize=True)
    image = picture(onboarding, "Qc7GmuDZmGIxbQkYlKi-rA1lcn7-ZbLTzbim0Ww_Oaw=.png")
    write(image, (24, 98), "Hashieh AI", 17.5, "#8e8d91", clear=(20, 80, 110, 104))
    write(image, (57, 214), "Hashieh AI", 17.5, "#141414", clear=(54, 197, 145, 220))
    save(image, "note-ai.png", optimize=True)


def main(tree):
    OUT.mkdir(exist_ok=True)

    def save(image, name, **options):
        image.save(OUT / name, **options)

    for size in (16, 32, 36, 48, 64, 72, 96, 144, 180, 192, 512, 1024):
        save(icon(size), f"icon-{size}.png", optimize=True)
    save(icon(1024, 0).convert("RGB"), "square-1024.png", optimize=True)
    save(icon(512, 0).convert("RGB"), "square-512.png", optimize=True)
    sizes = [16, 32, 48, 256]
    save(icon(256), "icon.ico", sizes=[(s, s) for s in sizes], append_images=[icon(s) for s in sizes[:-1]])
    save(icon(1024), "icon.icns")
    # One colour with a transparent ground: the system tints the tray icon.
    save(mark(54, "#000000", "#000000", 1.15, small=True), "tray.png", optimize=True)
    save(mark(512, INK), "mark-512.png", optimize=True)
    save(mark(512, WHITE), "mark-dark-512.png", optimize=True)
    save(mark(128, INK), "mark-128.png", optimize=True)
    save(mark(128, WHITE), "mark-dark-128.png", optimize=True)
    for size in (48, 72, 96, 144, 192):
        save(icon(size).convert("RGBA"), f"launcher-{size}.webp", lossless=True)
        save(icon(size, 0.5, 0.8), f"launcher-round-{size}.webp", lossless=True)

    # Installers: the window of the macOS image, the side of the Windows setup,
    # and its progress picture.
    for name, factor in (("dmg.png", 1), ("dmg@2x.png", 2)):
        save(Image.new("RGBA", (610 * factor, 365 * factor), "#f4f4f5"), name, optimize=True)
    side = Image.new("RGBA", (328, 628), INK)
    save(on(side, mark(220), (164, 314)).convert("RGB"), "nsis-sidebar.bmp")
    wide = Image.new("RGBA", (650, 278), INK)
    save(on(wide, mark(180), (325, 139)).convert("P", palette=Image.Palette.ADAPTIVE), "installing.gif")

    # A light sheet for the slides of the AI, which came from AFFiNE's servers.
    save(Image.new("RGB", (32, 18), "#f6f5f2"), "slide.png", optimize=True)

    # The picture beside the sign-in form has the old logo on a white card.
    for theme, paper, ink in (("light", WHITE, INK), ("dark", "#141414", WHITE)):
        with Image.open(Path(tree) / LAYOUT / f"other-page.{theme}.png") as original:
            image = original.convert("RGBA")
        ImageDraw.Draw(image).rectangle((440, 345, 775, 655), fill=paper)
        logo = mark(380, ink).rotate(-3, Image.Resampling.BICUBIC)
        save(on(image, logo, (616, 504)), f"other-page.{theme}.png", optimize=True)

    notes(tree, save)


if __name__ == "__main__":
    main(sys.argv[1])
