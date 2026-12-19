"""Verify bounded offline tile preparation against independent grid fixtures."""
import contextlib
import io
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from build_map_library import area_tiles, prepare_area, tile_name


class AreaTileTest(unittest.TestCase):
    def setUp(self):
        self.source = dict(group="CADASTRAL_2014", revision="v1-" + "a" * 64,
                           extent=[0, 0, 1024, 1024], span=1024, gridWest=0, gridNorth=1024, maxZoom=4)

    def test_exact_edges_do_not_request_adjacent_tiles(self):
        self.assertEqual(area_tiles(self.source, [0, 512, 512, 1024], [1]), [(1, 0, 0)])
        self.assertEqual(area_tiles(self.source, [512, 0, 1024, 512], [1]), [(1, 1, 1)])
        self.assertEqual(area_tiles(self.source, [256, 256, 768, 768], [1]),
                         [(1, 0, 0), (1, 0, 1), (1, 1, 0), (1, 1, 1)])

    def test_zooms_are_unique_sorted_and_remain_inside_the_grid(self):
        self.assertEqual(area_tiles(self.source, [0, 0, 1024, 1024], [1, 0, 1]),
                         [(0, 0, 0), (1, 0, 0), (1, 0, 1), (1, 1, 0), (1, 1, 1)])

    def test_invalid_boxes_zooms_and_limits_fail_before_render(self):
        invalid_boxes = ([0, 0, 0, 1], [1, 0, 0, 1], [0, 0, 1], [0, 0, float("nan"), 1],
                         [0, 0, 1, float("inf")], [-1, 0, 1, 1], [0, 0, 1025, 1])
        for bounds in invalid_boxes:
            with self.subTest(bounds=bounds), self.assertRaises(ValueError):
                area_tiles(self.source, bounds, [1])
        for zooms in ([], [-1], [5], [1.5], [True]):
            with self.subTest(zooms=zooms), self.assertRaises(ValueError):
                area_tiles(self.source, [0, 0, 1, 1], zooms)
        for limit in (0, 2049, 1.5):
            with self.subTest(limit=limit), self.assertRaises(ValueError):
                area_tiles(self.source, [0, 0, 1, 1], [1], limit)
        with self.assertRaisesRegex(ValueError, "vượt giới hạn"):
            area_tiles(self.source, [0, 0, 1024, 1024], [1, 2], limit=10)

    def fixture(self, root):
        root.joinpath("catalogue.json").write_text(json.dumps(dict(sources=[self.source])), encoding="utf8")
        directory = root / self.source["group"] / self.source["revision"]
        directory.mkdir(parents=True)
        metadata = dict(self.source, revision="a" * 64)
        with contextlib.closing(sqlite3.connect(directory / "drawing.sqlite")) as connection:
            connection.execute("CREATE TABLE metadata(json TEXT)")
            connection.execute("INSERT INTO metadata VALUES(?)", (json.dumps(metadata),))
            connection.commit()
        return directory

    def arguments(self, root, apply=False, check=False):
        return SimpleNamespace(library=root, group="CADASTRAL_2014", bbox=[0, 0, 1024, 1024],
                               zoom=[1], max_tiles=256, apply=apply, check=check)

    def test_plan_and_check_leave_source_and_cache_unchanged(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = self.fixture(root)
            snapshot = {path.relative_to(root): path.read_bytes() for path in root.rglob("*") if path.is_file()}
            with patch("build_map_library.subprocess.run") as renderer, contextlib.redirect_stdout(io.StringIO()):
                report = prepare_area(self.arguments(root))
                self.assertEqual(report["required"], 4)
                self.assertEqual(report["ready"], 0)
                self.assertEqual(report["levels"][0]["resolutionCadPerPixel"], 1)
                self.assertEqual(report["levels"][0]["coveredTileExtent"], [0, 0, 1024, 1024])
                with self.assertRaises(SystemExit):
                    prepare_area(self.arguments(root, check=True))
                renderer.assert_not_called()
            self.assertFalse((directory / "tiles").exists())
            self.assertEqual(snapshot, {path.relative_to(root): path.read_bytes()
                                        for path in root.rglob("*") if path.is_file()})

    def test_apply_only_renders_missing_tiles_and_preserves_existing_bytes(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = self.fixture(root)
            existing = tile_name(directory, 1, 0, 0)
            existing.parent.mkdir(parents=True)
            Image.new("RGB", (512, 512), "white").save(existing, "PNG")
            original = existing.read_bytes()
            source_files = {name: (root / name).read_bytes()
                            for name in ("catalogue.json", str(directory.relative_to(root) / "drawing.sqlite"))}

            def render_missing(command, check, timeout):
                self.assertTrue(check)
                self.assertEqual(timeout, 120)
                tile = tuple(map(int, command[-3:]))
                self.assertNotEqual(tile, (1, 0, 0))
                destination = tile_name(directory, *tile)
                destination.parent.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (512, 512), "black").save(destination, "PNG")

            with patch("build_map_library.subprocess.run", side_effect=render_missing) as renderer:
                with contextlib.redirect_stdout(io.StringIO()):
                    report = prepare_area(self.arguments(root, apply=True))
                    checked = prepare_area(self.arguments(root, check=True))
                self.assertEqual(renderer.call_count, 3)
            self.assertEqual(existing.read_bytes(), original)
            self.assertEqual(report["initialMissing"], 3)
            self.assertEqual(checked["status"], "CACHE_COMPLETE")
            self.assertFalse((directory / ".prepare-area.lock").exists())
            for name, content in source_files.items():
                self.assertEqual((root / name).read_bytes(), content)

    def test_failed_renderer_releases_only_its_job_lock(self):
        import subprocess
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = self.fixture(root)
            failure = subprocess.TimeoutExpired("tile", 120)
            with patch("build_map_library.subprocess.run", side_effect=failure) as renderer:
                with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(subprocess.TimeoutExpired):
                    prepare_area(self.arguments(root, apply=True))
                self.assertEqual(renderer.call_count, 1)
            self.assertFalse((directory / ".prepare-area.lock").exists())
            self.assertFalse((directory / "tiles").exists())

    def test_index_revision_mismatch_and_existing_job_lock_are_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = self.fixture(root)
            lock = directory / ".prepare-area.lock"
            lock.write_text("another-job", encoding="ascii")
            with patch("build_map_library.subprocess.run") as renderer:
                with self.assertRaisesRegex(ValueError, "khóa"):
                    prepare_area(self.arguments(root, apply=True))
                self.assertEqual(lock.read_text(), "another-job")
                renderer.assert_not_called()
            lock.unlink()
            with contextlib.closing(sqlite3.connect(directory / "drawing.sqlite")) as connection:
                metadata = dict(self.source, revision="b" * 64)
                connection.execute("UPDATE metadata SET json=?", (json.dumps(metadata),))
                connection.commit()
            with self.assertRaisesRegex(ValueError, "không khớp"):
                prepare_area(self.arguments(root))


if __name__ == "__main__":
    unittest.main()
