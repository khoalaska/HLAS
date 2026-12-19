"""Check CAD coordinates and transparency with a synthetic historical TIFF."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from PIL import Image, TiffImagePlugin

from build_aligned_1997_tiles import build_asset, native_grid, tile_path


class HistoricTileTest(unittest.TestCase):
    def test_north_up_tiles_keep_native_pixels_and_pad_edges_with_alpha(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "sample.tif"
            tags = TiffImagePlugin.ImageFileDirectory_v2()
            tags[33550] = (1.0, 1.0, 0.0)
            tags[33922] = (0.0, 0.0, 0.0, 400000.0, 2315000.0, 0.0)
            tags[42112] = "APPROXIMATE_VISUAL_ONLY | 2014 DXF local raw X/Y"
            with Image.new("LA", (513, 700), (90, 255)) as raster:
                raster.putpixel((512, 512), (44, 123))
                raster.save(path, tiffinfo=tags)
            asset = build_asset(path, root)
            self.assertEqual(asset["extent"], [400000, 2314300, 400513, 2315000])
            self.assertEqual((asset["gridWest"], asset["gridNorth"], asset["span"], asset["maxZoom"]),
                             (400000, 2315000, 1024, 1))
            folder = root / asset["revision"]
            with Image.open(tile_path(folder, 1, 1, 1)) as tile:
                self.assertEqual(tile.getpixel((0, 0)), (44, 123))
                self.assertEqual(tile.getpixel((1, 0))[1], 0)
            self.assertTrue(tile_path(folder, 0, 0, 0).is_file())

    def test_missing_alignment_metadata_is_rejected(self):
        with Image.new("RGBA", (10, 10)) as raster:
            raster.tag_v2 = {}
            with self.assertRaises(ValueError):
                native_grid(raster)
