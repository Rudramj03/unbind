#!/usr/bin/env python3
"""Draw the Unbind launcher icons: three stitch holes and the spine bracket.

This is the favicon from public/index.html, drawn identically so the browser
tab and the launcher show the same mark. Every coordinate below is copied
straight out of the favicon's 32-unit viewBox:

    <circle cx='10' cy='9'  r='1.8'/>
    <circle cx='10' cy='16' r='1.8'/>
    <circle cx='10' cy='23' r='1.8'/>
    <path d='M17 7h7v18h-7' stroke-width='2' fill='none'/>

Change one and copy the numbers to the other, or they drift apart.
"""
import os

from PIL import Image, ImageDraw

CLOTH = (29, 77, 79, 255)      # --cloth,  the tile
PAPER = (243, 244, 241, 255)   # --paper,  holes and bracket

# How much of the tile the mark occupies.
#
# Deliberately smaller than the favicon, which sits at 1.0. A launcher icon is
# rendered large and lines up beside other apps' icons, which all carry a
# margin — at 1.0 this one reads as oversized next to them. A favicon has the
# opposite problem: at 16 px you want every pixel of ink you can get. Same
# drawing, different padding, on purpose.
MARK_SCALE = 0.74

DENSITIES = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
ROOT = os.path.dirname(os.path.abspath(__file__))


def draw_mark(d, size, scale=1.0):
    """The stitch holes and bracket, centred on a `size` square.

    Coordinates below are the favicon's, in its 0..32 viewBox."""
    k = (size / 32.0) * scale
    c = size / 2.0

    def m(u):
        return c + (u - 16.0) * k

    # Three stitch holes down the binding edge.
    r = 1.8 * k
    for cy in (9, 16, 23):
        d.ellipse([m(10) - r, m(cy) - r, m(10) + r, m(cy) + r], fill=PAPER)

    # The spine bracket: M17 7 h7 v18 h-7, stroked at width 2.
    # joint="curve" stands in for SVG's miter joins, which PIL cannot do —
    # at icon sizes the two are indistinguishable, and without it the corners
    # come out notched.
    width = max(1, int(round(2 * k)))
    d.line([(m(17), m(7)), (m(24), m(7)), (m(24), m(25)), (m(17), m(25))],
           fill=PAPER, width=width, joint="curve")


def rounded_mask(size, radius):
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1],
                                           radius=radius, fill=255)
    return mask


def circle_mask(size):
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse([0, 0, size - 1, size - 1], fill=255)
    return mask


def render(size, scale=MARK_SCALE):
    """Full icon: cloth background with the mark on top. Scale 1.0 reproduces
    the favicon exactly."""
    img = Image.new("RGBA", (size, size), CLOTH)
    draw_mark(ImageDraw.Draw(img), size, scale)
    return img


def main():
    supersample = 4

    for density, size in DENSITIES.items():
        out_dir = os.path.join(ROOT, "res", "mipmap-" + density)
        os.makedirs(out_dir, exist_ok=True)
        big = size * supersample

        full = render(big)

        # Legacy square icon, with the platform's rounded corners.
        square = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        square.paste(full, (0, 0), rounded_mask(big, int(big * 0.18)))
        square.resize((size, size), Image.LANCZOS).save(
            os.path.join(out_dir, "ic_launcher.png"))

        # Round icon for launchers that ask for one.
        rnd = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        rnd.paste(full, (0, 0), circle_mask(big))
        rnd.resize((size, size), Image.LANCZOS).save(
            os.path.join(out_dir, "ic_launcher_round.png"))

        # Adaptive icon. The system masks away the outer third and may shift
        # the layers for parallax, so the foreground is drawn small and the
        # background is plain cloth edge to edge.
        bg = Image.new("RGBA", (big, big), CLOTH)
        bg.resize((size, size), Image.LANCZOS).save(
            os.path.join(out_dir, "ic_launcher_background.png"))

        fg = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        draw_mark(ImageDraw.Draw(fg), big, scale=MARK_SCALE * 0.8)  # adaptive mask eats the outer third
        fg.resize((size, size), Image.LANCZOS).save(
            os.path.join(out_dir, "ic_launcher_foreground.png"))

        print("wrote", out_dir)

    # Splash mark: the stitch mark alone, transparent, for the cloth panel.
    splash_dir = os.path.join(ROOT, "res", "drawable")
    os.makedirs(splash_dir, exist_ok=True)
    big = 200 * supersample
    splash = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw_mark(ImageDraw.Draw(splash), big, scale=0.92)  # alone on a panel, no tile
    splash.resize((400, 400), Image.LANCZOS).save(
        os.path.join(splash_dir, "splash_logo.png"))
    print("wrote", splash_dir)


if __name__ == "__main__":
    main()
