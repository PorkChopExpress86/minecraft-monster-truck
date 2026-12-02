"""Synthetic client screenshots for tests of scripts/screenshot_judge.py and its callers."""
from PIL import Image

from scripts.screenshot_judge import texture_paint

SKY, GRASS = (160, 200, 255), (90, 140, 60)
SHADE = 0.69  # rendered paint relative to its texture (run 7c7025f5)


def _scene(path, paint=None, size=(90, 60)):
    image = Image.new("RGB", size, SKY)
    image.paste(GRASS, (0, size[1] // 2, size[0], size[1]))
    if paint:
        image.paste(tuple(round(value) for value in paint), (30, 20, 60, 40))
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path)
    return str(path)


def truck_frame(path):
    """A showcase frame: the bare red paint covers a sixth of it."""
    return _scene(path, paint=(118, 19, 19))


def loading_frame(path):
    return _scene(path)


def palette_shots(directory, colors, painted=None):
    """One shot per color from a fixed camera; painted maps a color to the paint actually shown instead."""
    paint = texture_paint(colors)
    painted = painted or {}
    return {color: _scene(directory / color / "minecraft.png",
                          paint=[value * SHADE for value in paint[painted.get(color, color)]]) for color in colors}
