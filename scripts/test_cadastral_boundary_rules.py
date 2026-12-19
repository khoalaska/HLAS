"""Synthetic CAD regressions for the isolated 2014 survey."""
import csv
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import ezdxf
from shapely import polygonize_full, unary_union
from shapely.geometry import LineString, box, mapping, shape

import cadastral_boundary_rules as rules
import import_cadastral_2014 as importer
from import_sheet51 import survey_json, trace_boundaries


class BoundaryRulesTest(unittest.TestCase):
    def setUp(self):
        self.drawing = ezdxf.new()
        self.model = self.drawing.modelspace()
        self.drawing.layers.add("NOI", color=1)

    def polyline(self, points, width=1, color=1, closed=False):
        return self.model.add_lwpolyline(points, close=closed, dxfattribs={
            "layer": "NOI", "const_width": width, "color": color,
        })

    def role(self, entity, source=rules.HA_AN_2014_SOURCE):
        return rules.classify_boundary_line(entity, rules.straight_coordinates(entity), source)["role"]

    def test_grid_requires_source_width_and_alignment(self):
        points = [(250, -1.5), (250, 300)]
        red = self.polyline(points)
        self.assertEqual(self.role(red), "TECHNICAL_GRID")
        self.assertEqual(self.role(red, "different-source"), "PARCEL_BOUNDARY")
        self.assertEqual(self.role(self.polyline(points, width=4, color=2)), "TECHNICAL_GRID")
        self.assertEqual(self.role(self.polyline(points, color=256)), "TECHNICAL_GRID")
        self.assertEqual(self.role(self.polyline(points, color=4)), "PARCEL_BOUNDARY")
        for width in (0, 0.1):
            self.assertEqual(self.role(self.polyline(points, width)), "PARCEL_BOUNDARY")
        self.assertEqual(self.role(self.polyline([(0, 0), (250, 0), (250, 250)], closed=True)), "PARCEL_BOUNDARY")
        self.assertEqual(self.role(self.polyline([(250, 0), (250.1, 10)])), "REVIEW")
        self.assertEqual(self.role(self.polyline([(249, 0), (249, 10)])), "REVIEW")

    def test_closed_red_grid_exception_is_specific_to_one_source_entity(self):
        square = self.polyline([(0, 0), (250, 0), (250, 250), (0, 250)], closed=True)
        self.assertEqual(self.role(square), "PARCEL_BOUNDARY")
        square.dxf.handle = "F04F3"
        self.assertEqual(self.role(square), "TECHNICAL_GRID")
        self.assertEqual(self.role(square, "other-drawing"), "PARCEL_BOUNDARY")
        square.translate(1, 0, 0)
        self.assertEqual(self.role(square), "PARCEL_BOUNDARY")

    def test_legacy_widths_and_invalid_linework(self):
        legacy = self.model.add_polyline2d([(0, 250), (50, 250)], dxfattribs={
            "layer": "NOI", "default_start_width": 1, "default_end_width": 1,
        })
        self.assertEqual(self.role(legacy), "TECHNICAL_GRID")
        variable = self.model.add_lwpolyline([(0, 250, 4, 4), (50, 250, 0, 0)], format="xyse",
                                             dxfattribs={"layer": "NOI"})
        self.assertEqual(self.role(variable), "TECHNICAL_GRID")
        self.assertIsNone(rules.straight_coordinates(self.model.add_line((1, 1, 0), (2, 2, 3))))
        self.assertIsNone(rules.straight_coordinates(self.model.add_line((1, 1), (1, 1))))
        curve = self.model.add_lwpolyline([(0, 0, 1), (1, 0, 0)], format="xyb")
        self.assertIsNone(rules.straight_coordinates(curve))

    def test_context_squares_are_not_roads_or_parcel_edges(self):
        attrs = {"layer": "LEDUONG", "linetype": "LEDUONG", "color": 2, "const_width": 5}
        square = self.model.add_lwpolyline([(4, 3), (1004, 3), (1004, 1003), (4, 1003)], close=True, dxfattribs=attrs)
        road = self.model.add_lwpolyline([(4, 3), (1004, 3), (1004, 5)], dxfattribs=attrs)
        reviewed = self.model.add_line((250, 0), (250, 1000), dxfattribs={"layer": "LEDUONG"})
        roles = rules.boundary_role_index(self.model, rules.HA_AN_2014_SOURCE, {reviewed.dxf.handle})
        self.assertEqual(roles[square.dxf.handle]["role"], "CONTEXT_GRID")
        self.assertEqual(roles[square.dxf.handle]["coordinates"][0], (4, 3))
        self.assertEqual(roles[reviewed.dxf.handle]["role"], "CONTEXT_GRID")
        self.assertNotIn(road.dxf.handle, roles)
        self.assertEqual(rules.boundary_role_index(self.model, "unknown", {reviewed.dxf.handle}), {})

    def test_rebuild_removes_only_the_technical_cut(self):
        outer = self.polyline([(245, 0), (255, 0), (255, 10), (245, 10)], width=0, closed=True)
        grid = self.polyline([(250, -5), (250, 15)])
        edges = [LineString(rules.straight_coordinates(edge)) for edge in (outer, grid)]
        self.assertEqual(len(polygonize_full([unary_union(edges)])[0].geoms), 2)
        roles = rules.boundary_role_index(self.model, rules.HA_AN_2014_SOURCE)
        self.assertEqual(set(roles), {grid.dxf.handle})
        edges = [LineString(rules.straight_coordinates(edge)) for edge in self.model if edge.dxf.handle not in roles]
        faces = polygonize_full([unary_union(edges)])[0]
        self.assertEqual([face.area for face in faces.geoms], [100])
        real_boundary = self.polyline([(245, 5), (255, 5)], width=0.1)
        self.assertEqual(self.role(real_boundary), "PARCEL_BOUNDARY")
        edges.append(LineString(rules.straight_coordinates(real_boundary)))
        faces = polygonize_full([unary_union(edges)])[0]
        self.assertEqual([face.area for face in faces.geoms], [50, 50])


class SurveyPipelineTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cad = self.root / "sample.dxf"
        self.survey = self.root / "HLAS_SURVEY"
        self.drawing = ezdxf.new()
        model = self.drawing.modelspace()
        model.add_lwpolyline([(245, 0), (255, 0), (255, 10), (245, 10)], close=True, dxfattribs={"layer": "NOI"})
        self.grid = model.add_lwpolyline([(250, -2), (250, 12)], dxfattribs={
            "layer": "NOI", "const_width": 1, "color": 1,
        })
        model.add_lwpolyline([(240, -1), (260, -1), (260, 11), (240, 11)], close=True, dxfattribs={"layer": "RGP"})
        model.add_text("51", dxfattribs={"layer": "MANH", "insert": (242, 5)})
        self.label = model.add_text("7", dxfattribs={"layer": "SOTHUA", "insert": (247, 5)})
        model.add_text("Test Owner", dxfattribs={"layer": "CHUHO", "insert": (253, 5)})
        self.drawing.saveas(self.cad)
        digest = importer.sha256_file(self.cad)
        # Activate the source-specific rules only for this temporary drawing.
        for module in (rules, importer):
            override = patch.object(module, "HA_AN_2014_SOURCE", digest)
            override.start()
            self.addCleanup(override.stop)
        self.old = {"id": "test-id", "geometry": mapping(box(245, 0, 250, 10))}
        self.detail = {"id": "test-id", "sheet": "51", "parcel": "7", "fields": [],
                       "boundary": {"source": digest, "labels": [self.label.dxf.handle], "handles": [self.grid.dxf.handle]}}
        survey_json(self.survey / "vector.json", {"sha256": digest, "features": [self.old]})
        survey_json(self.survey / "sheets/51.json", {"7": "test-id"})
        survey_json(self.survey / "parcels/test-id.json", self.detail)
        survey_json(self.survey / "survey-sources.json", {"sources": []})

    def test_rebuild_relates_both_sides_of_grid_and_records_previous_geometry(self):
        dataset = importer.build(self.cad, self.survey, {}, boundary_clean=True)
        self.assertEqual(len(dataset["rows"]), 1)
        row = dataset["rows"][0]
        self.assertEqual((row["id"], row["state"], row["detail"]["sheet"]), ("test-id", "CANDIDATE", "51"))
        self.assertTrue(shape(row["geometry"]).equals(box(245, 0, 255, 10)))
        self.assertNotIn(self.grid.dxf.handle, row["detail"]["boundary"]["handles"])
        self.assertEqual(row["detail"]["fields"][0]["code"], "CAD_LAND_USER")
        self.assertIn("PREVIOUS_BOUNDARY_CHANGED", row["detail"]["reviewReasons"])
        previous = dataset["report"]["previousBoundaryReview"][0]
        self.assertTrue(shape(previous["previousGeometry"]).equals(box(245, 0, 250, 10)))

        folder = self.root / "GIS-REBUILD-2014"
        master = folder / "master-ward-product/cadastral-2014.gis-master-survey-v1.json"
        survey_json(master, {"source": dataset["source"], "rows": [dict(self.old, kind="PARCEL", state="CORROBORATED",
                                                                       detail=self.detail)]})
        survey_json(master.with_name("release-manifest.json"), {
            "artifact": master.name, "sha256": importer.sha256_file(master), "cadSha256": dataset["source"],
        })
        output = folder / "boundary-clean-v2/cadastral-2014.survey.json"
        prior, digest = importer.read_previous_survey(output, dataset["source"])
        summary = importer.write_boundary_clean_review(output, dataset, self.survey, prior, digest)
        self.assertEqual(summary["changesByLabel"], {"GEOMETRY_CHANGED": 1})
        manifest = json.loads(output.with_suffix(".manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["state"], "SURVEY_ONLY")
        self.assertFalse(manifest["verifiedCrs"])
        self.assertEqual(manifest["sha256"], importer.sha256_file(output))
        for path in output.parent.iterdir():
            if path != output:
                self.assertNotIn("Test Owner", path.read_text(encoding="utf-8"))
        with self.assertRaises(FileExistsError):
            importer.write_boundary_clean_review(output, dataset, self.survey, prior, digest)

        with self.assertRaises(FileExistsError):
            importer.survey_revision(output, dataset["source"])
        earlier = dict(manifest, importerSha256="a" * 64)
        survey_json(output.with_suffix(".manifest.json"), earlier)
        revision = importer.survey_revision(output, dataset["source"])
        self.assertEqual(revision.parent.parent, output.parent)
        self.assertFalse(revision.parent.exists())
        self.assertEqual(importer.sha256_file(output), manifest["sha256"])

    def test_previous_ward_survey_can_retain_a_face_missing_from_pilot_index(self):
        digest = self.detail["boundary"]["source"]
        survey_json(self.survey / "vector.json", {"sha256": digest, "features": []})
        face = dict(self.old, geometry=mapping(box(245, 0, 255, 10)), kind="PARCEL",
                    state="CORROBORATED", detail=self.detail)
        prior = {"source": digest, "rows": [face]}
        dataset = importer.build(self.cad, self.survey, {}, boundary_clean=True, previous=prior)
        self.assertEqual(dataset["report"]["retainedBaseline"], 1)
        row = dataset["rows"][0]
        self.assertEqual(row["state"], "CORROBORATED")
        self.assertNotIn(self.grid.dxf.handle, row["detail"]["boundary"]["handles"])
        self.assertEqual(self.detail["boundary"]["handles"], [self.grid.dxf.handle])

    def test_previous_context_survives_without_cutting_the_parcel_or_reviving_grid_lines(self):
        digest = self.detail["boundary"]["source"]
        feature = {"id": "previous-context", "kind": "WATER", "state": "CANDIDATE",
                   "geometry": mapping(box(249, -2, 251, 12)),
                   "detail": {"layer": "DIAVAT", "source": digest, "boundaryHandles": ["AB123"]}}
        grid = dict(feature, id="grid", detail=dict(feature["detail"], boundaryHandles=[self.grid.dxf.handle]))
        foreign = dict(feature, id="foreign", detail=dict(feature["detail"], source="other"))
        prior = {"source": digest, "rows": [feature, grid, foreign]}
        dataset = importer.build(self.cad, self.survey, {}, boundary_clean=True, previous=prior)
        self.assertEqual(dataset["report"]["retainedSurveyContext"], {"WATER": 1})
        rows = {row["id"]: row for row in dataset["rows"]}
        self.assertEqual(set(rows), {"previous-context", "test-id"})
        self.assertEqual(rows["previous-context"], feature)
        self.assertTrue(shape(rows["test-id"]["geometry"]).equals(box(245, 0, 255, 10)))

    def test_sheet51_cannot_prove_half_a_parcel_using_the_grid(self):
        path = self.root / "polygon.csv"
        with path.open("w", newline="", encoding="utf-8") as stream:
            writer = csv.writer(stream)
            writer.writerow(("parcel_numbers", "polygon_id", "all_label_handles", "flags", "wkt"))
            writer.writerow(("7", "test", self.label.dxf.handle, "", box(245, 0, 250, 10).wkt))
        result, report = trace_boundaries(self.cad, path, {"7"})
        self.assertEqual(result, {})
        self.assertEqual(report["unmatched_boundaries"], 1)
        self.assertEqual(report["excluded_technical_grid"], 1)
