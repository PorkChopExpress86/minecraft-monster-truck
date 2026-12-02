"""Judge real-client screenshots against the resource pack's own paint textures, so no person has to.

Thresholds were measured on earlier runs: showcase frames hold at least 0.85% truck-red pixels, loading screens
0.02-0.04%, a desktop captured by mistake 0.11% (run e8ef9b81). In palette shots the rendered paint is the texture
color times one shading factor (0.69, run 7c7025f5); with that factor each shot lay within 3.5 RGB units of its own
dye and at least 58 from any other.
"""
from pathlib import Path
import statistics

from PIL import Image

TEXTURES = Path(__file__).resolve().parents[1] / "resource_packs/MonsterTruck_RP/textures/entity"
MIN_RED_SHARE = 0.003
MAX_PAINT_DISTANCE = 20


def _pixels(path, band=(0.0, 1.0)):
    """RGB pixels of the horizontal band between two fractions of the frame's height (top is 0)."""
    with Image.open(path) as image:
        image = image.convert("RGB")
        data = image.crop((0, round(image.height * band[0]), image.width, round(image.height * band[1]))).tobytes()
    return [data[i:i + 3] for i in range(0, len(data), 3)]


def red_share(path, band=(0.0, 1.0)):
    """The share of a band's pixels in the bare truck's red paint, at any shading."""
    pixels = _pixels(path, band)
    return sum(1 for r, g, b in pixels if r > 60 and r > 2.5 * g and r > 2.5 * b) / len(pixels)


def sky_share(path, band=(0.0, 1.0)):
    """The share of a band's pixels in the clear daytime sky's light blue."""
    pixels = _pixels(path, band)
    return sum(1 for r, g, b in pixels if b > 200 and b > r + 30 and g > r) / len(pixels)


def shows_trucks(path):
    return red_share(path) >= MIN_RED_SHARE


def _paint_means(images, spread):
    """Median color of the pixels that differ between images (the paint), for each image. The median ignores the
    few pixels that differ for other reasons: drifting clouds, dust from a truck landing."""
    columns = list(zip(*images.values()))
    mask = [i for i, column in enumerate(columns)
            if max(max(p[c] for p in column) - min(p[c] for p in column) for c in range(3)) > spread]
    if not mask:
        return mask, {}
    return mask, {name: tuple(statistics.median(pixels[i][c] for i in mask) for c in range(3))
                  for name, pixels in images.items()}


def texture_paint(colors):
    """Each palette color's paint, as the mean of the texture pixels that differ between colors."""
    paths = {color: TEXTURES / ("monster_truck.png" if color == "red" else f"monster_truck_{color}.png")
             for color in colors}
    return _paint_means({color: _pixels(path) for color, path in paths.items()}, spread=10)[1]


def judge_palette(shots, min_paint_pixels=5000):
    """shots: color -> screenshot of one truck in that color, all from the same camera. Returns a list of
    problems; empty when every shot shows its own color's paint."""
    expected = texture_paint(shots)
    mask, seen = _paint_means({color: _pixels(path) for color, path in shots.items()}, spread=40)
    if len(mask) < min_paint_pixels:
        return [f"only {len(mask)} pixels change between the palette shots; the paint is not visible"]
    shade = (sum(a * b for color in shots for a, b in zip(seen[color], expected[color]))
             / sum(b * b for color in shots for b in expected[color]))
    problems = []
    for color in shots:
        unshaded = [value / shade for value in seen[color]]
        distance = {other: sum((a - b) ** 2 for a, b in zip(unshaded, expected[other])) ** 0.5 for other in shots}
        nearest = min(distance, key=distance.get)
        if nearest != color or distance[color] > MAX_PAINT_DISTANCE:
            problems.append(f"{color} shot looks {nearest} (distance {distance[color]:.1f} from {color}, "
                            f"{distance[nearest]:.1f} from {nearest})")
    return problems
