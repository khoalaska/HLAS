"""Kiểm tra ghép theo chứng cứ và bảo toàn định danh vector."""
from pathlib import Path
import tempfile
import unittest

from PIL import Image
import pymupdf

from build_cadastral_1997_mosaic import approved_component, calibrate, graph, raster_tiles, reproject_row, review_calibrations, transform


def point(name, x, y, u, v):
    return {"id": name, "pdf": [x, y], "grid": [u, v]}


def sheet(label, neighbors, offset):
    return {"label": label, "neighbors": neighbors, "scale": 1000,
            "frame": [[0, 0], [100, 0], [100, 100], [0, 100]],
            "fit": [point("A", 10, 10, 10 + offset, 90), point("B", 90, 10, 90 + offset, 90),
                    point("C", 10, 90, 10 + offset, 10)],
            "check": [point("D", 90, 90, 90 + offset, 10), point("E", 50, 50, 50 + offset, 50)]}


REVIEW = {"plotToleranceMm": .3, "gridUnitsPerMetre": 1, "qualityGateApproved": True,
          "toleranceBasis": "Dung sai giả lập dùng riêng cho kiểm thử."}


class HistoricalMosaicTest(unittest.TestCase):
    def test_reports_reciprocal_edges_and_unreviewed_neighbor(self):
        edges, components = graph({"a": sheet("P2", {"E": "P3", "S": "P7"}, 0),
                                   "b": sheet("P3", {"W": "P2"}, 100)})
        self.assertEqual(components, [["a", "b"]])
        self.assertEqual([row["state"] for row in edges],
                         ["RECIPROCAL", "MISSING_OR_UNREVIEWED", "RECIPROCAL"])

    def test_reports_inconsistent_direction_and_different_scale(self):
        right = sheet("P3", {"W": "P2", "N": "P4"}, 100)
        north = sheet("P4", {"E": "P3"}, 100)
        right["scale"] = north["scale"] = 2000
        edges, components = graph({"a": sheet("P2", {"E": "P3"}, 0), "b": right, "c": north})
        self.assertEqual(components, [["a"], ["b"], ["c"]])
        self.assertEqual({row["state"] for row in edges}, {"DIFFERENT_SCALE", "CONFLICT"})

    def test_keeps_partially_read_reverse_separate_from_contradictory_edge(self):
        left = sheet("P2", {"E": "P3"}, 0)
        right = sheet("P3", {}, 100)
        edges, components = graph({"a": left, "b": right})
        self.assertEqual(edges[0]["state"], "REVERSE_UNREAD")
        self.assertEqual(components, [["a"], ["b"]])

    def test_similarity_preserves_local_units(self):
        result = calibrate(sheet("P2", {"E": "P3"}, 700), REVIEW)
        self.assertEqual(result["model"], "similarity")
        self.assertEqual(result["state"], "GRID_CHECKED")
        self.assertEqual(transform(result["matrix"], (8, 2)), (708, 98))

    def test_rejects_self_crossing_frame(self):
        spec = sheet("P2", {}, 0)
        spec["frame"] = [[0, 0], [100, 100], [0, 100], [100, 0]]
        with self.assertRaises(ValueError):
            calibrate(spec, REVIEW)

    def test_successful_residual_does_not_approve_threshold_by_itself(self):
        result = calibrate(sheet("P2", {}, 0), {**REVIEW, "qualityGateApproved": False})
        self.assertEqual(result["state"], "TOLERANCE_NOT_APPROVED")

    def test_tile_matches_vector_inside_frame_and_excludes_margins(self):
        spec = sheet("P2", {}, 0)
        spec["frame"] = [[10, 10], [90, 10], [90, 90], [10, 90]]
        fit = calibrate(spec, REVIEW)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with pymupdf.open() as document:
                page = document.new_page(width=100, height=100)
                page.draw_rect(pymupdf.Rect(1, 1, 99, 99), color=None, fill=(0, 0, 0))
                document.save(root / "P2.pdf")
            release = raster_tiles(root, root, {"p2": {"files": ["P2.pdf"], "size": [100, 100]}},
                                   {"p2": spec}, {"p2": fit}, ["p2"])
            self.assertEqual(release["extent"], (10, 10, 90, 90))
            with Image.open(root / "tiles/1/0/0.png") as tile:
                self.assertEqual(tile.getpixel((20, 20)), (0, 0, 0, 255))
                self.assertEqual(tile.getpixel((50, 50))[3], 0)

    def test_invalid_sheet_does_not_block_measurement_of_another_sheet(self):
        invalid = sheet("P3", {}, 100)
        invalid["check"] = []
        good = sheet("P2", {}, 0)
        result = review_calibrations({"bad": invalid, "good": good}, REVIEW)
        self.assertEqual(result["bad"]["state"], "REVIEW")
        self.assertEqual(result["good"]["state"], "GRID_CHECKED")

    def test_affine_uses_independent_points_for_anisotropic_scan(self):
        data = sheet("P2", {}, 0)
        for control in data["fit"] + data["check"]:
            control["grid"][0] *= 1.1
        result = calibrate(data, REVIEW)
        self.assertEqual(result["model"], "affine")
        self.assertEqual(result["state"], "GRID_CHECKED")
        self.assertAlmostEqual(result["check"]["max"], 0)

    def test_detects_conflicting_printed_grid_label(self):
        data = sheet("P3", {"W": "P2"}, 300)
        data["check"][0]["grid"][0] -= 100
        result = calibrate(data, REVIEW)
        self.assertEqual(result["state"], "EXCEEDS_TOLERANCE")
        self.assertAlmostEqual(result["check"]["max"], 100)

    def test_joins_only_after_independent_seam_is_checked(self):
        data = {"a": sheet("P2", {"E": "P3"}, 0), "b": sheet("P3", {"W": "P2"}, 100)}
        sources = {"a": {"size": [100, 100]}, "b": {"size": [100, 100]}}
        fits = {name: calibrate(spec, REVIEW) for name, spec in data.items()}
        edges, _ = graph(data)
        bundle = {"include": ["a", "b"], "seams": [
            {"from": "a", "to": "b", "visualObservation": "Hai dấu lưới độc lập trùng mép.",
             "checks": [{"fromPdf": [100, 23], "toPdf": [0, 23]}, {"fromPdf": [100, 70], "toPdf": [0, 70]}]}]}
        found, seams = approved_component(bundle, sources, data, fits, edges)
        self.assertEqual(found, ["a", "b"])
        self.assertEqual(seams[0]["state"], "SEAM_CHECKED")
        bundle["seams"][0]["checks"][0]["toPdf"] = [0, 30]
        found, seams = approved_component(bundle, sources, data, fits, edges)
        self.assertEqual(found, [])
        self.assertEqual(seams[0]["state"], "SEAM_NOT_VERIFIED")

    def test_one_unchecked_cluster_does_not_block_a_separate_verified_cluster(self):
        data = {"a": sheet("A", {"E": "B"}, 0), "b": sheet("B", {"W": "A"}, 100),
                "c": sheet("C", {"E": "D"}, 500), "d": sheet("D", {"W": "C"}, 600)}
        sources = {name: {"size": [100, 100]} for name in data}
        fits = {name: calibrate(data[name], REVIEW) for name in ("a", "b")}
        edges, _ = graph(data)
        bundle = {"include": list(data), "seams": [
            {"from": "a", "to": "b", "visualObservation": "Hai váº¡ch nguá»“n cÃ¹ng mÃ©p.",
             "checks": [{"fromPdf": [100, 23], "toPdf": [0, 23]}, {"fromPdf": [100, 70], "toPdf": [0, 70]}]}]}
        included, measured = approved_component(bundle, sources, data, fits, edges)
        self.assertEqual(included, ["a", "b"])
        self.assertEqual({edge["state"] for edge in measured}, {"SEAM_CHECKED", "MISSING_CALIBRATION"})

    def test_rejects_reused_control_and_unchecked_edges_in_closed_cycle(self):
        data = {"a": sheet("A", {"E": "B", "NE": "C"}, 0), "b": sheet("B", {"W": "A", "N": "C"}, 100),
                "c": sheet("C", {"S": "B", "SW": "A"}, 100)}
        for item in data["c"]["fit"] + data["c"]["check"]:
            item["grid"][1] += 100
        sources = {name: {"size": [100, 100]} for name in data}
        fits = {name: calibrate(spec, REVIEW) for name, spec in data.items()}
        edges, _ = graph(data)
        bundle = {"include": ["a", "b", "c"], "seams": [
            {"from": "a", "to": "b", "visualObservation": "Mép đông.",
             "checks": [{"fromPdf": [100, 20], "toPdf": [0, 20]}, {"fromPdf": [100, 30], "toPdf": [0, 30]}]},
            {"from": "b", "to": "c", "visualObservation": "Mép bắc.",
             "checks": [{"fromPdf": [20, 0], "toPdf": [20, 100]}, {"fromPdf": [30, 0], "toPdf": [30, 100]}]},
            {"from": "a", "to": "c", "visualObservation": "Góc đông bắc.",
             "checks": [{"fromPdf": [100, 0], "toPdf": [0, 100]}, {"fromPdf": [10, 10], "toPdf": [0, 90]}]}]}
        included, measured = approved_component(bundle, sources, data, fits, edges)
        self.assertEqual(included, [])
        self.assertEqual(sum(item["state"] == "SEAM_CHECKED" for item in measured), 2)

    def test_reprojects_existing_geometries_without_replacing_evidence(self):
        data = {"id": "original", "kind": "PARCEL", "state": "CANDIDATE",
                "geometry": {"type": "Polygon", "coordinates": [[[20, 40], [40, 40], [40, 60], [20, 40]]]},
                "detail": {"parcel": "4", "fields": [{"page": 28, "bbox": [.2, .3, .4, .5]}],
                           "scan": {"id": "pdf-digest", "page": 1, "width": 200, "height": 200}}}
        result = reproject_row(data, calibrate(sheet("P3", {}, 100), REVIEW), (100, 100))
        self.assertEqual(result["id"], data["id"])
        self.assertEqual(result["state"], data["state"])
        self.assertEqual(result["detail"]["fields"], data["detail"]["fields"])
        self.assertEqual(result["geometry"]["coordinates"][0][0], (110, 20))


if __name__ == "__main__":
    unittest.main()
