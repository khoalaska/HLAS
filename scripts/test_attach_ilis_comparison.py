"""Check that iLIS survey results preserve historical parcel data."""

from copy import deepcopy
import unittest

from attach_ilis_comparison import attach_comparisons


class IlisComparisonTest(unittest.TestCase):
    def setUp(self):
        self.parcel = {
            "id": "cad-id",
            "kind": "PARCEL",
            "geometry": {"type": "Polygon", "coordinates": [[[1, 1], [2, 1], [2, 2], [1, 1]]]},
            "detail": {
                "sheet": "51",
                "parcel": "124",
                "fields": [{"code": "REGISTER_CURRENT_LAND_TYPE", "value": "ODT", "cell": "F153"}],
            },
        }
        self.release = {"year": 2014, "mapId": "native", "surveyOnly": True, "rows": [self.parcel]}
        self.source = {"date": "2026-12-14", "archive": "source.zip", "sha256": "a" * 64}
        self.records = [
            {"relation": "BOUNDARY_MATCH", "recordId": "element-1", "xmlEntry": "one.xml", "recordNumber": 1},
            {"relation": "AMBIGUOUS", "recordId": "element-2", "xmlEntry": "two.xml", "recordNumber": 1},
        ]

    def test_preserves_sources_and_retains_multiple_records(self):
        before = deepcopy(self.parcel)
        count = attach_comparisons(self.release, {"cad-id": self.records}, self.source)
        self.assertEqual(count, 1)
        comparison = self.parcel["detail"].pop("ilisComparison")
        self.assertEqual(comparison, {"source": self.source, "status": "SURVEY_ONLY", "records": self.records})
        self.assertEqual(self.parcel, before)

    def test_rejects_results_for_unmatched_ids_before_mutating(self):
        before = deepcopy(self.release)
        with self.assertRaises(ValueError):
            attach_comparisons(self.release, {"cad-id": self.records, "other-id": self.records}, self.source)
        self.assertEqual(self.release, before)

    def test_rejects_other_or_verified_releases(self):
        for change in ({"year": 1997}, {"mapId": "other"}, {"verifiedCrs": True}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                attach_comparisons(self.release | change, {"cad-id": self.records}, self.source)


if __name__ == "__main__":
    unittest.main()
