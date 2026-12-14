"""Đối chiếu thửa tờ 51 với sổ gốc và giữ nguyên tọa độ vector đã nghiệm thu."""
import argparse
from collections import Counter
from decimal import Decimal
from hashlib import file_digest
import json
from pathlib import Path
import re
import unicodedata

from import_sheet51 import UNICODE_REGISTER_FONTS, read_register, survey_json
from import_cadastral_2014 import sha256_file


def check(store, survey, workbook, cad):
    import xlrd

    source = json.loads((store / "cadastral-2014.json").read_text(encoding="utf-8"))
    base = json.loads((survey / "vector.json").read_text(encoding="utf-8"))
    with cad.open("rb") as stream:
        cad_digest = file_digest(stream, "sha256").hexdigest()
    with workbook.open("rb") as stream:
        xls_digest = file_digest(stream, "sha256").hexdigest()
    if source["source"] != cad_digest or base["sha256"] != cad_digest:
        raise ValueError("CAD gốc khác nguồn đã nghiệm thu.")
    old = {item["id"]: item["geometry"] for item in base["features"]}
    parcels, _ = read_register(workbook, "Sheet1", None, "51")
    register = {row["number"]: {field["key"]: field for field in row["fields"]} for row in parcels}
    book = xlrd.open_workbook(workbook, formatting_info=True)
    page = book.sheet_by_name("Sheet1")
    counts = Counter()
    for row in source["rows"]:
        if row["state"] != "CORROBORATED" or row["detail"].get("sheet") != "51":
            continue
        detail = row["detail"]
        expected = register[detail["parcel"]]
        by_code = {field["code"]: field for field in detail["fields"]}
        bound = detail["boundary"]
        if old.get(row["id"]) != row["geometry"] or bound["source"] != cad_digest or not bound["handles"] or not bound["labels"]:
            raise ValueError("Hình học hoặc locator khác bản đã nghiệm thu.")
        if any(by_code.get(code, {}).get("source") != xls_digest
               or by_code[code]["cell"] != record["cell"] or by_code[code]["value"] != record["value"]
               for code, record in expected.items()):
            raise ValueError("Thuộc tính không khớp sổ mục kê.")
        area = expected["REGISTER_CURRENT_AREA_M2"]
        index = int(area["cell"][1:]) - 1
        for column, code, label in (
            (7, "REGISTER_DOCUMENT_LAND_TYPE", "Mã loại đất theo giấy tờ"),
            (8, "REGISTER_NOTE", "Ghi chú sổ mục kê"),
        ):
            if code in by_code or page.ncols <= column:
                continue
            cell = page.cell(index, column)
            if cell.ctype != xlrd.XL_CELL_TEXT:
                continue
            value = unicodedata.normalize("NFC", cell.value.strip())
            if column == 7:
                if not re.fullmatch(r"[A-Z0-9]{1,15}(?:\+[A-Z0-9]{1,15})+", value):
                    continue
            else:
                xf = book.xf_list[page.cell_xf_index(index, column)]
                if (not value or len(value) > 600 or book.font_list[xf.font_index].name.casefold() not in UNICODE_REGISTER_FONTS
                        or any(unicodedata.category(character).startswith("C") for character in value)):
                    continue
            value_field = {"code": code, "label": label, "value": value, "raw": cell.value, "unit": None,
                           "source": xls_digest, "worksheet": page.name, "cell": chr(65 + column) + str(index + 1)}
            detail["fields"].append(value_field)
            by_code[code] = value_field
        counts["verified"] += 1
        counts["fields"] += len(by_code)
        counts["owner"] += "REGISTER_LAND_USER" in by_code
        if detail["parcel"] == "124" and (
                by_code["REGISTER_CURRENT_LAND_TYPE"]["value"] != "ODT"
                or by_code["REGISTER_DOCUMENT_LAND_TYPE"]["value"] != "ODT+CLN"
                or Decimal(by_code["REGISTER_DOCUMENT_AREA_M2"]["value"]) != 600):
            raise ValueError("Excel thửa 124 không khớp bộ đối chứng.")
        if detail["parcel"] == "27" and by_code["REGISTER_CURRENT_LAND_TYPE"]["value"] != "DSH":
            raise ValueError("Excel thửa 27 không khớp bộ đối chứng.")
    if counts["verified"] != 99:
        raise ValueError("Thiếu thửa tờ 51 trong bộ đã đối chứng.")
    return source, counts


def write_review_layers(output, layers):
    import subprocess
    import tempfile

    package = output / "kiem-dinh.gpkg"
    with tempfile.TemporaryDirectory(dir=output) as directory:
        for name, features in layers.items():
            if not features:
                continue
            source = Path(directory) / (name + ".geojson")
            survey_json(source, {"type": "FeatureCollection", "features": features})
            command = ["ogr2ogr", "-f", "GPKG", "-a_srs", "NONE", "-nln", name]
            if package.exists():
                command.append("-update")
            subprocess.run([*command, str(package), str(source)], check=True)


def geometry_review(cad, baseline, context, output, sheets):
    from collections import defaultdict
    import ezdxf
    from shapely import STRtree, polygonize_full, unary_union
    from shapely.geometry import LineString, MultiLineString, Point, Polygon, mapping, shape
    from import_cadastral_2014 import (cad_sheet_frames, cad_text, mark_context_review, normalized, placement,
                                       shared_parcel_lines, trace_boundary, vertices)
    from import_sheet51 import stable_id

    digest = sha256_file(cad)
    for source in (baseline, context):
        manifest = json.loads(source.with_suffix(".manifest.json").read_bytes())
        if sha256_file(source) != manifest.get("sha256") or manifest.get("cadSha256") != digest:
            raise ValueError("Dữ liệu dẫn xuất không còn khớp manifest.")
    original = json.loads(baseline.read_bytes())
    candidate = json.loads(context.read_bytes())
    if (original["source"], candidate["source"], candidate["datasetVersion"]) != (digest, digest, "map02-context-v1"):
        raise ValueError("Nguồn của gói kiểm định khác DXF gốc.")
    if output.exists():
        raise FileExistsError(output)
    document = ezdxf.readfile(cad)
    layers = defaultdict(list)
    rules = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_bytes())
    frames = {}
    counts = defaultdict(Counter)
    shared_edges = rules.get("verifiedSharedParcelEdges", {}).get(digest, {})
    water_labels = set(rules["semanticRules"]["WATER_NAME"]["recognition"]["normalizedLabels"])
    road_label = re.compile(rules["semanticRules"]["ROAD_SURFACE_NOTE"]["recognition"]["normalizedPattern"])
    annotations = []
    talus = defaultdict(list)

    def feature(review_layer, geometry, **properties):
        if not geometry.is_empty:
            layers[review_layer].append({"type": "Feature", "geometry": mapping(geometry), "properties": properties})

    for number in sheets:
        review = original["report"]["deepReview"][number]
        marker = document.entitydb[review["sheetLabelHandle"]]
        if marker.dxf.layer.upper() != "MANH" or marker.plain_text().strip() != number:
            raise ValueError("Nhãn MANH không khớp số tờ trong bản gốc.")
        center = placement(marker)
        handles = review["sourceSheetHandles"]
        frame_lines = []
        for handle in handles:
            entity = document.entitydb[handle]
            if entity.dxf.layer.upper() != "RGP":
                raise ValueError("Khung tờ không thuộc lớp RGP.")
            frame_lines.append(LineString(vertices(entity)))
        candidates = cad_sheet_frames(frame_lines, handles, [(number, Point(center.x, center.y), marker.dxf.handle)])
        if len(candidates) != 1:
            raise ValueError("Không xác định được khung RGP duy nhất của tờ " + number)
        _, frame, proof, point, label = candidates[0]
        frames[number] = frame
        feature("khung_to_goc", frame.boundary, sheet=number, handles=",".join(proof), labelHandle=label)
        feature("nhan_to_goc", point, sheet=number, handle=label)
    focus = unary_union(list(frames.values()))
    linework, source_handles, technical, technical_handles, labels, object_labels = [], [], [], [], [], []
    for entity in document.modelspace():
        layer = entity.dxf.layer.upper()
        kind = entity.dxftype()
        handle = entity.dxf.handle
        if kind in ("TEXT", "MTEXT") and layer in ("SOTHUA", "LOAINHA", "CHAT-LIEU", "THUYHE"):
            anchor = placement(entity) if kind == "TEXT" else entity.dxf.insert
            point = Point(anchor.x, anchor.y)
            if not focus.covers(point):
                continue
            text = cad_text(entity.plain_text(), entity.dxf.style).strip()
            keyword = normalized(text)
            if layer == "LOAINHA":
                object_labels.append((handle, text, point))
            if layer in ("LOAINHA", "THUYHE") and keyword in water_labels:
                annotations.append(("WATER", "WATER_NAME", layer, handle, text, point))
            elif layer == "CHAT-LIEU" and road_label.fullmatch(keyword):
                annotations.append(("ROAD", "ROAD_SURFACE_NOTE", layer, handle, text, point))
            if layer == "SOTHUA" and re.fullmatch(r"[0-9]{1,9}", text) and int(text):
                labels.append((handle, str(int(text)), point))
            continue
        if kind == "INSERT":
            anchor = Point(entity.dxf.insert.x, entity.dxf.insert.y)
            if focus.covers(anchor):
                tags = ",".join(sorted({attribute.dxf.tag for attribute in entity.attribs}))
                feature("ky_hieu_cad_goc", anchor, handle=handle, layer=layer, block=entity.dxf.name,
                        attributeTags=tags)
            continue
        if kind == "DIMENSION":
            anchor = Point(entity.dxf.defpoint.x, entity.dxf.defpoint.y)
            if focus.covers(anchor):
                feature("kich_thuoc_cad_kiem_tra", anchor, layer=layer, handle=handle)
            continue
        known_layer = layer in ("NOI", "DIAVAT", "LEDUONG", "MEPNHUA", "THUYHE", "KHU", "KC", "TALY", "RGP")
        if not known_layer and handle not in shared_edges:
            continue
        points = vertices(entity)
        if handle in shared_edges:
            for edge in shared_parcel_lines(entity, points, shared_edges):
                if focus.intersects(edge):
                    for number, frame in frames.items():
                        if frame.intersects(edge):
                            counts[number]["reviewedSharedEdges"] += 1
                    linework.append(edge)
                    source_handles.append(handle)
                    feature("ranh_dung_chung", edge, layer=layer, handle=handle, role=shared_edges[handle]["role"])
        if not points:
            continue
        line = LineString(points)
        if not focus.intersects(line):
            continue
        layer_style = document.layers.get(entity.dxf.layer)
        color = entity.dxf.get("color", 256)
        linetype = entity.dxf.get("linetype", "BYLAYER")
        lineweight = entity.dxf.get("lineweight", -1)
        feature("net_cad_goc", line, handle=handle, layer=layer, entity=kind,
                color=color, effectiveColor=layer_style.color if color == 256 else color,
                trueColor=entity.dxf.get("true_color"),
                linetype=linetype, effectiveLinetype=layer_style.dxf.linetype if linetype.upper() == "BYLAYER" else linetype,
                lineweight=lineweight, effectiveLineweight=layer_style.dxf.lineweight if lineweight == -1 else lineweight)
        if layer == "TALY":
            feature("taluy_kiem_tra", line, layer=layer, handle=handle)
            if kind == "LINE" and min(abs(line.length - .5), abs(line.length - 1)) < 1e-5:
                center = line.interpolate(.5, normalized=True)
                cell = (int(center.x // 32), int(center.y // 32))
                talus[cell].append((handle, line))
        if layer == "NOI":
            linework.append(line)
            source_handles.append(handle)
        elif layer == "DIAVAT":
            technical.append(line)
            technical_handles.append(handle)
    line_index = STRtree(linework)
    label_index = STRtree([label[2] for label in labels])
    technical_index = STRtree(technical)
    object_label_index = STRtree([label[2] for label in object_labels])
    faces, cuts, dangles, invalid = polygonize_full([unary_union(linework)])
    face_index = STRtree(faces.geoms)
    by_sheet = defaultdict(list)
    register_review = []
    for number, frame in frames.items():
        summary = counts[number]
        summary.setdefault("reviewedSharedEdges", 0)
        source_ids = line_index.query(frame, predicate="intersects")
        summary["sourceBoundaries"] = len(source_ids)
        summary["duplicateBoundaries"] = len(source_ids) - len({linework[i].normalize().wkb for i in source_ids})
        summary["sourceLabels"] = len(label_index.query(frame, predicate="covers"))
        for category, geometries in (("doan_cat", cuts.geoms), ("doan_treo", dangles.geoms), ("vong_loi", invalid.geoms)):
            for geometry in geometries:
                if not frame.intersects(geometry):
                    continue
                trace, _, missing = trace_boundary(geometry, linework, source_handles, line_index)
                feature("ranh_chua_dong", geometry, sheet=number, status=category, handles=",".join(trace))
                summary[category] += 1
                for gap in missing:
                    feature("net_thieu_truy_vet", gap, sheet=number, status=category)
        for face in faces.geoms:
            face_labels = label_index.query(face, predicate="contains")
            if not frame.covers(face.representative_point()) and not any(
                    frame.covers(labels[i][2]) for i in face_labels):
                continue
            summary["closedFaces"] += 1
            status = "SINGLE_LABEL" if len(face_labels) == 1 else "NO_LABEL" if not len(face_labels) else "MULTIPLE_LABELS"
            if not frame.covers(face):
                summary["crossesSheet"] += 1
            summary[status] += 1
            trace, _, missing = trace_boundary(face.boundary, linework, source_handles, line_index)
            for gap in missing:
                feature("net_thieu_truy_vet", gap, sheet=number, status=status)
            feature("ranh_dung_lai", face.boundary, sheet=number, status=status, crossesSheet=not frame.covers(face),
                    labels=",".join(labels[i][1] for i in face_labels), handles=",".join(trace),
                    labelHandles=",".join(labels[i][0] for i in face_labels))
            if len(face_labels) == 1:
                by_sheet[number].append((labels[face_labels[0]][1], face, trace, missing))
            elif len(face_labels) > 1:
                for label in face_labels:
                    handle, parcel, point = labels[label]
                    feature("nhan_chua_ghep", point, sheet=number, parcel=parcel, handle=handle, status=status)
        for index in label_index.query(frame, predicate="covers"):
            handle, parcel, point = labels[index]
            if not len(face_index.query(point, predicate="within")):
                summary["labelWithoutFace"] += 1
                feature("nhan_chua_ghep", point, sheet=number, parcel=parcel, handle=handle, status="NO_FACE")

    for row in original["rows"]:
        detail = row["detail"]
        number = detail.get("sheet")
        if row["kind"] != "PARCEL" or number not in frames:
            continue
        summary = counts[number]
        has_register = any(field.get("worksheet") and field.get("cell") for field in detail["fields"])
        if row["geometry"] is None:
            summary["registerWithoutGeometry"] += 1
            count = sum(parcel == detail["parcel"] for parcel, _, _, _ in by_sheet[number])
            summary["registerWithoutGeometry_withSingleLabelFace"] += int(count == 1)
            register_review.append({"sheet": number, "parcel": detail["parcel"], "singleLabelFaces": count,
                                    "locators": [{"source": field["source"], "sheet": field["worksheet"],
                                                  "cell": field["cell"]} for field in detail["fields"]
                                                 if field.get("worksheet") and field.get("cell")]})
            continue
        summary["withRegisterAndGeometry"] += int(has_register)
        summary[row["state"]] += 1
        stored = shape(row["geometry"])
        feature("ranh_vector_hien_hanh", stored.boundary, sheet=number, parcel=detail["parcel"], state=row["state"])
        if row["state"] != "CANDIDATE":
            continue
        matching = [entry for entry in by_sheet[number] if entry[0] == detail["parcel"] and entry[1].equals(stored)]
        if len(matching) == 1 and matching[0][2] and not matching[0][3] and detail.get("boundary"):
            detail["boundary"]["handles"] = sorted(set(detail["boundary"]["handles"]) | set(matching[0][2]))
            if "PARTIAL_BOUNDARY_TRACE" in detail.get("reviewReasons", []):
                detail["reviewReasons"].remove("PARTIAL_BOUNDARY_TRACE")
                summary["recoveredCandidateTraces"] += 1
        same_label = [entry for entry in by_sheet[number] if entry[0] == detail["parcel"]]
        if len(same_label) == 1:
            difference = stored.boundary.difference(same_label[0][1].boundary)
            feature("net_vector_khac_nguon", difference, sheet=number, parcel=detail["parcel"])

    existing_ids = {row["id"] for row in original["rows"]}
    technical_rows = []
    for row in candidate["rows"]:
        if row["id"] in existing_ids:
            continue
        detail = row["detail"]
        geometry = shape(row["geometry"])
        affected = sorted(number for number in detail["sheetCandidates"] if number in frames)
        if not affected:
            continue
        inside = object_label_index.query(geometry, predicate="contains")
        trace, _, missing = trace_boundary(geometry.boundary, technical, technical_handles, technical_index)
        labelled = len(inside) == 1 and object_labels[inside[0]][0] == detail["labelHandle"]
        verified_kind = labelled and rules["technicalLabels"].get(normalized(object_labels[inside[0]][1])) == row["kind"]
        if not geometry.is_valid or geometry.is_empty or not verified_kind or not trace or missing:
            for number in affected:
                counts[number]["technicalReview"] += 1
            feature("dia_vat_cho_kiem_tra", geometry, handle=detail["labelHandle"], kind=row["kind"])
            continue
        previous_handles = set(detail["boundaryHandles"])
        semantic_class = "BUILDING_OUTLINE" if row["kind"] == "BUILDING" else "WATER_AREA"
        detail.update(boundaryHandles=trace, semanticClass=semantic_class,
                      semanticStatus="SOURCE_CHECKED", geometryRole="AREA")
        technical_rows.append(row)
        if row["kind"] == "BUILDING":
            material = re.fullmatch(r"(g|go|b|s|k)([0-9]{1,2})?", normalized(detail["technicalLabel"]))
            if material:
                _, _, point = object_labels[inside[0]]
                materials = {"g": "Gạch/đá", "go": "Gỗ", "b": "Bê tông", "s": "Sắt/thép", "k": "Kính"}
                label = materials[material.group(1)]
                if material.group(2) and int(material.group(2)) >= 2:
                    label += " · " + material.group(2) + " tầng"
                annotations.append(("OTHER", "BUILDING_NOTE", "LOAINHA", detail["labelHandle"], label, point))
        for number in affected:
            counts[number]["traceComplete_" + row["kind"]] += 1
            counts[number]["recoveredTechnicalTraces"] += int(bool(set(trace) - previous_handles))
    road_ids = {row["id"] for row in original["rows"] if row["kind"] == "ROAD"}
    mark_context_review(original["rows"], digest, rules)
    for row in original["rows"]:
        if row["id"] not in road_ids or row["kind"] != "OTHER":
            continue
        geometry = shape(row["geometry"])
        for number, frame in frames.items():
            if frame.intersects(geometry):
                counts[number]["roadGridReferencesRemoved"] += 1

    road_notes = {handle: point for _, code, _, handle, _, point in annotations if code == "ROAD_SURFACE_NOTE"}
    for rule in rules.get("verifiedRoadEdges", {}).get(digest, []):
        point = road_notes.get(rule["labelHandle"])
        if point is None:
            continue
        road_segments = []
        for handle in rule["handles"]:
            entity = document.entitydb[handle]
            if entity.dxftype() != "LINE" or entity.dxf.layer.upper() != rule["layer"]:
                raise ValueError("Mép đường đã đối chứng không khớp nguồn.")
            road_segments.append(LineString(vertices(entity)))
        first, second = road_segments
        directions = [Polygon([*first.coords, *sequence]) for sequence in (list(second.coords), list(second.coords)[::-1])]
        if not any(area.is_valid and area.contains(point) for area in directions):
            raise ValueError("Nhãn nguồn không còn nằm giữa hai nét mép đường.")
        for handle, line in zip(rule["handles"], road_segments, strict=True):
            feature("mep_duong_da_doi_chieu", line, handle=handle, labelHandle=rule["labelHandle"])
            detail = {"source": digest, "layer": rule["layer"], "handle": handle, "labelHandle": rule["labelHandle"],
                      "semanticClass": "ROAD_EDGE", "semanticStatus": "SOURCE_CHECKED", "geometryRole": "EDGE",
                      "classificationBasis": rule["evidence"], "parcelBoundary": False}
            identifier = stable_id("cadastral-2014-road-edge", digest, handle)
            technical_rows.append({"id": str(identifier), "kind": "ROAD", "state": "CANDIDATE",
                                   "detail": detail, "geometry": mapping(line)})
            for number, frame in frames.items():
                if frame.intersects(line):
                    counts[number]["ROAD_EDGE"] += 1

    for signatures in talus.values():
        if len(signatures) < 2:
            continue
        handles = sorted(handle for handle, _ in signatures)
        lines = MultiLineString([line for _, line in signatures])
        identifier = stable_id("cadastral-2014-slope", digest, *handles)
        detail = {"source": digest, "layer": "TALY", "handles": handles, "semanticClass": "SLOPE_MARK",
                  "semanticStatus": "SOURCE_CHECKED", "geometryRole": "SYMBOL", "technicalDetail": True,
                  "parcelBoundary": False}
        technical_rows.append({"id": str(identifier), "kind": "OTHER", "state": "CANDIDATE",
                               "detail": detail, "geometry": mapping(lines)})
        for number, frame in frames.items():
            if frame.intersects(lines):
                counts[number]["SLOPE_MARK_GROUP"] += 1

    name = "map01-fix-51-r3" if set(sheets) == {"51"} else "map01-fix-cluster"
    annotation_handles = {row["detail"].get("handle") for row in original["rows"] if row["kind"] in ("LABEL", "ROAD", "WATER")}
    for kind, semantic_type, layer, handle, text, point in annotations:
        if handle in annotation_handles:
            continue
        feature("nhan_dia_vat_co_nguon", point, handle=handle, layer=layer, semanticType=semantic_type, label=text)
        detail = {"source": digest, "layer": layer, "handle": handle, "label": text,
                  "semanticClass": semantic_type, "semanticStatus": "SOURCE_CHECKED", "geometryRole": "ANCHOR",
                  "technicalDetail": semantic_type != "WATER_NAME", "parcelBoundary": False}
        identifier = stable_id("cadastral-2014-annotation", digest, handle)
        original["rows"].append({"id": str(identifier), "kind": kind, "state": "CANDIDATE",
                                 "detail": detail, "geometry": mapping(point)})
        for number, frame in frames.items():
            if frame.covers(point):
                counts[number][semantic_type] += 1
    output.mkdir()
    write_review_layers(output, layers)
    survey_json(output / "dong-so-chua-co-ranh.json", register_review)
    original["datasetVersion"] = name
    original["symbols"] = rules["symbols"]
    original["rows"].extend(technical_rows)
    original["report"]["map01Fix"] = {key: dict(value) for key, value in counts.items()}
    release = output / ("cadastral-2014." + name + ".json")
    survey_json(release, original)
    survey_json(release.with_suffix(".manifest.json"), {
        "artifact": release.name, "datasetVersion": name, "sha256": sha256_file(release),
        "cadSha256": digest, "rollbackArtifact": baseline.name, "rollbackSha256": sha256_file(baseline),
        "contextSha256": sha256_file(context), "state": "READY_FOR_PRODUCTION_REVIEW",
        "counts": original["report"]["map01Fix"],
    })
    print(json.dumps(original["report"]["map01Fix"], ensure_ascii=False))


def geometry_review_cli():
    import sys
    from import_cadastral_2014 import DEEP_REVIEW_SHEETS

    parser = argparse.ArgumentParser(description="Kiểm định hình học CAD và tạo gói dẫn xuất riêng.")
    parser.add_argument("--cad", type=Path, required=True)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--context", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--sheet", action="append", choices=DEEP_REVIEW_SHEETS, required=True)
    args = parser.parse_args(sys.argv[2:])
    root = args.baseline.resolve(strict=True).parent
    output = args.output.resolve()
    if (root.name != "HLAS_CADASTRAL_VECTOR" or args.baseline.name != "cadastral-2014.map01-v3.json"
            or output.parent != root):
        parser.error("Gói kiểm định phải nằm trong thư mục con mới của kho vector.")
    geometry_review(args.cad, args.baseline, args.context, output, list(dict.fromkeys(args.sheet)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("store", type=Path)
    parser.add_argument("survey", type=Path)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("cad", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.store.resolve().name != "HLAS_CADASTRAL_VECTOR" or args.store.resolve().parent != args.survey.resolve().parent:
        parser.error("Kho dẫn xuất không đúng vị trí.")
    source, counts = check(args.store, args.survey, args.workbook, args.cad)
    if args.apply:
        survey_json(args.store / "cadastral-2014.json", source)
    print(json.dumps(dict(counts)))


if __name__ == "__main__":
    import sys

    if sys.argv[1:2] == ["--geometry-review"]:
        geometry_review_cli()
    else:
        main()
