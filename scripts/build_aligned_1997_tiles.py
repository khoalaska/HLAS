"""Package already aligned 1997 TIFFs as local CAD PNG tiles."""
import argparse
from hashlib import file_digest
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image


CAD_SHA256 = "a0730175b9e570905323a68182829c93811c46569156f207e348b0fdfd89d60e"
GROUP = "CADASTRAL_1997"
TILE_SIZE = 512
ASSETS = {
    "p21": "P21_APPROX_CAD_1unit.tif",
    "base": "BASE_APPROX_CAD_1unit.tif",
    "detail": "DETAIL_APPROX_CAD_1unit.tif",
}


def native_grid(image):
    tags = image.tag_v2
    scale = tags.get(33550, ())
    tie = tags.get(33922, ())
    geokeys = tags.get(34735, ())
    metadata = tags.get(42112, "")
    if (image.format != "TIFF" or image.mode not in ("LA", "RGBA") or len(scale) != 3 or len(tie) != 6
            or tie[:3] != (0.0, 0.0, 0.0) or not all(math.isfinite(v) for v in (*scale, *tie))
            or scale[0] != scale[1] or scale[0] not in (1.0, 0.25)
            or 34264 in tags or geokeys
            or "APPROXIMATE_VISUAL_ONLY" not in metadata or "2014 DXF local raw X/Y" not in metadata):
        raise ValueError("TIFF must be an already aligned, north-up local CAD raster with alpha.")
    return tie[3], tie[4], scale[0]


def tile_path(root, zoom, x, y):
    return root / "tiles" / str(zoom) / str(x) / f"{y}.png"


def save_tile(image, root, zoom, x, y):
    path = tile_path(root, zoom, x, y)
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=False, compress_level=4)


def build_asset(path, root):
    with path.open("rb") as source:
        revision = "v1-" + file_digest(source, "sha256").hexdigest()
    with Image.open(path) as image:
        west, north, pixel_size = native_grid(image)
        width, height = image.size
        columns, rows = math.ceil(width / TILE_SIZE), math.ceil(height / TILE_SIZE)
        max_zoom = (max(columns, rows) - 1).bit_length()
        if max_zoom > 16:
            raise ValueError("Raster exceeds the supported tile grid.")
        asset = root / revision
        for x in range(columns):
            left = x * TILE_SIZE
            for y in range(rows):
                top = y * TILE_SIZE
                with image.crop((left, top, left + TILE_SIZE, top + TILE_SIZE)) as tile:
                    save_tile(tile, asset, max_zoom, x, y)
        mode = image.mode
    for zoom in range(max_zoom - 1, -1, -1):
        child_columns, child_rows = columns, rows
        columns, rows = (columns + 1) // 2, (rows + 1) // 2
        for x in range(columns):
            for y in range(rows):
                with Image.new(mode, (TILE_SIZE * 2, TILE_SIZE * 2)) as block:
                    for dx in range(2):
                        for dy in range(2):
                            child_x, child_y = x * 2 + dx, y * 2 + dy
                            if child_x < child_columns and child_y < child_rows:
                                with Image.open(tile_path(asset, zoom + 1, child_x, child_y)) as tile:
                                    block.paste(tile, (dx * TILE_SIZE, dy * TILE_SIZE))
                    with block.resize((TILE_SIZE, TILE_SIZE), Image.Resampling.LANCZOS) as tile:
                        save_tile(tile, asset, zoom, x, y)
    return dict(revision=revision, extent=[west, north - height * pixel_size, west + width * pixel_size, north],
                span=TILE_SIZE * pixel_size * 2**max_zoom, gridWest=west, gridNorth=north,
                maxZoom=max_zoom, preview=[0, 0, 0], referenceOnly=True)


def build(source, library):
    source = source.resolve(strict=True)
    library = library.resolve()
    if library.is_relative_to(source):
        raise ValueError("Choose a tile library outside the source folder.")
    target = library / GROUP
    if target.exists():
        raise FileExistsError(target)
    if not all((source / filename).is_file() for filename in ASSETS.values()):
        raise ValueError("The aligned P21, base and detail TIFFs are required.")
    library.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="aligned-1997-", dir=library) as temporary:
        stage = Path(temporary) / GROUP
        stage.mkdir()
        assets = {key: build_asset(source / filename, stage) for key, filename in ASSETS.items()}
        (stage / "historical-1997.json").write_text(
            json.dumps(dict(cadSha256=CAD_SHA256, **assets), indent=2), encoding="utf-8",
        )
        stage.rename(target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--library", required=True, type=Path)
    args = parser.parse_args()
    print(build(args.source, args.library))
