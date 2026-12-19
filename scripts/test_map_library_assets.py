"""Verify reference asset staging while preserving the active catalogue."""
import contextlib
from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from build_map_library import attach_asset, checked_footprint, prepare_area, prepare_asset, source_assets


class MapLibraryAssetTest(unittest.TestCase):
    def setUp(self):
        self.primary = dict(group="ZONING_PLANNING", revision="v1-" + "a" * 64,
                            extent=[0, 0, 1024, 1024], span=1024, gridWest=0, gridNorth=1024,
                            maxZoom=4, preview=[1, 0, 0])
        self.footprint = dict(type="Polygon", coordinates=[[[0, 0], [100, 0], [100, 50],
                                                           [50, 50], [50, 100], [0, 100], [0, 0]]])
        self.asset = dict(revision="v1-" + "b" * 64, extent=[0, 0, 1024, 1024], span=1024,
                          gridWest=0, gridNorth=1024, maxZoom=4, label="Southern reference",
                          referenceOnly=True, displayFootprint=self.footprint)
        self.catalogue = dict(sources=[self.primary, dict(self.primary, group="LAND_USE_PLANNING")],
                              scans=[dict(id="retained", label="retained")],
                              pilot=dict(groups=["ZONING_PLANNING"], extent=[10, 10, 20, 20]))

    def test_attach_preserves_legacy_grid_unrelated_sources_and_exact_nonrectangular_footprint(self):
        before = deepcopy(self.catalogue)
        result = attach_asset(self.catalogue, "ZONING_PLANNING", self.asset)
        self.assertEqual(self.catalogue, before)
        zoning = result["sources"][0]
        self.assertEqual({key: zoning[key] for key in self.primary}, self.primary)
        self.assertEqual(result["sources"][1], self.catalogue["sources"][1])
        self.assertEqual(result["pilot"], self.catalogue["pilot"])
        self.assertEqual(result["scans"], self.catalogue["scans"])
        self.assertEqual(zoning["assets"][0]["revision"], self.primary["revision"])
        self.assertFalse(zoning["assets"][0]["referenceOnly"])
        self.assertEqual(zoning["assets"][1]["displayFootprint"], self.footprint)
        self.assertEqual(len(zoning["assets"][1]["displayFootprint"]["coordinates"][0]), 7)

    def test_existing_assets_remain_ordered_and_duplicate_revision_is_rejected(self):
        first = attach_asset(self.catalogue, "ZONING_PLANNING", self.asset)
        third = dict(self.asset, revision="v1-" + "c" * 64, label="Another reference")
        result = attach_asset(first, "ZONING_PLANNING", third)
        self.assertEqual(result["sources"][0]["assets"][:2], first["sources"][0]["assets"])
        with self.assertRaisesRegex(ValueError, "Trùng"):
            attach_asset(first, "ZONING_PLANNING", self.asset)

    def test_asset_grid_primary_identity_and_reference_requirements_are_enforced(self):
        changed = attach_asset(self.catalogue, "ZONING_PLANNING", self.asset)
        changed["sources"][0]["assets"][0]["span"] = 2048
        with self.assertRaisesRegex(ValueError, "bản vẽ chính|Bản vẽ chính"):
            source_assets(changed["sources"][0])
        for asset in (dict(self.asset, referenceOnly=False), dict(self.asset, displayFootprint=None),
                      dict(self.asset, maxZoom=17), dict(self.asset, span=0)):
            with self.subTest(asset=asset), self.assertRaises(ValueError):
                attach_asset(self.catalogue, "ZONING_PLANNING", asset)
        wrong_order = attach_asset(self.catalogue, "ZONING_PLANNING", self.asset)["sources"][0]
        wrong_order["assets"].reverse()
        with self.assertRaisesRegex(ValueError, "Bản vẽ chính"):
            source_assets(wrong_order)
        wrong_status = attach_asset(self.catalogue, "ZONING_PLANNING", self.asset)["sources"][0]
        wrong_status["assets"][0]["referenceOnly"] = True
        with self.assertRaisesRegex(ValueError, "Bản vẽ chính"):
            source_assets(wrong_status)
        absent_primary = dict(self.primary, assets=[self.asset])
        with self.assertRaisesRegex(ValueError, "Bản vẽ chính"):
            source_assets(absent_primary)

    def test_invalid_footprints_fail_without_automatic_geometry_repair(self):
        invalid = [dict(type="MultiPolygon", coordinates=[]), dict(type="Polygon", coordinates=[]),
                   dict(type="Polygon", coordinates=[[[0, 0], [100, 0], [0, 100], [1, 1]]]),
                   dict(type="Polygon", coordinates=[[[0, 0], [100, 100], [0, 100], [100, 0], [0, 0]]]),
                   dict(type="Polygon", coordinates=[[[0, 0], [float("inf"), 0], [0, 100], [0, 0]]]),
                   dict(type="Polygon", coordinates=[[[0, 0], [100, 0], [0, 100], [0, 0]],
                                                     [[200, 200], [201, 200], [200, 201], [200, 200]]])]
        for geometry in invalid:
            with self.subTest(geometry=geometry), self.assertRaises(ValueError):
                checked_footprint(geometry)

    def fixture(self, root):
        library = root / "library"
        library.mkdir()
        original = json.dumps(self.catalogue, indent=2).encode("utf8")
        library.joinpath("catalogue.json").write_bytes(original)
        dxf = root / "derived.dxf"
        dxf.write_bytes(b"derived test fixture, indexer mocked")
        digest = hashlib.sha256(dxf.read_bytes()).hexdigest()
        footprint_path = root / "review.geojson"
        footprint_path.write_text(json.dumps(dict(type="FeatureCollection", features=[dict(
            type="Feature", id="29706A", geometry=self.footprint,
            properties=dict(source=dxf.name, handle="29706A", closedInSource=True,
                            nativeCoordinateTransform="NONE"))])), encoding="utf8")
        args = SimpleNamespace(library=library, group="ZONING_PLANNING", dxf=dxf,
                               source_id="d" * 64, dxf_sha256=digest, label="Southern reference",
                               display_footprint=footprint_path, footprint_id="29706A",
                               staging_output=root / "staged")
        metadata = {key: deepcopy(self.asset[key]) for key in ("extent", "span", "gridWest", "gridNorth", "maxZoom")}
        metadata.update(revision=digest, origin=[0, 0], version=1)
        return args, metadata, original

    @staticmethod
    def save_index(database, metadata):
        with contextlib.closing(sqlite3.connect(database)) as connection:
            connection.execute("CREATE TABLE metadata(json TEXT)")
            connection.execute("INSERT INTO metadata VALUES(?)", (json.dumps(metadata),))
            connection.commit()

    def test_prepare_writes_guarded_candidate_and_exact_rollback_without_activation(self):
        with tempfile.TemporaryDirectory() as temp:
            args, metadata, original = self.fixture(Path(temp))

            def fake_index(source, database, digest):
                self.assertEqual(source, args.dxf)
                self.assertEqual(digest, args.dxf_sha256)
                self.save_index(database, metadata)
                return metadata

            with patch("build_map_library.index_document", side_effect=fake_index) as indexer:
                with contextlib.redirect_stdout(io.StringIO()):
                    manifest = prepare_asset(args)
                indexer.assert_called_once()
            output = args.staging_output
            self.assertEqual((args.library / "catalogue.json").read_bytes(), original)
            self.assertEqual((output / "catalogue.rollback.json").read_bytes(), original)
            self.assertEqual(manifest["originalCatalogueSha256"], hashlib.sha256(original).hexdigest())
            self.assertFalse(manifest["productionCatalogueChanged"])
            self.assertFalse(manifest["crsVerified"])
            self.assertEqual(manifest["sourceDwgSha256"], "d" * 64)
            candidate_bytes = (output / "catalogue.candidate.json").read_bytes()
            self.assertEqual(manifest["candidateCatalogueSha256"], hashlib.sha256(candidate_bytes).hexdigest())
            candidate = json.loads(candidate_bytes)
            self.assertEqual(candidate["sources"][0]["assets"][1]["displayFootprint"], self.footprint)
            self.assertEqual(candidate["sources"][0]["revision"], self.primary["revision"])
            self.assertEqual(candidate["sources"][1], self.catalogue["sources"][1])

    def test_existing_matching_index_is_reused_and_candidate_revision_can_be_precached(self):
        with tempfile.TemporaryDirectory() as temp:
            args, metadata, original = self.fixture(Path(temp))
            directory = args.library / args.group / ("v1-" + args.dxf_sha256)
            directory.mkdir(parents=True)
            self.save_index(directory / "drawing.sqlite", metadata)
            before = (directory / "drawing.sqlite").read_bytes()
            with patch("build_map_library.index_document") as indexer, contextlib.redirect_stdout(io.StringIO()):
                prepare_asset(args)
                area = SimpleNamespace(library=args.library, group=args.group,
                                       catalogue=args.staging_output / "catalogue.candidate.json",
                                       revision="v1-" + args.dxf_sha256, bbox=[10, 10, 30, 30],
                                       zoom=[1], max_tiles=20, apply=False, check=False)
                report = prepare_area(area)
                indexer.assert_not_called()
            self.assertEqual(report["revision"], "v1-" + args.dxf_sha256)
            self.assertEqual(report["required"], 1)
            self.assertEqual((directory / "drawing.sqlite").read_bytes(), before)
            self.assertEqual((args.library / "catalogue.json").read_bytes(), original)

    def test_bad_hash_source_proof_and_existing_staging_are_rejected_before_indexing(self):
        for case in ("hash", "source", "staging"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as temp:
                args, metadata, original = self.fixture(Path(temp))
                if case == "hash":
                    args.dxf_sha256 = "e" * 64
                elif case == "source":
                    review = json.loads(args.display_footprint.read_text())
                    review["features"][0]["properties"]["source"] = "another.dxf"
                    args.display_footprint.write_text(json.dumps(review))
                else:
                    args.staging_output.mkdir()
                    (args.staging_output / "checkpoint").write_text("preserve")
                with patch("build_map_library.index_document") as indexer, self.assertRaises(ValueError):
                    prepare_asset(args)
                indexer.assert_not_called()
                self.assertEqual((args.library / "catalogue.json").read_bytes(), original)

    def test_changed_source_or_mismatched_index_never_produces_an_activation_candidate(self):
        for case in ("changed-source", "mismatched-index"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as temp:
                args, metadata, original = self.fixture(Path(temp))
                if case == "mismatched-index":
                    directory = args.library / args.group / ("v1-" + args.dxf_sha256)
                    directory.mkdir(parents=True)
                    self.save_index(directory / "drawing.sqlite", dict(metadata, revision="f" * 64))
                def fake_index(source, database, digest):
                    source.write_bytes(b"changed by external process")
                    return metadata
                with patch("build_map_library.index_document", side_effect=fake_index), self.assertRaises(ValueError):
                    prepare_asset(args)
                self.assertFalse(args.staging_output.exists())
                self.assertEqual((args.library / "catalogue.json").read_bytes(), original)
                self.assertFalse((args.library / args.group / ("v1-" + args.dxf_sha256) / ".prepare-asset.lock").exists())


if __name__ == "__main__":
    unittest.main()
