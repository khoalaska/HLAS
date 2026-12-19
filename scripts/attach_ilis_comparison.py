"""Attach surveyed iLIS references to a new 2014 release without modifying parcel data."""

import argparse
import hashlib
import json
import sqlite3
from collections import defaultdict
from contextlib import closing
from pathlib import Path


RELATIONS = {
    "BOUNDARY_MATCH", "BOUNDARY_DIFFERS", "AMBIGUOUS", "POSSIBLE_SPLIT",
    "POSSIBLE_MERGE", "NO_SPATIAL_MATCH",
}


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def read_comparisons(path: Path) -> dict[str, list[dict]]:
    comparisons = defaultdict(list)
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as database:
        rows = database.execute("""
            SELECT cad_id, classification, ilis_id, ilis_xml_entry, ilis_xml_record
            FROM ilis_links
            WHERE crs_verified = 0
            ORDER BY cad_id, classification, ilis_id, ilis_xml_entry, ilis_xml_record, fid
        """)
        for cad_id, relation, ilis_id, entry, record in rows:
            if relation not in RELATIONS or not cad_id or not entry or not record:
                raise ValueError("Kết quả đối chiếu thiếu định danh hoặc locator hợp lệ.")
            comparisons[cad_id].append({
                "relation": relation,
                "recordId": ilis_id,
                "xmlEntry": entry,
                "recordNumber": record,
            })
    return dict(comparisons)


def attach_comparisons(release: dict, comparisons: dict[str, list[dict]], source: dict) -> int:
    if release.get("year") != 2014 or release.get("mapId") != "native" or not release.get("surveyOnly") or release.get("verifiedCrs"):
        raise ValueError("Cần bản phát hành địa chính 2014 ở chế độ khảo sát.")
    parcels = {row["id"]: row for row in release["rows"] if row["kind"] == "PARCEL"}
    if not comparisons or not comparisons.keys() <= parcels.keys():
        raise ValueError("Kết quả iLIS không khớp định danh bản phát hành.")
    for cad_id, entries in comparisons.items():
        parcels[cad_id]["detail"]["ilisComparison"] = {
            "source": source, "status": "SURVEY_ONLY", "records": entries,
        }
    return len(comparisons)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--survey", type=Path, required=True)
    parser.add_argument("--ilis-export", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    release_manifest = read_json(args.release.parent / "release-manifest.json")
    survey_manifest = read_json(args.survey.parent / "manifest.json")
    release_hash = sha256(args.release)
    survey_hash = sha256(args.survey)
    if (release_manifest["state"] != "SURVEY_ONLY" or release_manifest["artifact"] != args.release.name
            or release_manifest["sha256"] != release_hash
            or release_manifest["sourceSurveySha256"] != survey_hash
            or survey_manifest["outputs"].get(args.survey.name) != survey_hash):
        parser.error("Manifest không khớp với gói CAD và kết quả khảo sát iLIS.")
    release = read_json(args.release)
    if release["source"] != release_manifest["cadSha256"] or release["source"] != survey_manifest["cad_sha256"]:
        parser.error("Gói phát hành và khảo sát dùng hai nguồn CAD khác nhau.")
    export_manifest = read_json(args.survey.parent.parent / "to51" / "manifest.json")
    export_hash = sha256(args.ilis_export)
    if (export_manifest["ilis_vintage"] != survey_manifest["ilis_vintage"]
            or export_manifest["outputs"]["ilis-reference.gpkg"] != survey_manifest["ilis_reference_sha256"]
            or not any(item["file"] == args.ilis_export.name and item["sha256"] == export_hash
                       for item in export_manifest["sources"])):
        parser.error("Gói GML không khớp nguồn iLIS đã khảo sát.")
    source = {"date": survey_manifest["ilis_vintage"], "archive": args.ilis_export.name, "sha256": export_hash}
    comparisons = read_comparisons(args.survey)
    count = attach_comparisons(release, comparisons, source)
    release["datasetVersion"] += "-ilis-reference-v1"
    output_manifest = args.output.with_suffix(".manifest.json")
    if args.output.exists() or output_manifest.exists():
        parser.error("Chọn đường dẫn mới cho gói dẫn xuất và manifest.")
    try:
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(release, stream, ensure_ascii=False, separators=(",", ":"))
        with output_manifest.open("x", encoding="utf-8") as stream:
            json.dump({
                "artifact": args.output.name,
                "state": "SURVEY_ONLY",
                "datasetVersion": release["datasetVersion"],
                "sha256": sha256(args.output),
                "cadSha256": release["source"],
                "sourceSurveySha256": survey_hash,
                "rollbackArtifact": args.release.name,
                "rollbackSha256": release_hash,
                "parcelsWithComparison": count,
                "comparisons": sum(len(entries) for entries in comparisons.values()),
            }, stream, ensure_ascii=False, indent=2)
    except OSError as error:
        parser.error(f"Không ghi được gói dẫn xuất: {error}")
    print(json.dumps({"parcelsWithComparison": count, "comparisons": sum(map(len, comparisons.values()))}))


if __name__ == "__main__":
    main()
