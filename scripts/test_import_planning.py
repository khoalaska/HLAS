"""Regression checks for source-scoped, evidence-preserving planning extraction."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import ezdxf
from shapely import wkt
from shapely.geometry import Polygon

from import_planning import (closed_polyline_geometry, geometry_audit, import_payload, main,
                             profile_scope, read_source_profile, scan)


class PlanningExtractionTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.source = self.root / "original" / "fixture.dxf"
        self.source.parent.mkdir()
        self.document = ezdxf.new("R2010")
        self.model = self.document.modelspace()

    def save(self):
        self.document.saveas(self.source)
        return self.source

    def hatch(self, west=0, south=0, size=10):
        entity = self.model.add_hatch()
        entity.paths.add_polyline_path([(west, south), (west + size, south),
                                        (west + size, south + size), (west, south + size)], is_closed=True)
        return entity

    def boundary(self, points=None, closed=True, layer="Audited boundaries"):
        return self.model.add_lwpolyline(points or [(0, 0), (10, 0), (10, 10), (0, 10)],
                                         close=closed, dxfattribs={"layer": layer})

    def profile(self, **changes):
        result = {"sha256": "a" * 64, "group": "ZONING_PLANNING", "reference": "Synthetic source QA",
                  "label_layers": ["Audited labels"], "boundary_layers": ["Audited boundaries"]}
        result.update(changes)
        return result

    def extract(self, window=None, mappings=None, profile=None, scope=None):
        return scan(self.save(), "ZONING_PLANNING", window, .01, mappings or {}, set(), profile, scope)

    def test_full_source_keeps_regions_outside_the_old_pilot_without_relocating(self):
        inside = self.hatch()
        outside = self.hatch(1000, 2000, 20)
        bounded, _ = self.extract([0, 0, 10, 10])
        full, audit = self.extract()
        self.assertEqual([entry["hatch_handle"] for entry in bounded], [inside.dxf.handle])
        self.assertEqual({entry["hatch_handle"] for entry in full}, {inside.dxf.handle, outside.dxf.handle})
        region = next(entry for entry in full if entry["hatch_handle"] == outside.dxf.handle)
        self.assertEqual(wkt.loads(region["processed_wkt"]).bounds, (1000, 2000, 1020, 2020))
        self.assertIsNone(region["land_use_code"])
        self.assertEqual(audit["source_completeness"], "NOT_ESTABLISHED")

    def test_closed_polyline_needs_explicit_source_profile_and_stays_unverified_without_semantics(self):
        entity = self.boundary()
        self.boundary(layer="Unexplained closed geometry")
        missing_profile, _ = self.extract()
        self.assertEqual(missing_profile, [])
        zones, audit = self.extract(profile=self.profile())
        self.assertEqual(len(zones), 1)
        self.assertEqual(zones[0]["hatch_handle"], entity.dxf.handle)
        self.assertEqual(zones[0]["entity_type"], "LWPOLYLINE")
        self.assertEqual(zones[0]["boundary_handles"], [entity.dxf.handle])
        self.assertEqual(zones[0]["review_state"], "UNVERIFIED")
        self.assertIsNone(zones[0]["land_use_code"])
        self.assertEqual(audit["counts"]["valid_polylines"], 1)

    def test_open_or_self_intersecting_polylines_are_rejected_without_connecting_edges(self):
        self.boundary(closed=False)
        self.boundary([(0, 0), (10, 10), (0, 10), (10, 0)])
        zones, audit = self.extract(profile=self.profile())
        self.assertEqual(zones, [])
        self.assertEqual(audit["counts"]["rejected_polylines"], 2)
        self.assertEqual(audit["counts"]["rejected_hatches"], 0)

    def test_source_profile_is_bound_to_digest_group_and_evidence(self):
        source = {"sha256": "a" * 64}
        path = self.root / "profile.json"
        for changes in ({"sha256": "b" * 64}, {"group": "GENERAL_PLANNING"}, {"reference": ""},
                        {"label_layers": ["A", "A"]}, {"boundary_layers": "unreviewed"}, {"scope_handle": "../bad"}):
            path.write_text(json.dumps(self.profile(**changes)), encoding="utf-8")
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                read_source_profile(path, source, "ZONING_PLANNING")
        path.write_text(json.dumps(self.profile()), encoding="utf-8")
        self.assertEqual(read_source_profile(path, source, "ZONING_PLANNING")["boundary_layers"],
                         ["Audited boundaries"])

    def test_profile_filters_only_evidenced_hatch_layers_and_keeps_unlinked_label_diagnostics(self):
        accepted = self.hatch()
        accepted.dxf.layer = "Audited hatches"
        self.hatch(50, 50).dxf.layer = "Decorative fill"
        self.model.add_text("A1", dxfattribs={"layer": "Audited labels"}).set_placement((200, 200))
        zones, audit = self.extract(profile=self.profile(hatch_layers=["Audited hatches"]))
        self.assertEqual([zone["hatch_handle"] for zone in zones], [accepted.dxf.handle])
        self.assertEqual(audit["counts"]["hatch_outside_profile"], 1)
        self.assertEqual(audit["labels"]["without_region"], 1)
        self.assertEqual(audit["labels"]["examples"][0]["state"], "NO_REGION")

    def test_vertex_budget_keeps_oversized_geometry_in_review_instead_of_truncating(self):
        self.hatch()
        with patch("import_planning.MAX_GEOMETRY_VERTICES", 4):
            zones, audit = self.extract()
        self.assertEqual(zones, [])
        self.assertEqual(audit["counts"]["rejected_hatches"], 1)
        self.assertIn("giới hạn đỉnh", audit["rejected"][0]["reason"])

    def test_exact_label_and_separate_legend_evidence_can_match_a_closed_polyline(self):
        boundary = self.boundary()
        label = self.model.add_text("A1", dxfattribs={"layer": "Audited labels"}).set_placement((5, 5))
        legend = self.model.add_text("A1 - source meaning").set_placement((50, 50))
        mappings = {boundary.dxf.handle: {"label": {"handle": label.dxf.handle, "text": "A1"},
                    "legend": {"handle": legend.dxf.handle, "text": "A1 - source meaning"},
                    "land_use_code": "SRC-A1", "zone_name": "Recorded source meaning", "reference": "Synthetic legend QA"}}
        zones, _ = self.extract(mappings=mappings, profile=self.profile())
        self.assertEqual(zones[0]["review_state"], "MATCHED")
        self.assertEqual(zones[0]["land_use_code"], "SRC-A1")
        self.assertEqual(zones[0]["label_handles"], [label.dxf.handle])
        self.assertEqual(zones[0]["legend_handles"], [legend.dxf.handle])
        self.model.add_text("B2", dxfattribs={"layer": "Audited labels"}).set_placement((6, 6))
        ambiguous, _ = self.extract(mappings=mappings, profile=self.profile())
        self.assertEqual(ambiguous[0]["review_state"], "UNVERIFIED")
        self.assertIsNone(ambiguous[0]["land_use_code"])

    def test_unknown_label_layers_are_not_inferred_from_names_or_colors(self):
        entity = self.boundary()
        self.model.add_text("ODT", dxfattribs={"layer": "VTextSDD", "color": 1}).set_placement((5, 5))
        zones, _ = self.extract(profile=self.profile(label_layers=[]))
        self.assertEqual(zones[0]["hatch_handle"], entity.dxf.handle)
        self.assertEqual(zones[0]["label_candidates"], [])
        self.assertIsNone(zones[0]["land_use_code"])

    def test_overlapping_regions_make_contained_label_ambiguous(self):
        first = self.boundary()
        self.boundary([(1, 1), (9, 1), (9, 9), (1, 9)])
        label = self.model.add_text("A1", dxfattribs={"layer": "Audited labels"}).set_placement((5, 5))
        legend = self.model.add_text("A1 source").set_placement((50, 50))
        mapping = {first.dxf.handle: {"label": {"handle": label.dxf.handle, "text": "A1"},
                   "legend": {"handle": legend.dxf.handle, "text": "A1 source"}, "land_use_code": "A1",
                   "zone_name": "Source meaning", "reference": "Synthetic source QA"}}
        zones, audit = self.extract(mappings=mapping, profile=self.profile())
        self.assertTrue(all(zone["land_use_code"] is None for zone in zones))
        self.assertEqual(audit["topology"]["overlap_pairs"], 1)
        self.assertEqual(audit["topology"]["examples"][0]["areaCad2"], 64)

    def test_scope_uses_source_polygon_instead_of_its_bounding_box(self):
        boundary = self.boundary([(0, 0), (10, 0), (10, 2), (2, 2), (2, 10), (0, 10)], layer="Scope source")
        inside = self.hatch(.25, .25, 1)
        self.hatch(5, 5, 1)
        source = self.save()
        scope = profile_scope(source, self.profile(scope_handle=boundary.dxf.handle), .01)
        zones, audit = self.extract(profile=self.profile(), scope=scope)
        self.assertEqual([entry["hatch_handle"] for entry in zones], [inside.dxf.handle])
        self.assertEqual(audit["scope_bbox"], [0, 0, 10, 10])
        self.assertEqual(wkt.loads(zones[0]["processed_wkt"]).area, 1)

    def test_scope_handle_must_resolve_to_one_closed_source_entity(self):
        self.boundary(closed=False)
        source = self.save()
        with self.assertRaises(ValueError):
            profile_scope(source, self.profile(scope_handle="FFFF"), .01)
        with self.assertRaises(ValueError):
            profile_scope(source, self.profile(scope_handle=self.model[0].dxf.handle), .01)

    def test_uninspected_blocks_are_reported_as_incomplete_source(self):
        block = self.document.blocks.new("Has unexamined content")
        block.add_lwpolyline([(0, 0), (1, 0), (1, 1)], close=True)
        self.model.add_blockref(block.name, (0, 0))
        zones, audit = self.extract()
        self.assertEqual(zones, [])
        self.assertEqual(audit["counts"]["uninspected_inserts"], 1)
        self.assertEqual(audit["source_completeness"], "NOT_ESTABLISHED")

    def test_polyline_conversion_preserves_curves_and_rejects_nonhorizontal_geometry(self):
        curved = self.model.add_lwpolyline([(0, 0, 1), (10, 0, 0), (10, 10, 0), (0, 10, 0)], format="xyb", close=True)
        shape = closed_polyline_geometry(curved, .01)
        self.assertTrue(shape.is_valid)
        self.assertGreater(len(shape.geoms[0].exterior.coords), 5)
        tilted = self.boundary()
        tilted.dxf.extrusion = (1, 0, 1)
        with self.assertRaises(ValueError):
            closed_polyline_geometry(tilted, .01)

    def test_locator_keeps_polyline_handle_and_does_not_claim_hatch_geometry(self):
        boundary = self.boundary()
        zones, _ = self.extract(profile=self.profile())
        args = SimpleNamespace(version="fixture-version", actor="fixture-actor", group="ZONING_PLANNING", curve_tolerance=.01)
        payload = import_payload(args, {"sha256": "a" * 64}, zones)
        locator = payload["zones"][0]["locator"]
        self.assertEqual(locator["entity_type"], "LWPOLYLINE")
        self.assertEqual(locator["geometry_role"], "DERIVED_FROM_LWPOLYLINE")
        self.assertIn(boundary.dxf.handle, locator["entity_handles"])

    def test_overlap_qa_reports_when_its_work_budget_is_exhausted(self):
        polygon = Polygon([(0, 0), (2, 0), (2, 2), (0, 2)])
        result = geometry_audit([(polygon, {"key": "A"}), (polygon, {"key": "B"})], limit=0)
        self.assertFalse(result["complete"])
        self.assertEqual(result["comparisons"], 0)

    def test_full_scope_output_is_asset_specific_and_never_asserts_crs_or_square_meters(self):
        self.hatch(1000, 2000, 20)
        self.save()
        output = self.root / "derived"
        argv = ["import_planning.py", "--dxf", str(self.source), "--storage-root", str(self.source.parent),
                "--group", "ZONING_PLANNING", "--full-scope", "--survey-output", str(output)]
        with patch("sys.argv", argv), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(main(), 0)
        files = list(output.glob("planning-ZONING_PLANNING-*.json"))
        self.assertEqual(len(files), 1)
        report = json.loads(files[0].read_text(encoding="utf-8"))
        self.assertEqual(report["scope"], "FULL_SOURCE")
        self.assertEqual(report["state"], "SURVEY_ONLY")
        self.assertEqual(report["crs"], "NOT_ASSIGNED_BY_IMPORTER")
        self.assertEqual(report["coverage"], "NOT_ESTABLISHED")
        self.assertFalse(report["analysisEligible"])
        self.assertEqual(report["coordinateUnits"], "CAD_NATIVE_NOT_CERTIFIED_METERS")
        self.assertEqual(wkt.loads(report["zones"][0]["processed_wkt"]).bounds, (1000, 2000, 1020, 2020))


if __name__ == "__main__":
    unittest.main()
