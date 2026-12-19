"""Kiểm tra các điều kiện nhận diện nguồn và ranh cần duyệt."""
import unittest

from import_cadastral_2014 import area_label, cad_sheet_frames, mark_context_review, parcel_owner_search, proofed_technical_faces, register_conflicts, register_signature, shared_parcel_lines, strict_signature, trace_boundary, vertices


class CleanSurveyEvidenceTest(unittest.TestCase):
    def test_repeated_sheet_markers_require_one_distinct_enclosed_frame(self):
        from shapely.geometry import LineString, Point

        first = LineString([(0, 0), (4, 0), (4, 3), (0, 3), (0, 0)])
        second = LineString([(4, 0), (8, 0), (8, 3), (4, 3), (4, 0)])
        labels = [("40", Point(1, 1), "M1"), ("40", Point(2, 1), "M2"), ("40", Point(7, 2), "M3")]
        resolved = cad_sheet_frames([first], ["A"], labels, local_markers=True)
        self.assertEqual([(entry[0], entry[4]) for entry in resolved], [("40", "M1")])
        self.assertEqual(cad_sheet_frames([first, second], ["A", "B"], labels, local_markers=True), [])
        conflicting = labels + [("78", Point(2, 2), "M4")]
        self.assertEqual(cad_sheet_frames([first], ["A"], conflicting, local_markers=True), [])
        self.assertEqual(cad_sheet_frames([first], ["A"], [("40", Point(4, 2), "M5")], local_markers=True), [])

    def test_rgp_frame_has_priority_over_a_grid_cut(self):
        from shapely import STRtree
        from shapely.geometry import LineString, Point, box
        from import_cadastral_2014 import resolve_sheet_frames

        frame = LineString([(0, 0), (500, 0), (500, 250), (0, 250), (0, 0)])
        grid = [LineString([(250, 0), (250, 250)]), LineString([(500, 0), (750, 0), (750, 250), (500, 250)])]
        markers = [("49", Point(100, 50), "M1"), ("50", Point(650, 50), "M2")]
        frames = resolve_sheet_frames([frame], ["R"], markers, grid, ["G1", "G2"])
        self.assertEqual({entry[0] for entry in frames}, {"49", "50"})
        self.assertTrue(frames[0][1].equals(box(0, 0, 500, 250)))
        self.assertEqual(frames[0][2], ["R"])
        index = STRtree([entry[1] for entry in frames])
        self.assertEqual(len(index.query(box(490, 20, 510, 30), predicate="covered_by")), 0)
        self.assertEqual(len(index.query(box(240, 20, 260, 30), predicate="covered_by")), 1)

    def test_cad_owner_identity_preserves_diacritics_and_all_source_handles(self):
        from import_cadastral_2014 import parcel_attributes

        labels = {"LOAIDAT": [("ONT+CLN", "D")], "DTICH": [("12.30", "E"), ("12,3", "F")],
                  "CHUHO": [("Hộ thử Hà", "B"), ("HỘ  THỬ HÀ", "A")]}
        fields, conflicts = parcel_attributes(labels, "test", True)
        self.assertFalse(conflicts)
        self.assertEqual({field["code"] for field in fields}, {"CAD_LAND_TYPE", "CAD_RECORDED_AREA", "CAD_LAND_USER"})
        self.assertEqual(next(f["handles"] for f in fields if f["code"] == "CAD_LAND_USER"), ["A", "B"])
        self.assertIsNotNone(strict_signature("12", labels))
        record = {"fields": [{"code": "REGISTER_LAND_USER", "value": "Hộ thử Hạ"}]}
        self.assertTrue(register_conflicts(labels, record))
        labels["CHUHO"].append(("Hộ thử Hạ", "C"))
        fields, conflicts = parcel_attributes(labels, "test", True)
        self.assertEqual(conflicts, {"CHUHO": ["A", "B", "C"]})
        self.assertNotIn("CAD_LAND_USER", {f["code"] for f in fields})
        self.assertIsNone(strict_signature("12", labels))

    def test_owner_encoding_uses_the_actual_font_and_preserves_unicode(self):
        import ezdxf
        from import_cadastral_2014 import cad_labels

        doc = ezdxf.new()
        style = doc.styles.add("KIEUNHA", font="")
        style.set_extended_font_data(".VnArial Narrow")
        attrs = {"layer": "CHUHO", "style": "KIEUNHA"}
        label = doc.modelspace().add_text("§Êt thö", dxfattribs=attrs)
        self.assertEqual(next(cad_labels(label))[1], "Đất thử")
        label.dxf.text = "Đất thử"
        self.assertEqual(next(cad_labels(label))[1], "Đất thử")
        style.set_extended_font_data("Arial")
        label.dxf.text = "§Êt thö"
        self.assertEqual(next(cad_labels(label))[1], "§Êt thö")

    def test_sheet_conflict_keeps_source_handles_out_of_the_lookup_key(self):
        from import_cadastral_2014 import flag_duplicate_sheet_claims

        conflict = {"sheet": "49", "parcel": "3", "boundary": {"sheetHandles": ["A1"]},
                    "reviewReasons": ["REGISTER_CONFLICT"]}
        book = {"sheet": "49", "parcel": "3", "reviewReasons": ["SHEET_NOT_CORROBORATED"]}
        rows = {"one": {"state": "CANDIDATE", "geometry": {}, "detail": conflict},
                "two": {"state": "CANDIDATE", "geometry": {}, "detail": book}}
        self.assertEqual(flag_duplicate_sheet_claims(rows), 1)
        self.assertIsNone(conflict["sheet"])
        self.assertEqual(conflict["sheetCandidate"], "49")
        self.assertEqual(conflict["boundary"]["sheetHandles"], ["A1"])
        self.assertEqual(book["sheet"], "49")

    def test_area_mtext_and_owner_attribute_keep_cad_placement(self):
        import ezdxf
        from import_cadastral_2014 import cad_labels

        doc = ezdxf.new()
        doc.blocks.new("TEST")
        model = doc.modelspace()
        area = model.add_mtext("10.5", dxfattribs={"layer": "DT", "insert": (2, 3)})
        ref = model.add_blockref("TEST", (1, 1))
        owner = ref.add_attrib("CHUHO", "Test Owner", insert=(4, 5), dxfattribs={"layer": "0"})
        labels = [*cad_labels(area), *cad_labels(ref)]
        self.assertEqual([(layer, value, point.x, point.y, handle) for layer, value, point, handle in labels], [
            ("DTICH", "10.5", 2, 3, area.dxf.handle), ("CHUHO", "Test Owner", 4, 5, owner.dxf.handle)])
        self.assertEqual(list(cad_labels(area, extended=False)), [])

    def test_previous_face_cannot_hide_a_real_split_or_be_counted_twice(self):
        from shapely.geometry import box, mapping
        from import_cadastral_2014 import retained_faces

        full = box(0, 0, 10, 10)
        row = {"geometry": mapping(full)}
        self.assertEqual(retained_faces({"old": row}, [full]), {0: "old"})
        self.assertEqual(retained_faces({"old": row}, [box(0, 0, 5, 10), box(5, 0, 10, 10)]), {})
        self.assertEqual(retained_faces({"a": row, "b": row}, [full]), {})

    def test_lookup_rejects_ambiguous_cad_evidence(self):
        source = "a" * 64
        fields = [{"code": "CAD_LAND_USER", "source": source, "handle": "AA", "value": "Test Owner"}]
        boundary = {"source": source, "handles": ["10"], "labels": ["11"], "attributeHandles": ["AA"]}
        for reason in ("AMBIGUOUS_CAD_ATTRIBUTES", "CROSSES_SHEET_FRAME", "UNRESOLVED_WIDE_LINE", "AMBIGUOUS_WORKBOOK_KEY"):
            detail = {"fields": fields, "boundary": boundary, "reviewReasons": [reason]}
            self.assertEqual(parcel_owner_search(detail, include_cad=True), "")


class CadastralVectorTest(unittest.TestCase):
    def test_cad_owner_search_needs_a_unique_label_from_the_parcel_boundary_source(self):
        source = "a" * 64
        owner = {"code": "CAD_LAND_USER", "value": "Mai Văn An", "source": source, "handle": "2A"}
        detail = {"fields": [owner], "boundary": {"source": source, "handles": ["1A"], "labels": ["1B"]}}
        self.assertEqual(parcel_owner_search(detail, include_cad=True), "mai van an")
        self.assertEqual(parcel_owner_search(detail), "")
        incomplete = dict(detail, reviewReasons=["PARTIAL_BOUNDARY_TRACE"])
        self.assertEqual(parcel_owner_search(incomplete, include_cad=True), "")
        ambiguous = dict(detail, fields=[owner, dict(owner, handle="2B")])
        self.assertEqual(parcel_owner_search(ambiguous, include_cad=True), "")
        with_book = dict(detail, fields=[owner, {"code": "REGISTER_LAND_USER", "value": "Trần Minh Hà"}])
        self.assertEqual(parcel_owner_search(with_book, include_cad=True), "tran minh ha")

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
