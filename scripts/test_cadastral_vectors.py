"""Kiểm tra các điều kiện nhận diện nguồn và ranh cần duyệt."""
import unittest

from import_cadastral_2014 import area_label, cad_sheet_frames, mark_context_review, proofed_technical_faces, register_conflicts, register_signature, shared_parcel_lines, strict_signature, trace_boundary, vertices


class CadastralVectorTest(unittest.TestCase):
    def test_match_requires_unique_owner_area_and_land_code(self):
        labels = {"LOAIDAT": [("LUC", "A1")], "DTICH": [("10,50", "A2")],
                  "CHUHO": [("Tên kiểm thử", "A3")]}
        record = {"fields": [
            {"code": "REGISTER_CURRENT_LAND_TYPE", "value": "LUC"},
            {"code": "REGISTER_CURRENT_AREA_M2", "value": "10.5"},
            {"code": "REGISTER_LAND_USER", "value": "Tên kiểm thử"},
        ]}
        self.assertEqual(strict_signature("7", labels), ("7", *register_signature(record)))
        labels["CHUHO"].append(("Tên khác", "A4"))
        self.assertIsNone(strict_signature("7", labels))

    def test_native_area_text_must_be_positive_and_unambiguous(self):
        for raw in ("NaN", "-5", "0", "1.234,50", None):
            with self.subTest(raw=raw):
                self.assertIsNone(area_label(raw))

    def test_cadastral_symbols_preserve_feature_classes(self):
        import json
        from pathlib import Path

        mapping = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_text(encoding="utf-8"))
        rules = mapping["cadRules"]
        self.assertEqual(rules["LEDUONG"]["kind"], "ROAD")
        self.assertEqual(rules["THUYHE"]["kind"], "WATER")
        self.assertEqual(rules["NHA"]["kind"], "BUILDING")
        self.assertEqual(rules["KHUNG"]["kind"], "OTHER")
        self.assertNotIn("RANHGIOI", rules)
        symbols = mapping["symbols"]
        self.assertNotEqual(symbols["PARCEL"]["stroke"], symbols["CANDIDATE"]["stroke"])
        self.assertTrue(symbols["BUILDING"]["dash"])
        self.assertTrue(all(rule["kind"] in symbols and rule["evidence"] for rule in rules.values()))

    def test_sheet_frame_uses_a_unique_original_marker_inside_a_closed_frame(self):
        from shapely.geometry import LineString, Point

        frame = LineString([(0, 0), (4, 0), (4, 3), (0, 3), (0, 0)])
        markers = [("51", Point(2, 2), "M51"), ("52", Point(7, 2), "M52")]
        resolved = cad_sheet_frames([frame], ["F51"], markers)
        self.assertEqual([(number, trace, handle) for number, _, trace, _, handle in resolved],
                         [("51", ["F51"], "M51")])
        self.assertEqual(cad_sheet_frames([frame], ["F51"], markers + [("51", Point(9, 2), "M99")]), [])

    def test_review_override_is_scoped_to_source_layer_and_handle(self):
        rules = {"contextReviewBySource": {"target": ["A1"]}}
        row = {"kind": "ROAD", "detail": {"handle": "A1", "layer": "LEDUONG"}}
        self.assertEqual(mark_context_review([row], "another-source", rules), 0)
        self.assertEqual(mark_context_review([row], "target", rules), 1)
        self.assertEqual(row["kind"], "OTHER")

    def test_owner_disagreement_prevents_automatic_link(self):
        labels = {"LOAIDAT": [("LUC", "A1")], "DTICH": [("10", "A2")],
                  "CHUHO": [("Tên kiểm thử", "A3")]}
        self.assertTrue(register_conflicts(labels, {"fields": [{"code": "REGISTER_LAND_USER", "value": "Tên khác"}]}))
        self.assertFalse(register_conflicts(labels, {"fields": [{"code": "REGISTER_LAND_USER", "value": "Tên kiểm thử"}]}))

    def test_reads_open_and_curved_cad_entities_without_closing_open_curves(self):
        import ezdxf

        model = ezdxf.new().modelspace()
        line = model.add_polyline2d([(0, 0), (2, 0), (2, 1)])
        self.assertEqual(vertices(line), [(0, 0), (2, 0), (2, 1)])
        curve = model.add_lwpolyline([(0, 0, 1), (2, 0, 0)], format="xyb")
        points = vertices(curve)
        self.assertGreater(len(points), 2)
        self.assertNotEqual(points[0], points[-1])

    def test_technical_area_needs_closed_geometry_and_a_unique_supported_label(self):
        from shapely.geometry import LineString, Point, box

        lines = [LineString(segment) for segment in (
            [(0, 0), (5, 0)], [(5, 0), (5, 5)], [(5, 5), (0, 5)], [(0, 5), (0, 0)],
        )]
        handles = ["A", "B", "C", "D"]
        marks = [(Point(2, 2), "Ao", "E")]
        rules = {"technicalLabels": {"ao": "WATER"}}
        frames = {"51": box(-1, -1, 6, 6)}
        rows, report = proofed_technical_faces(lines, handles, marks, rules, "source", frames)
        self.assertEqual(report["WATER"], 1)
        self.assertEqual(rows[0]["state"], "CANDIDATE")
        self.assertEqual(rows[0]["detail"]["boundaryHandles"], handles)
        self.assertEqual(rows[0]["detail"]["labelHandle"], "E")
        self.assertEqual(proofed_technical_faces(lines[:3], handles[:3], marks, rules, "source", frames)[0], [])
        marks.append((Point(3, 3), "g", "F"))
        self.assertEqual(proofed_technical_faces(lines, handles, marks, rules, "source", frames)[0], [])

    def test_trace_keeps_duplicate_handles_and_rejects_the_open_segment(self):
        from shapely import STRtree
        from shapely.geometry import LineString

        first = LineString([(400000, 2314487), (400004, 2314487)])
        duplicate = LineString(list(first.coords)[::-1])
        second = LineString([(400005, 2314487), (400008, 2314487)])
        crossing = LineString([(400002, 2314486), (400002, 2314490)])
        outline = LineString([
            (400000, 2314487), (400004, 2314487), (400005, 2314487), (400008, 2314487),
        ])
        lines = [first, duplicate, second, crossing]
        handles, _, missing = trace_boundary(outline, lines, ["A", "B", "C", "D"], STRtree(lines))
        self.assertEqual(handles, ["A", "B", "C"])
        self.assertEqual(len(missing), 1)
        self.assertEqual(list(missing[0].coords), [(400004, 2314487), (400005, 2314487)])

    def test_shared_bank_only_uses_the_reviewed_cad_segment(self):
        import ezdxf

        doc = ezdxf.new()
        entity = doc.modelspace().add_lwpolyline([(0, 0), (4, 0), (4, 3)], dxfattribs={"layer": "BO"})
        points = vertices(entity)
        proof = {"layer": "BO", "entityType": "LWPOLYLINE", "role": "TV2",
                 "evidence": "Đoạn bờ đã đối chứng", "segments": [[[0, 0], [4, 0]]]}
        self.assertEqual(shared_parcel_lines(entity, points, {}), [])
        edges = shared_parcel_lines(entity, points, {entity.dxf.handle: proof})
        self.assertEqual([list(edge.coords) for edge in edges], [[(0, 0), (4, 0)]])
        with self.assertRaisesRegex(ValueError, "khác tọa độ"):
            shared_parcel_lines(entity, points, {entity.dxf.handle: {**proof, "segments": [[[0, 0], [4, 3]]]}})
        with self.assertRaisesRegex(ValueError, "không khớp"):
            shared_parcel_lines(entity, points, {entity.dxf.handle: {**proof, "role": "GB1"}})

    def test_scan_ring_uses_explicitly_closed_edges(self):
        from digitize_cadastral_1997 import rings
        left = (0, 0)
        right = (1, 0)
        top = (1, 1)
        lower = (0, 1)
        self.assertFalse(rings({(left, right), (right, top), (top, lower)}))
        self.assertEqual(len(rings({(left, right), (right, top), (top, lower), (lower, left)})), 1)


if __name__ == "__main__":
    unittest.main()
