"""Dựng polygon 2014 từ đường ranh CAD và đối chiếu nguồn sổ mục kê."""
import argparse
import csv
from collections import Counter, defaultdict
from decimal import Decimal, InvalidOperation
from hashlib import file_digest
import json
import math
from pathlib import Path
import re
import unicodedata

from import_sheet51 import TCVN3_LOWERCASE, stable_id, survey_json
from cadastral_boundary_rules import HA_AN_2014_SOURCE, boundary_role_index

CURVE_DEVIATION_NATIVE = 0.005
# Sai số số học khi tìm nét nguồn, hình học vẫn giữ nguyên.
SOURCE_TRACE_PRECISION = 0.000001
REFERENCE_CELL_SIZE = 125
REFERENCE_CHUNK_SIZE = 90
DEEP_REVIEW_SHEETS = ("43", "50", "51", "52", "59", "60", "61")


def normalized(value):
    text = unicodedata.normalize("NFD", str(value).casefold().replace("đ", "d"))
    return " ".join("".join(ch for ch in text if not unicodedata.combining(ch)).split())


def cad_text(value, style):
    if style.upper().startswith(("VNARIAL", "VNTIME", ".VN")):
        return "".join(TCVN3_LOWERCASE.get(character, character) for character in value)
    return value


def area_label(value):
    text = str(value).strip().replace(",", ".")
    if not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,5})?", text):
        return None
    try:
        result = Decimal(text)
    except InvalidOperation:
        return None
    return result if result > 0 else None


def owner_identity(value):
    # Search may ignore accents. Joining two records must preserve them.
    return " ".join(unicodedata.normalize("NFC", value or "").casefold().split())


def register_signature(detail, owner_key=owner_identity):
    land = next((field["value"] for field in detail["fields"] if field["code"] == "REGISTER_CURRENT_LAND_TYPE"), "")
    area = next((field["value"] for field in detail["fields"] if field["code"] == "REGISTER_CURRENT_AREA_M2"), "")
    owner = next((field["value"] for field in detail["fields"] if field["code"] == "REGISTER_LAND_USER"), "")
    return normalized(land), area_label(area), owner_key(owner)


def vertices(entity):
    if entity.dxftype() == "LINE":
        points = [entity.dxf.start, entity.dxf.end]
    elif entity.dxftype() == "LWPOLYLINE" or entity.dxftype() == "POLYLINE" and entity.is_2d_polyline:
        if entity.has_arc:
            from ezdxf.path import make_path
            points = list(make_path(entity).flattening(CURVE_DEVIATION_NATIVE, segments=8))
        else:
            points = list(entity.vertices_in_wcs() if entity.dxftype() == "LWPOLYLINE" else entity.points_in_wcs())
        if entity.is_closed and points and points[0] != points[-1]:
            points.append(points[0])
    elif entity.dxftype() == "ARC":
        points = list(entity.flattening(CURVE_DEVIATION_NATIVE))
    else:
        return None
    if len(points) < 2 or any(not all(math.isfinite(v) for v in point) for point in points):
        return None
    if any(abs(point.z - points[0].z) > 1e-9 for point in points):
        return None
    points = [(point.x, point.y) for point in points]
    return points if len(set(points)) >= 2 else None


def placement(entity):
    if entity.dxftype() == "MTEXT":
        return entity.dxf.insert
    alignment, start, end = entity.get_placement()
    if alignment.name in ("ALIGNED", "FIT") and end is not None:
        start = (start + end) / 2
    return entity.ocs().to_wcs(start)


def item(identifier, geometry, detail, state, kind="PARCEL"):
    from shapely.geometry import mapping
    return {"id": str(identifier), "geometry": mapping(geometry) if geometry is not None else None,
            "detail": detail, "state": state, "kind": kind}


def register_conflicts(values, entry, owner_key=owner_identity):
    book_land, book_area, book_owner = register_signature(entry, owner_key)
    for layer, from_book, normalize_value in (
        ("LOAIDAT", book_land, normalized),
        ("DTICH", book_area, area_label),
        ("CHUHO", book_owner, owner_key),
    ):
        observed = {normalize_value(value) for value, _ in values[layer]}
        observed.discard(None)
        observed.discard("")
        if len(observed) > 1 or from_book and observed and observed != {from_book}:
            return True
    return False


def unique_cad_labels(entries, normalize=normalized):
    unique = {}
    for value, handle in sorted(entries, key=lambda entry: entry[1]):
        key = normalize(value)
        if key is None or key == "":
            key = ("INVALID", value)
        unique.setdefault(key, (value, handle))
    return list(unique.values())


def owner_label_text(label, raw):
    # A CAD style name such as KIEUNHA need not identify the actual font.
    style = label.dxf.style
    if label.doc is not None and style in label.doc.styles:
        family, _, _ = label.doc.styles.get(style).get_extended_font_data()
        if family:
            style = family
    if not style.upper().startswith(("VNARIAL", "VNTIME", ".VN")):
        return raw
    # Leave already decoded Unicode text intact, including its Vietnamese diacritics.
    if any(ord(character) > 255 for character in raw):
        return raw
    decoded = cad_text(raw, style)
    return decoded.translate(str.maketrans("¡¢£¤¥¦§", "ĂÂÊÔƠƯĐ"))


def cad_labels(entity, extended=True):
    if not extended and (entity.dxftype() != "TEXT" or entity.dxf.layer.upper() == "DT"):
        return
    labels = entity.attribs if entity.dxftype() == "INSERT" else (entity,)
    for label in labels:
        if label.dxftype() not in ("TEXT", "MTEXT", "ATTRIB"):
            continue
        layer = label.dxf.layer.upper()
        if label.dxftype() == "ATTRIB" and layer == "0":
            layer = label.dxf.tag.upper()
        if layer == "DT":
            layer = "DTICH"
        if layer not in ("SOTHUA", "LOAIDAT", "DTICH", "CHUHO", "MANH", "LEDUONG", "THUYHE"):
            continue
        raw = label.plain_text().strip()
        if extended and layer == "CHUHO":
            value = owner_label_text(label, raw)
        else:
            value = cad_text(raw, label.dxf.style)
        anchor = placement(label)
        if value and all(math.isfinite(number) for number in (anchor.x, anchor.y, anchor.z)):
            yield layer, value, anchor, label.dxf.handle


def attribute_values(layer, entries):
    key = {"DTICH": area_label, "CHUHO": owner_identity, "LOAIDAT": normalized}[layer]
    return unique_cad_labels(entries, key)


def strict_signature(parcel, values, clean=True):
    unique = {}
    for layer in ("LOAIDAT", "DTICH", "CHUHO"):
        entries = values.get(layer, ())
        unique[layer] = attribute_values(layer, entries) if clean else entries
    if not all(len(entries) == 1 for entries in unique.values()):
        return None
    land = normalized(unique["LOAIDAT"][0][0])
    area = area_label(unique["DTICH"][0][0])
    owner = (owner_identity if clean else normalized)(unique["CHUHO"][0][0])
    return (parcel, land, area, owner) if land and area and len(owner) >= 5 else None


def technical_label(layer, value):
    label = normalized(value)
    if layer == "KHUNG":
        match = re.fullmatch(r"(?:to(?: ban do)?(?: so)?|manh(?: so)?) *[:. -]* *0*([1-9][0-9]{0,3})", label)
        return "Tờ " + match[1] if match else None
    if layer == "LEDUONG" and re.match(r"^(?:duong|de|cau|cong)(?: |$)", label):
        return value
    if layer == "THUYHE" and re.match(r"^(?:song|suoi|kenh|muong|lach|ho)(?: |$)", label):
        return value
    return None


def refresh_technical_context(cad, dataset):
    """Bổ sung lớp kỹ thuật từ DXF có cùng mã băm, giữ nguyên hình học và chứng cứ thửa."""
    import ezdxf
    from shapely.geometry import LineString, Point

    with cad.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
    if dataset.get("year") != 2014 or dataset.get("mapId") != "native" or dataset.get("source") != digest:
        raise ValueError("Nguồn DXF không khớp kho vector 2014.")
    rules = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_text(encoding="utf-8"))
    added = {}
    for entity in ezdxf.readfile(cad).modelspace():
        layer = entity.dxf.layer.upper()
        shape = None
        label = None
        if layer == "RGP":
            coordinates = vertices(entity)
            if coordinates:
                shape = LineString(coordinates)
                kind = "SHEET_FRAME"
        elif layer in ("KHUNG", "LEDUONG", "THUYHE") and entity.dxftype() == "TEXT":
            value = cad_text(entity.plain_text().strip(), entity.dxf.style)
            if 2 <= len(value) <= 65:
                label = technical_label(layer, value)
            if label:
                anchor = placement(entity)
                if math.isfinite(anchor.x) and math.isfinite(anchor.y):
                    shape = Point(anchor.x, anchor.y)
                    kind = "LABEL"
        if shape is None or shape.is_empty or not shape.is_valid:
            continue
        handle = entity.dxf.handle
        identifier = stable_id("technical-2014", digest, handle)
        detail = {"source": digest, "handle": handle, "layer": layer, "technicalContext": True,
                  "classificationBasis": rules["technicalSources"][layer]}
        if label:
            detail["label"] = label
        added[str(identifier)] = item(identifier, shape, detail, "CANDIDATE", kind)
    if not added:
        raise ValueError("Không tìm được đường phân tờ hoặc nhãn kỹ thuật từ nguồn.")
    rows = [row for row in dataset["rows"] if not row["detail"].get("technicalContext")]
    report = dict(dataset["report"], technical_context=dict(Counter(row["kind"] for row in added.values())))
    return dict(dataset, rows=rows + list(added.values()), report=report, symbols=rules["symbols"])


def trace_boundary(boundary, source_lines, source_handles, index):
    from shapely.geometry import LineString

    matched = set()
    missing = []
    components = boundary.geoms if boundary.geom_type == "MultiLineString" else (boundary,)
    for component in components:
        coordinates = list(component.coords)
        for start, end in zip(coordinates, coordinates[1:], strict=False):
            edge = LineString((start, end))
            if edge.length == 0:
                continue
            nearby = index.query(edge, predicate="dwithin", distance=SOURCE_TRACE_PRECISION)
            sources = [source for source in nearby if source_lines[source].covers(edge)
                       or source_lines[source].buffer(SOURCE_TRACE_PRECISION).covers(edge)]
            if sources:
                matched.update(sources)
            else:
                missing.append(edge)
    return sorted({source_handles[source] for source in matched}), matched, missing


def shared_parcel_lines(entity, points, verified_edges):
    from shapely.geometry import LineString

    entry = verified_edges.get(entity.dxf.handle)
    if entry is None:
        return []
    if (entity.dxf.layer.upper() != entry["layer"] or entity.dxftype() != entry["entityType"]
            or entry["role"] not in ("GB2", "TV2", "TV3") or not entry.get("evidence") or not points
            or not entry.get("segments") or entry["layer"] == "NOI"):
        raise ValueError("Chứng cứ ranh dùng chung không khớp thực thể CAD " + entity.dxf.handle)
    native = {frozenset((start, end)) for start, end in zip(points, points[1:]) if start != end}
    result = []
    for start, end in entry["segments"]:
        pair = (tuple(start), tuple(end))
        if frozenset(pair) not in native:
            raise ValueError("Đoạn ranh dùng chung khác tọa độ CAD " + entity.dxf.handle)
        result.append(LineString(pair))
    return result


def cad_sheet_frames(sheet_lines, sheet_handles, sheet_markers, *, local_markers=False):
    from shapely import STRtree, polygonize_full, unary_union

    areas, _, _, _ = polygonize_full([unary_union(sheet_lines)])
    markers = STRtree([marker[1] for marker in sheet_markers])
    source_lines = STRtree(sheet_lines)
    frequency = Counter(marker[0] for marker in sheet_markers)
    frames = defaultdict(list)
    for area in areas.geoms:
        inside = markers.query(area, predicate="contains")
        if not len(inside) or len({sheet_markers[index][0] for index in inside}) != 1:
            continue
        number, anchor, handle = min((sheet_markers[index] for index in inside), key=lambda marker: marker[2])
        if not local_markers and frequency[number] != 1:
            continue
        outline = area.boundary
        source, _, missing = trace_boundary(outline, sheet_lines, sheet_handles, source_lines)
        if source and not missing:
            frames[number].append((number, area, sorted(set(source)), anchor, handle))
    return [matches[0] for matches in frames.values() if len(matches) == 1]


def resolve_sheet_frames(lines, handles, markers, grid_lines, grid_handles):
    from shapely import STRtree

    frames = cad_sheet_frames(lines, handles, markers, local_markers=True)
    if not grid_lines:
        return frames
    # Preserve intact RGP faces even when a grid line crosses one of them.
    known = {frame[0] for frame in frames}
    protected = [frame[1] for frame in frames]
    index = STRtree(protected)
    combined = cad_sheet_frames(lines + grid_lines, handles + grid_handles, markers, local_markers=True)
    grid = set(grid_handles)
    for frame in combined:
        number, area, proof, _, _ = frame
        if number in known or not grid.intersection(proof):
            continue
        if any(area.relate_pattern(protected[i], "T********") for i in index.query(area)):
            continue
        frames.append(frame)
    return frames


def reference_rows(digest, lines, handles, indices):
    from shapely.geometry import MultiLineString

    by_cell = defaultdict(list)
    for i in sorted(indices, key=lambda i: handles[i]):
        x0, y0, _, _ = lines[i].bounds
        by_cell[math.floor(x0 / REFERENCE_CELL_SIZE), math.floor(y0 / REFERENCE_CELL_SIZE)].append(i)
    rows = []
    for cell in sorted(by_cell):
        members = by_cell[cell]
        for start in range(0, len(members), REFERENCE_CHUNK_SIZE):
            group = members[start:start + REFERENCE_CHUNK_SIZE]
            trace = [handles[i] for i in group]
            identifier = stable_id("reference-boundary-2014", digest, ",".join(trace))
            geometry = MultiLineString([lines[i].coords for i in group])
            detail = {"source": digest, "layer": "NOI", "handles": trace, "renderClass": "BOUNDARY_REFERENCE"}
            rows.append(item(identifier, geometry, detail, "CANDIDATE", "OTHER"))
    return rows


def mark_context_review(rows, source, rules):
    handles = set(rules.get("contextReviewBySource", {}).get(source, ()))
    changed = 0
    for row in rows:
        detail = row["detail"]
        if row["kind"] != "ROAD" or detail.get("layer") != "LEDUONG" or detail.get("handle") not in handles:
            continue
        row["kind"] = "OTHER"
        detail["classificationBasis"] = "Đối chứng nét gốc và loại khỏi lớp lề đường; giữ trong lớp rà soát."
        changed += 1
    return changed


def parcel_attributes(values, digest, clean):
    fields = []
    conflicts = {}
    for layer, code, name in (
        ("LOAIDAT", "CAD_LAND_TYPE", "Mã loại đất ghi trên CAD"),
        ("DTICH", "CAD_RECORDED_AREA", "Diện tích ghi trên CAD"),
        ("CHUHO", "CAD_LAND_USER", "Tên ghi trên CAD"),
    ):
        entries = values.get(layer, ())
        observed = attribute_values(layer, entries) if clean else entries
        handles = sorted(handle for _, handle in entries)
        if len(observed) != 1:
            if clean and len(observed) > 1:
                conflicts[layer] = handles
            continue
        value, handle = observed[0]
        land_pattern = r"[A-Za-z0-9]{1,15}(?:[+/][A-Za-z0-9]{1,15})*" if clean else r"[A-Za-z0-9]{1,15}"
        if ((layer == "LOAIDAT" and not re.fullmatch(land_pattern, value))
                or (layer == "DTICH" and area_label(value) is None)):
            if clean:
                conflicts[layer] = handles
            continue
        field = {"code": code, "label": name, "value": value, "unit": None, "source": digest, "handle": handle}
        if clean:
            field["handles"] = handles
        fields.append(field)
    return fields, conflicts


def flag_duplicate_sheet_claims(output):
    claims = defaultdict(list)
    for row in output.values():
        detail = row["detail"]
        if row["geometry"] is not None and detail.get("sheet"):
            claims[detail["sheet"], detail["parcel"]].append(row)
    duplicates = 0
    for rows in claims.values():
        if len(rows) < 2:
            continue
        duplicates += 1
        for row in rows:
            # Preserve the original frame evidence without exposing two identical lookup keys.
            detail = row["detail"]
            if row["state"] == "CANDIDATE" and "REGISTER_CONFLICT" in detail.get("reviewReasons", []):
                detail["sheetCandidate"] = detail["sheet"]
                detail["sheet"] = None
                detail["reviewReasons"].append("AMBIGUOUS_WORKBOOK_KEY")
    return duplicates


def retained_faces(output, faces):
    from shapely import STRtree
    from shapely.geometry import shape

    # Matching the perimeter alone would hide any real internal subdivision.
    face_index = STRtree(faces)
    previous = defaultdict(list)
    for key, row in output.items():
        polygon = shape(row["geometry"])
        if polygon.is_empty or not polygon.is_valid or polygon.area <= 0:
            continue
        matches = [int(i) for i in face_index.query(polygon) if polygon.equals(faces[i])]
        if len(matches) == 1:
            previous[matches[0]].append(key)
    return {i: keys[0] for i, keys in previous.items() if len(keys) == 1}


def retain_survey_context(context_rows, previous, excluded):
    # These survey annotations are independent of the parcel graph and the sheet grid.
    existing = {row["id"] for row in context_rows}
    retained = Counter()
    for row in previous["rows"]:
        if row["id"] in existing or row["kind"] not in ("BUILDING", "WATER", "ROAD", "OTHER"):
            continue
        detail = row["detail"]
        if detail.get("layer") not in ("DIAVAT", "LOAINHA", "CHAT-LIEU", "TALY"):
            continue
        if (detail.get("source") != previous["source"] or not row["geometry"]
                or detail.get("parcelBoundary") is True or row["state"] != "CANDIDATE"):
            continue
        handles = set(detail.get("boundaryHandles", ())) | set(detail.get("handles", ()))
        handles.update(detail[key] for key in ("handle", "labelHandle") if detail.get(key))
        if not handles or not handles.isdisjoint(excluded):
            continue
        context_rows.append(row)
        existing.add(row["id"])
        retained[row["kind"]] += 1
    return dict(retained)


def include_previous_boundaries(output, book, previous):
    from shapely.geometry import shape

    for row in previous["rows"]:
        if row["kind"] != "PARCEL" or row["state"] != "CORROBORATED":
            continue
        detail = row["detail"]
        key = (detail["sheet"], detail["parcel"])
        if (key not in book or book[key]["id"] != row["id"] or row["geometry"] is None
                or detail["boundary"]["source"] != previous["source"]):
            raise ValueError("Ranh đã đối chứng không khớp khóa sổ hoặc nguồn CAD.")
        if key in output and not shape(output[key]["geometry"]).equals(shape(row["geometry"])):
            raise ValueError("Hai bản khảo sát có ranh đã đối chứng khác nhau cho cùng một thửa.")
        output.setdefault(key, row)


def build(cad, survey, context, boundary_clean=False, previous=None):
    import ezdxf
    from shapely import polygonize_full, unary_union
    from shapely.geometry import LineString, Point, Polygon, shape
    from shapely.strtree import STRtree

    with cad.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
    if boundary_clean and digest != HA_AN_2014_SOURCE:
        raise ValueError("Chế độ làm sạch cần đúng DXF 2014 đã khảo sát.")
    baseline = json.loads((survey / "vector.json").read_text(encoding="utf-8"))
    if baseline["sha256"] != digest:
        raise ValueError("DXF khác bản đã đối chiếu trong kho nguồn.")
    owner_key = owner_identity if boundary_clean else normalized
    book = {}
    signatures = defaultdict(list)
    for file in sorted((survey / "sheets").glob("*.json")):
        for number, identifier in json.loads(file.read_text(encoding="utf-8")).items():
            detail = json.loads((survey / "parcels" / (identifier + ".json")).read_text(encoding="utf-8"))
            book[file.stem, number] = detail
            land, area, owner = register_signature(detail, owner_key)
            if land and area and len(owner) >= 5:
                signatures[number, land, area, owner].append((file.stem, number))
    output = {}
    baseline_shapes = []
    rules = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_text(encoding="utf-8"))
    verified_edges = rules.get("verifiedSharedParcelEdges", {}).get(digest, {})
    for layer, kind in context.items():
        if rules["cadRules"].get(layer, {}).get("kind") != kind:
            raise ValueError("Lớp CAD chưa có căn cứ trong bảng mapping: " + layer)
    by_id = {entry["id"]: key for key, entry in book.items()}
    for feature in baseline["features"]:
        key = by_id.get(feature["id"])
        if key:
            geometry = shape(feature["geometry"])
            baseline_shapes.append(geometry)
            detail = dict(book[key], geometryStatus="CORROBORATED", geometryAreaNative=geometry.area,
                          reviewBasis=["RANH_CAD", "NHAN_THUA", "TO_SO", "SO_MUC_KE"])
            output[key] = item(feature["id"], geometry, detail, "CORROBORATED")
    if boundary_clean and previous is not None:
        if previous["source"] != digest:
            raise ValueError("Nguồn bản khảo sát cũ không khớp DXF.")
        include_previous_boundaries(output, book, previous)
    baseline_index = STRtree(baseline_shapes)
    lines, handles, labels, points, frames, context_rows = [], [], [], [], [], []
    sheet_lines, sheet_handles, sheet_markers = [], [], []
    grid_lines, grid_handles = [], []
    report = Counter()
    entity_inventory = Counter()
    drawing = ezdxf.readfile(cad)
    modelspace = drawing.modelspace()
    reviewed_context = set(rules.get("contextReviewBySource", {}).get(digest, []))
    boundary_roles = boundary_role_index(modelspace, digest, reviewed_context) if boundary_clean else {}
    review_lines = [LineString(role["coordinates"]) for role in boundary_roles.values() if role["role"] == "REVIEW"]
    review_index = STRtree(review_lines)
    for entity in modelspace:
        layer = entity.dxf.layer.upper()
        entity_type = entity.dxftype()
        entity_inventory[layer, entity_type] += 1
        for label_layer, label, anchor, label_handle in cad_labels(entity, extended=boundary_clean):
            point = Point(anchor.x, anchor.y)
            if label_layer == "MANH" and re.fullmatch(r"[1-9][0-9]{0,3}", label):
                sheet_markers.append((label, point, label_handle))
            elif label_layer in ("SOTHUA", "LOAIDAT", "DTICH", "CHUHO"):
                labels.append((label_layer, label, label_handle))
                points.append(point)
            elif technical_label(label_layer, label):
                uid = stable_id("technical-2014", digest, label_handle)
                detail = {"source": digest, "handle": label_handle, "layer": label_layer, "label": label}
                context_rows.append(item(uid, point, detail, "CANDIDATE", "LABEL"))
        role = boundary_roles.get(entity.dxf.handle)
        if boundary_clean and layer == "KHUNG":
            report["excluded_frame_context"] += 1
            continue
        if role and role["role"] in ("TECHNICAL_GRID", "REVIEW", "CONTEXT_GRID"):
            if role["role"] == "TECHNICAL_GRID":
                grid_lines.append(LineString(role["coordinates"]))
                grid_handles.append(entity.dxf.handle)
            report["excluded_" + role["role"].lower()] += 1
            continue
        if entity_type == "INSERT" and layer == "KC" and entity.dxf.name.upper() in ("KN2", "KT2", "KT3"):
            anchor = entity.dxf.insert
            if math.isfinite(anchor.x) and math.isfinite(anchor.y):
                uid = stable_id("context-2014", digest, entity.dxf.handle)
                detail = {"source": digest, "handle": entity.dxf.handle, "layer": layer, "block": entity.dxf.name}
                context_rows.append(item(uid, Point(anchor.x, anchor.y), detail, "CANDIDATE", "MARK"))
                report["context_mark"] += 1
        rule = rules["cadRules"].get(layer)
        shared_handle = entity.dxf.handle in verified_edges
        display_entity = rule and entity.dxftype() in rule["entityTypes"]
        if layer not in ("NOI", "RGP") and not display_entity and not shared_handle:
            continue
        coordinates = vertices(entity)
        if shared_handle:
            shared_lines = shared_parcel_lines(entity, coordinates, verified_edges)
            lines.extend(shared_lines)
            handles.extend([entity.dxf.handle] * len(shared_lines))
            if not display_entity:
                continue
        if not coordinates:
            report["unsupported_entities"] += 1
            continue
        if layer == "RGP":
            sheet_lines.append(LineString(coordinates))
            sheet_handles.append(entity.dxf.handle)
            if coordinates[0] == coordinates[-1] and len(coordinates) >= 4:
                frame = Polygon(coordinates)
                if frame.is_valid and frame.area > 0:
                    frames.append((frame, entity.dxf.handle))
            continue
        line = LineString(coordinates)
        if layer == "NOI":
            # Đường cong xấp xỉ chỉ tham gia lớp tham chiếu.
            if entity_type == "ARC" or entity_type in ("LWPOLYLINE", "POLYLINE") and entity.has_arc:
                uid = stable_id("context-2014", digest, entity.dxf.handle)
                detail = {"source": digest, "handle": entity.dxf.handle, "layer": layer,
                          "renderClass": "BOUNDARY_REFERENCE", "curveDeviationNative": CURVE_DEVIATION_NATIVE}
                context_rows.append(item(uid, line, detail, "CANDIDATE", "OTHER"))
                report["reference_curves"] += 1
            else:
                lines.append(line)
                handles.append(entity.dxf.handle)
        else:
            uid = stable_id("context-2014", digest, entity.dxf.handle)
            detail = {"source": digest, "handle": entity.dxf.handle, "layer": layer,
                      "classificationBasis": rule["evidence"]}
            context_rows.append(item(uid, line, detail, "CANDIDATE", rule["kind"]))
            report["context_" + rule["kind"].lower()] += 1
    if not lines:
        raise ValueError("Không đọc được lớp ranh NOI.")
    report["boundaries"] = len(lines)
    report["label_entities"] = sum(layer == "SOTHUA" for layer, _, _ in labels)
    report["duplicate_lines"] = len(lines) - len({line.normalize().wkb for line in lines})
    polygons, cuts, dangles, invalid = polygonize_full([unary_union(lines)])
    report.update(closed_faces=len(polygons.geoms), cuts=len(cuts.geoms),
                  dangles=len(dangles.geoms), invalid_rings=len(invalid.geoms))
    line_index = STRtree(lines)
    previous_rows = {}
    previous_by_face = {}
    previous_label_handles = {}
    changed_baseline = []
    if boundary_clean:
        previous_rows = output
        output = {}
        previous_by_face = retained_faces(previous_rows, list(polygons.geoms))
        for key, old in previous_rows.items():
            previous_label_handles[key] = set(old["detail"].get("boundary", {}).get("labels", ()))
    label_index = STRtree(points)
    pilot_frames = [(polygon, handle) for polygon, handle in frames if handle == "6CAA7"]
    if boundary_clean:
        eligible_sheets = resolve_sheet_frames(sheet_lines, sheet_handles, sheet_markers, grid_lines, grid_handles)
        grid_set = set(grid_handles)
        report["supplemental_grid_frames"] = sum(bool(grid_set.intersection(f[2])) for f in eligible_sheets)
    else:
        eligible_sheets = cad_sheet_frames(sheet_lines, sheet_handles, sheet_markers)
    sheet_index = STRtree([frame for _, frame, _, _, _ in eligible_sheets])
    report["sheet_frames_with_explicit_label"] = len(eligible_sheets)
    by_number = {record[0]: record for record in eligible_sheets}
    sheet_label_counts = Counter(marker[0] for marker in sheet_markers)
    for number, anchor, handle in sheet_markers:
        if sheet_label_counts[number] != 1 and number not in by_number:
            report["ambiguous_sheet_labels"] += 1
            continue
        if boundary_clean:
            continue
        detail = {"source": digest, "handle": handle, "layer": "MANH", "label": "Tờ " + number, "sheet": number}
        context_rows.append(item(stable_id("sheet-label-2014", digest, handle), anchor, detail, "CANDIDATE", "LABEL"))
        if number in by_number:
            _, frame, proof, _, _ = by_number[number]
            detail = {"source": digest, "handles": proof, "labelHandle": handle, "layer": "RGP", "sheet": number}
            context_rows.append(item(stable_id("sheet-frame-2014", digest, handle), frame.boundary, detail,
                                     "CANDIDATE", "SHEET_FRAME"))
    reference_indices = set()
    for line in [*cuts.geoms, *dangles.geoms, *invalid.geoms]:
        reference_indices.update(i for i in line_index.query(line, predicate="intersects")
                                 if line.intersection(lines[i]).length > 0)
    proposals = defaultdict(list)
    audit_sheets = defaultdict(Counter)
    sheet_evidence = {}
    for number, frame, proof, _, _ in eligible_sheets:
        marker_handles = [handle for label, point, handle in sheet_markers if label == number and frame.contains(point)]
        sheet_evidence[number] = sorted(set(proof + marker_handles))
    for face_id, polygon in enumerate(polygons.geoms):
        if not polygon.is_valid or polygon.area <= 0:
            report["excluded_invalid_polygon"] += 1
            continue
        if not boundary_clean and any(polygon.relate_pattern(baseline_shapes[i], "T********")
               for i in baseline_index.query(polygon, predicate="intersects")):
            continue
        values = defaultdict(list)
        for index in label_index.query(polygon, predicate="contains"):
            layer, value, handle = labels[index]
            if layer != "SOTHUA" or (re.fullmatch(r"[0-9]{1,9}", value) and int(value)):
                values[layer].append((value, handle))
        boundary = polygon.boundary
        trace, matched_sources, missing = trace_boundary(boundary, lines, handles, line_index)
        frame_matches = sheet_index.query(polygon, predicate="covered_by")
        parcel_labels = values["SOTHUA"]
        if boundary_clean:
            parcel_labels = unique_cad_labels(parcel_labels, lambda value: str(int(value)))
        if len(frame_matches) == 1:
            number = eligible_sheets[frame_matches[0]][0]
            audit_sheets[number]["unlabelled_faces" if not parcel_labels else
                                 "multiple_labels" if len(parcel_labels) > 1 else "single_label_faces"] += 1
        if len(parcel_labels) != 1:
            report["excluded_missing_label" if not values["SOTHUA"] else "excluded_multiple_labels"] += 1
            reference_indices.update(matched_sources)
            continue
        raw, label_handle = parcel_labels[0]
        parcel = str(int(raw))
        covered = not missing
        if not trace:
            report["untraced_boundaries"] += 1
            continue
        if not covered:
            reference_indices.update(matched_sources)
        proof = {"source": digest, "handles": trace, "labels": [label_handle]}
        if len(values["SOTHUA"]) > 1:
            proof["duplicateLabelHandles"] = sorted(handle for _, handle in values["SOTHUA"])
        uid = str(stable_id("candidate-2014", digest, label_handle))
        fields, conflicts = parcel_attributes(values, digest, boundary_clean)
        if boundary_clean:
            proof["attributeHandles"] = sorted(handle for field in fields for handle in field["handles"])
        detail = {"id": uid, "sheet": None, "parcel": parcel, "fields": fields, "boundary": proof,
                  "geometryStatus": "CANDIDATE", "geometryAreaNative": polygon.area,
                  "reviewReasons": [] if covered else ["PARTIAL_BOUNDARY_TRACE"]}
        if conflicts:
            detail["reviewReasons"].append("AMBIGUOUS_CAD_ATTRIBUTES")
            detail["cadAttributeConflicts"] = conflicts
        if any(review_lines[index].intersection(polygon).difference(polygon.boundary).length > SOURCE_TRACE_PRECISION
               for index in review_index.query(polygon, predicate="intersects")):
            detail["reviewReasons"].append("UNRESOLVED_WIDE_LINE")
        signature = strict_signature(parcel, values, clean=boundary_clean)
        matches = signatures.get(signature, [])
        direct_match = len(matches) == 1
        independent_sheet_match = False
        if len(frame_matches) == 1:
            source_sheet = eligible_sheets[int(frame_matches[0])][0]
            detail["sheet"] = source_sheet
            proof["sheetHandles"] = sheet_evidence[source_sheet]
            key = (source_sheet, parcel)
            if matches and key not in matches:
                report["source_sheet_conflicts"] += 1
                audit_sheets[source_sheet]["conflicts"] += 1
                detail["reviewReasons"].append("REGISTER_CONFLICT")
                matches = []
            elif key in book and register_conflicts(values, book[key], owner_key):
                report["source_sheet_conflicts"] += 1
                audit_sheets[source_sheet]["conflicts"] += 1
                detail["reviewReasons"].append("REGISTER_CONFLICT")
                matches = []
            else:
                matches = [key]
                independent_sheet_match = direct_match and signatures[signature][0] == key
        elif boundary_clean and any(polygon.relate_pattern(eligible_sheets[i][1], "T********")
                                    for i in sheet_index.query(polygon)):
            detail["reviewReasons"].append("CROSSES_SHEET_FRAME")
            matches = []
        elif len(matches) == 1:
            proof["attributeHandles"] = sorted(handle for layer in ("LOAIDAT", "DTICH", "CHUHO") for _, handle in values[layer])
        elif not boundary_clean and not matches and len(pilot_frames) == 1 and pilot_frames[0][0].covers(polygon):
            detail["sheet"] = "51"
            matches = [("51", parcel)]
            proof["sheetHandles"] = [pilot_frames[0][1]]
        if not proof.get("sheetHandles"):
            detail["reviewReasons"].append("SHEET_NOT_CORROBORATED")
        if not direct_match:
            detail["reviewReasons"].append("NO_UNIQUE_EXACT_REGISTER_SIGNATURE")
        if boundary_clean and (not covered or conflicts or "UNRESOLVED_WIDE_LINE" in detail["reviewReasons"]):
            matches = []
        old_key = previous_by_face.get(face_id)
        if (old_key and matches == [old_key] and old_key[0] == detail["sheet"]
                and previous_label_handles[old_key].intersection(proof.get("duplicateLabelHandles", proof["labels"]))):
            old = previous_rows[old_key]
            retained = dict(book[old_key], fields=book[old_key]["fields"] + fields, boundary=proof,
                            geometryStatus="CORROBORATED", geometryAreaNative=polygon.area,
                            reviewBasis=old["detail"].get("reviewBasis", []))
            output[old_key] = dict(old, detail=retained)
        elif len(matches) == 1 and matches[0] in book and (boundary_clean or matches[0] not in output):
            proposals[matches[0]].append((detail, polygon, covered and independent_sheet_match))
        else:
            output["candidate", uid] = item(uid, polygon, detail, "CANDIDATE")
    for key, old in previous_rows.items():
        if key not in output:
            changed_baseline.append({"id": old["id"], "sheet": key[0], "parcel": key[1],
                                     "previousGeometry": old["geometry"], "previousBoundary": old["detail"].get("boundary"),
                                     "reason": "PREVIOUS_FACE_OR_EVIDENCE_CHANGED"})
    for key, matches in proposals.items():
        if len(matches) != 1 or key in output:
            report["ambiguous_workbook_keys"] += 1
            for candidate, polygon, _ in matches:
                candidate["reviewReasons"].append("AMBIGUOUS_WORKBOOK_KEY")
                output["candidate", candidate["id"]] = item(candidate["id"], polygon, candidate, "CANDIDATE")
            continue
        candidate, polygon, corroborated = matches[0]
        if key in previous_rows:
            previous_geometry = shape(previous_rows[key]["geometry"])
            reason = "PREVIOUS_EVIDENCE_CHANGED" if previous_geometry.equals(polygon) else "PREVIOUS_BOUNDARY_CHANGED"
            candidate["reviewReasons"].append(reason)
        state = "CORROBORATED" if corroborated and not boundary_clean else "CANDIDATE"
        detail = dict(book[key], fields=book[key]["fields"] + candidate["fields"], boundary=candidate["boundary"],
                      geometryStatus=state, geometryAreaNative=polygon.area, reviewReasons=candidate["reviewReasons"])
        if state == "CORROBORATED":
            detail["reviewBasis"] = ["RANH_CAD", "NHAN_THUA", "TO_SO", "SO_MUC_KE"]
            detail["boundary"]["attributeHandles"] = [field["handle"] for field in candidate["fields"]]
        output[key] = item(detail["id"], polygon, detail, state)
    for key, detail in book.items():
        if key not in output:
            unlinked = dict(detail, geometryStatus="NOT_DIGITIZED")
            if boundary_clean:
                unlinked.pop("boundary", None)
            output[key] = item(detail["id"], None, unlinked, "NOT_DIGITIZED")
    if boundary_clean:
        report["duplicateSheetClaims"] = flag_duplicate_sheet_claims(output)
    context_rows.extend(reference_rows(digest, lines, handles, reference_indices))
    retained_context = {}
    if boundary_clean and previous is not None:
        retained_context = retain_survey_context(context_rows, previous, set(boundary_roles))
    report["linework_source_handles"] = len(reference_indices)
    joined = [key for key in book if output[key]["geometry"] is not None]
    report.update(corroborated=sum(row["state"] == "CORROBORATED" for row in output.values()),
                  workbook_keys=len(book), workbook_joined=len(joined),
                  map_sheets_with_joins=len({key[0] for key in joined}), reference_features=len(context_rows))
    report["polygon_candidates"] = sum(entry["state"] == "CANDIDATE" for entry in output.values())
    deep_review = {}
    review_sheets = tuple(dict.fromkeys((*DEEP_REVIEW_SHEETS, "49", "64", "65"))) if boundary_clean else DEEP_REVIEW_SHEETS
    for number in review_sheets:
        if number not in by_number:
            continue
        _, frame, proof, _, marker_handle = by_number[number]
        entries = [row for row in output.values() if row["detail"].get("sheet") == number]
        geometry_count = sum(row["geometry"] is not None for row in entries)
        neighbors = {}
        for other in review_sheets:
            if other == number or other not in by_number:
                continue
            other_frame = by_number[other][1]
            distance = frame.distance(other_frame)
            if distance <= 1:
                neighbors[other] = {"distanceNative": round(distance, 6),
                                    "intersectionNative2": round(frame.intersection(other_frame).area, 6)}
        deep_review[number] = {
            "sourceSheetHandles": proof, "sheetLabelHandle": marker_handle, "cadExtent": frame.bounds,
            "neighborsWithinOneNativeUnit": neighbors,
            "registerCount": sum(key[0] == number for key in book), "labelledPolygons": geometry_count,
            "withRegisterAndGeometry": sum(key[0] == number for key in joined),
            "withoutGeometry": sum(row["geometry"] is None for row in entries),
            "withLocatorAndGeometry": sum(row["geometry"] is not None and any(
                f.get("worksheet") and f.get("cell") for f in row["detail"]["fields"]) for row in entries),
            "states": dict(Counter(row["state"] for row in entries)), **audit_sheets[number],
        }
    report["context_review_grid_lines"] = mark_context_review(context_rows, digest, rules)
    report["context_road"] -= report["context_review_grid_lines"]
    report["context_other"] += report["context_review_grid_lines"]
    report_data = dict(report, deepReview=deep_review, curveDeviationNative=CURVE_DEVIATION_NATIVE,
                       entityInventory={layer + "|" + kind: count for (layer, kind), count in sorted(entity_inventory.items())})
    if boundary_clean:
        report_data.update(retainedSurveyContext=retained_context,
                           previousCorroborated=len(previous_rows), retainedBaseline=len(previous_rows) - len(changed_baseline),
                           unresolvedSheetNumbers=sorted(set(sheet_label_counts) - set(by_number), key=int),
                           boundaryRoleAudit=sorted(boundary_roles.values(), key=lambda role: role["handle"]),
                           previousBoundaryReview=changed_baseline, status="SURVEY_ONLY")
    return {"year": 2014, "mapId": "native", "label": "Địa chính 2014", "source": digest,
            "datasetVersion": "boundary-clean-v2" if boundary_clean else "map01-v3",
            "report": report_data, "symbols": rules["symbols"],
            "rows": [*output.values(), *context_rows]}



def sha256_file(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def write_release_manifest(path, dataset, survey, previous=None):
    manifest = {"artifact": path.name, "sha256": sha256_file(path), "cadSha256": dataset["source"],
                "surveyIndexSha256": sha256_file(survey / "survey-sources.json"),
                "importerSha256": sha256_file(Path(__file__)),
                "datasetVersion": dataset.get("datasetVersion", "map01-previous")}
    if dataset.get("datasetVersion") == "boundary-clean-v2":
        manifest.update(state="SURVEY_ONLY", verifiedCrs=False,
                        boundaryRulesSha256=sha256_file(Path(__file__).with_name("cadastral_boundary_rules.py")),
                        symbologySha256=sha256_file(Path(__file__).with_name("cadastral_symbology.json")),
                        previousSurveySha256=dataset["report"]["previousSurveySha256"])
    if previous:
        manifest["rollbackArtifact"] = previous.name
        manifest["rollbackSha256"] = sha256_file(previous)
        manifest["deepReview"] = dataset["report"]["deepReview"]
        manifest["renderCounts"] = dict(Counter(
            row["detail"].get("renderClass", row["kind"]) for row in dataset["rows"] if row["geometry"] is not None
        ))
        manifest["retainSheet51"] = dataset["report"]["retainedVerifiedSheet51"]
    survey_json(path.with_suffix(".manifest.json"), manifest)


def changes_by_label(previous, parcels):
    from shapely.geometry import shape

    # Keys can change after a register join. Compare stable CAD label handles instead.
    destinations = defaultdict(set)
    current = {}
    for row in parcels:
        if row["geometry"] is None:
            continue
        current[row["id"]] = row
        proof = row["detail"]["boundary"]
        for handle in proof.get("duplicateLabelHandles", proof["labels"]):
            destinations[handle].add(row["id"])
    seen = set()
    for old in previous["rows"]:
        if old["kind"] != "PARCEL" or old["geometry"] is None:
            continue
        detail = old["detail"]
        matches = set()
        for handle in detail["boundary"]["labels"]:
            matches.update(destinations[handle])
        new = current[next(iter(matches))] if len(matches) == 1 else None
        if new is None:
            reason = "AMBIGUOUS_LABEL" if matches else "NO_MATCHING_LABEL"
        elif not shape(old["geometry"]).equals(shape(new["geometry"])):
            reason = "GEOMETRY_CHANGED"
        elif (detail.get("sheet"), detail["parcel"]) != (new["detail"].get("sheet"), new["detail"]["parcel"]):
            reason = "SHEET_OR_PARCEL_CHANGED"
        else:
            reason = "SAME_FACE"
        seen.update(matches)
        yield (old["id"], detail.get("sheet"), detail["parcel"], old["state"], reason,
               new["id"] if new else None, new["detail"].get("sheet") if new else None,
               new["detail"]["parcel"] if new else None, new["state"] if new else None)
    for key in sorted(current.keys() - seen):
        row = current[key]
        yield (None, None, None, None, "NEW_LABEL", key, row["detail"].get("sheet"), row["detail"]["parcel"], row["state"])


def survey_revision(output, source):
    if not output.parent.exists():
        return output
    # Preserve an earlier QA run. A different importer revision gets its own immutable folder.
    manifest_path = output.with_suffix(".manifest.json")
    if not manifest_path.is_file() or not output.is_file():
        raise ValueError("Thư mục khảo sát đã tồn tại nhưng thiếu bản đồ hoặc manifest.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if (manifest.get("artifact") != output.name or manifest.get("datasetVersion") != "boundary-clean-v2"
            or manifest.get("state") != "SURVEY_ONLY" or manifest.get("cadSha256") != source
            or manifest.get("sha256") != sha256_file(output)):
        raise ValueError("Bản khảo sát có sẵn không khớp manifest. Giữ nguyên để kiểm tra.")
    importer_hash = sha256_file(Path(__file__))
    rules_hash = sha256_file(Path(__file__).with_name("cadastral_boundary_rules.py"))
    if manifest.get("importerSha256") == importer_hash and manifest.get("boundaryRulesSha256") == rules_hash:
        raise FileExistsError("Đã có báo cáo của phiên bản này.")
    revision = output.parent / ("qa-" + importer_hash[:8] + "-" + rules_hash[:8])
    if revision.exists():
        raise FileExistsError("Đã có thư mục của phiên bản này.")
    return revision / output.name


def read_previous_survey(output, source):
    previous_dir = output.parent.parent / "master-ward-product"
    previous_path = previous_dir / "cadastral-2014.gis-master-survey-v1.json"
    manifest = json.loads((previous_dir / "release-manifest.json").read_text(encoding="utf-8"))
    if (manifest["artifact"] != previous_path.name or manifest["cadSha256"] != source
            or manifest["sha256"] != sha256_file(previous_path)):
        raise ValueError("Bản khảo sát cũ không khớp manifest hoặc nguồn DXF.")
    previous = json.loads(previous_path.read_text(encoding="utf-8"))
    if previous["source"] != source:
        raise ValueError("Bản khảo sát cũ dùng nguồn DXF khác.")
    return previous, manifest["sha256"]


def write_boundary_clean_review(output, dataset, survey, previous, previous_hash):
    report = dataset["report"]
    dataset.update(surveyOnly=True, verifiedCrs=False)
    parcels = [row for row in dataset["rows"] if row["kind"] == "PARCEL"]
    changes = list(changes_by_label(previous, parcels))
    report["previousSurveySha256"] = previous_hash
    report["changesByLabel"] = dict(Counter(row[4] for row in changes))
    report["cadFields"] = dict(Counter(field["code"] for row in parcels
                                      for field in row["detail"]["fields"] if field["code"].startswith("CAD_")))
    report["withoutSheet"] = sum(row["geometry"] is not None and not row["detail"].get("sheet") for row in parcels)
    summary = {key: value for key, value in report.items() if key not in ("boundaryRoleAudit", "previousBoundaryReview")}
    summary["previousBoundariesNeedingReview"] = len(report["previousBoundaryReview"])

    # Reserve a fresh directory so no previous inspection or manifest can be replaced.
    output.parent.mkdir(exist_ok=False)
    with (output.parent / "parcel-changes.csv").open("x", encoding="utf-8-sig", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(("old_id", "old_sheet", "old_parcel", "old_state", "comparison",
                         "new_id", "new_sheet", "new_parcel", "new_state"))
        writer.writerows(changes)
    with ((output.parent / "sheet-conflicts.csv").open("x", encoding="utf-8-sig", newline="") as sheets,
          (output.parent / "attribute-conflicts.csv").open("x", encoding="utf-8-sig", newline="") as attributes):
        sheet_writer = csv.writer(sheets)
        field_writer = csv.writer(attributes)
        sheet_writer.writerow(("id", "sheet", "parcel", "reason", "label_handles"))
        field_writer.writerow(("id", "sheet", "parcel", "reason", "source_handles"))
        for row in parcels:
            if row["geometry"] is None:
                continue
            detail = row["detail"]
            key = (row["id"], detail.get("sheet") or detail.get("sheetCandidate"), detail["parcel"])
            proof = detail["boundary"]
            for reason in detail.get("reviewReasons", ()):
                if reason in ("CROSSES_SHEET_FRAME", "SHEET_NOT_CORROBORATED", "AMBIGUOUS_WORKBOOK_KEY",
                              "UNRESOLVED_WIDE_LINE", "PARTIAL_BOUNDARY_TRACE"):
                    sheet_writer.writerow((*key, reason, ";".join(proof.get("duplicateLabelHandles", proof["labels"]))))
                if reason == "REGISTER_CONFLICT":
                    field_writer.writerow((*key, reason, ";".join(proof.get("attributeHandles", ()))))
            for layer, handles in detail.get("cadAttributeConflicts", {}).items():
                field_writer.writerow((*key, layer, ";".join(handles)))
    survey_json(output.parent / "cad-line-roles.json", report["boundaryRoleAudit"])
    survey_json(output.parent / "qa-summary.json", summary)
    survey_json(output, dataset)
    write_release_manifest(output, dataset, survey)
    return summary


def preserve_verified_sheet51(dataset, previous):
    from shapely.geometry import shape

    if dataset["source"] != previous["source"]:
        raise ValueError("Phiên bản mới dùng DXF khác phiên bản trước.")
    verified = {row["id"]: row for row in previous["rows"] if row["kind"] == "PARCEL"
                and row["state"] == "CORROBORATED" and row["detail"].get("sheet") == "51"}
    rows = {row["id"]: row for row in dataset["rows"]}
    for identifier, old in verified.items():
        new = rows.get(identifier)
        if (new is None or new["state"] != "CORROBORATED" or new["geometry"] is None
                or not shape(old["geometry"]).equals(shape(new["geometry"]))):
            raise ValueError("Phiên bản mới làm thay đổi một ranh đã đối chứng tờ 51.")
    dataset["rows"] = [verified.get(row["id"], row) for row in dataset["rows"]]
    return len(verified)


def parcel_owner_search(detail, include_cad=False):
    fields = detail.get("fields", [])
    owners = [normalized(field["value"]) for field in fields
              if field.get("code") in ("REGISTER_LAND_USER", "LAND_USER") and field.get("value", "").strip()]
    if owners or not include_cad:
        return " ".join(owners)

    boundary = detail.get("boundary") or {}
    reasons = set(detail.get("reviewReasons", ()))
    if (not boundary.get("handles") or len(boundary.get("labels", ())) != 1
            or reasons.intersection({"PARTIAL_BOUNDARY_TRACE", "REGISTER_CONFLICT", "UNRESOLVED_WIDE_LINE",
                                     "AMBIGUOUS_CAD_ATTRIBUTES", "AMBIGUOUS_WORKBOOK_KEY", "CROSSES_SHEET_FRAME"})):
        return ""
    proof_handles = boundary.get("attributeHandles")
    source = boundary.get("source", "")
    if not re.fullmatch(r"[a-f0-9]{64}", source):
        return ""
    values = [normalized(field["value"]) for field in fields
              if field.get("code") == "CAD_LAND_USER" and field.get("source") == source
              and re.fullmatch(r"[a-fA-F0-9]+", field.get("handle") or "")
              and (proof_handles is None or field["handle"] in proof_handles)
              and field.get("value", "").strip()]
    return values[0] if len(values) == 1 else ""


def load_catalogue(root, port, database, release=None):
    import io
    import csv
    import subprocess

    if database not in ("hlas_cadastral_survey", "hlas_cadastral_survey_test"):
        raise ValueError("Sai database kho vector.")
    header = """BEGIN;
SET LOCAL client_min_messages=warning;
DO $$ BEGIN
    IF current_database() NOT IN ('hlas_cadastral_survey', 'hlas_cadastral_survey_test') THEN
        RAISE EXCEPTION 'Wrong vector database';
    END IF;
END $$;
SELECT pg_advisory_xact_lock(hashtext('hlas_cadastral_vector_import'));
CREATE TEMP TABLE stage_items(year integer, map_id text, id uuid, kind text, state text, payload jsonb, geo jsonb);
CREATE TEMP TABLE stage_maps(year integer, map_id text, payload jsonb);
COPY stage_items FROM STDIN WITH (FORMAT csv);
"""
    stream = io.StringIO()
    stream.write(header)
    writer = csv.writer(stream, lineterminator="\n")
    map_records = []
    if release is None:
        from digitize_cadastral_1997 import pilot_p3
        pilot = pilot_p3(root)
        sources = [root / "cadastral-2014.json", *sorted((root / "scans").glob("*.json"))]
    else:
        pilot = None
        sources = [release]
    sources = [json.loads(path.read_text(encoding="utf-8")) for path in sources if path.is_file()]
    if pilot:
        previous = next((source for source in sources if source["mapId"] == pilot["mapId"]), None)
        if previous is not None:
            from digitize_cadastral_1997 import reviewed_rows
            pilot["rows"] = reviewed_rows(root, previous) + pilot["rows"]
            sources.remove(previous)
        sources.append(pilot)
    for source in sources:
        rows = source["rows"]
        if source["year"] == 1997 and not source.get("reviewPilot"):
            from digitize_cadastral_1997 import reviewed_rows
            rows = reviewed_rows(root, source)
        for row in rows:
            detail = dict(row["detail"])
            detail["ownerSearch"] = parcel_owner_search(detail,
                                                         include_cad=source["year"] == 2014 and row["kind"] == "PARCEL")
            writer.writerow((source["year"], source["mapId"], row["id"], row["kind"], row["state"],
                             json.dumps(detail, ensure_ascii=False),
                             json.dumps(row["geometry"]) if row["geometry"] is not None else None))
        metadata = {key: value for key, value in source.items() if key != "rows"}
        map_records.append((source["year"], source["mapId"], json.dumps(metadata, ensure_ascii=False)))
    stream.write("\\.\nCOPY stage_maps FROM STDIN WITH (FORMAT csv);\n")
    writer.writerows(map_records)
    stream.write("""\\.
CREATE TEMP TABLE prepared AS
SELECT year,map_id,id,kind,state,payload,
       CASE WHEN geo IS NULL THEN NULL
            ELSE public.ST_SetSRID(public.ST_Force2D(public.ST_GeomFromGeoJSON(geo)), 0) END AS geometry
FROM stage_items;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM prepared WHERE state='CORROBORATED'
       AND (geometry IS NULL OR NOT public.ST_IsValid(geometry)
           OR public.ST_IsEmpty(geometry) OR public.ST_Area(geometry) <= 0)) THEN
        RAISE EXCEPTION 'Invalid corroborated parcel in vector import';
    END IF;
    IF EXISTS (SELECT 1 FROM stage_maps WHERE year=2014) AND EXISTS (
        SELECT 1 FROM cadastral_vector.items i
        WHERE i.year=2014 AND i.map_id='native' AND i.state='CORROBORATED' AND i.payload->>'sheet'='51'
          AND NOT EXISTS (
            SELECT 1 FROM prepared p WHERE p.year=i.year AND p.map_id=i.map_id AND p.id=i.id
              AND p.state=i.state AND public.ST_Equals(p.geometry,i.geometry)
              AND p.payload->'fields'=i.payload->'fields'
          )
    ) THEN
        RAISE EXCEPTION 'Release does not preserve corroborated sheet 51';
    END IF;
END $$;
DELETE FROM cadastral_vector.items i USING stage_maps m WHERE i.year=m.year AND i.map_id=m.map_id;
INSERT INTO cadastral_vector.items
SELECT * FROM prepared
WHERE geometry IS NULL OR (public.ST_IsValid(geometry) AND NOT public.ST_IsEmpty(geometry)
    AND (kind <> 'PARCEL' OR public.ST_Area(geometry) > 0));
INSERT INTO cadastral_vector.maps
SELECT m.year,m.map_id,m.payload || jsonb_build_object(
  'extent', jsonb_build_array(public.ST_XMin(e.box),public.ST_YMin(e.box),public.ST_XMax(e.box),public.ST_YMax(e.box)),
  'interactive',COALESCE(e.n,0),'report',m.payload->'report' ||
      jsonb_build_object('corroborated',COALESCE(e.confirmed,0)))
FROM stage_maps m LEFT JOIN LATERAL (
  SELECT public.ST_Extent(geometry) AS box,count(*) AS n,
         count(*) FILTER (WHERE state='CORROBORATED') AS confirmed
  FROM cadastral_vector.items i WHERE i.year=m.year AND i.map_id=m.map_id
    AND kind='PARCEL' AND geometry IS NOT NULL
    AND (state='CORROBORATED' OR (i.year=1997 AND payload->>'reviewPilot'='true'))
) e ON true
ON CONFLICT(year,map_id) DO UPDATE SET payload=EXCLUDED.payload;
ANALYZE cadastral_vector.items;
SELECT year,count(*) FILTER (WHERE kind='PARCEL' AND geometry IS NOT NULL),count(*) FILTER (WHERE state='CORROBORATED')
FROM cadastral_vector.items GROUP BY year ORDER BY year;
COMMIT;
""")
    subprocess.run(["psql", "-X", "-w", "-h", "127.0.0.1", "-p", str(port), "-U", "vector_owner",
                    "-d", database, "-v", "ON_ERROR_STOP=1"], input=stream.getvalue().encode("utf-8"),
                   check=True, env={**__import__("os").environ, "PGCLIENTENCODING": "UTF8"})


def load_technical_context(dataset, port, database):
    import csv
    import io
    import os
    import subprocess

    if database not in ("hlas_cadastral_survey", "hlas_cadastral_survey_test"):
        raise ValueError("Sai database kho vector.")
    stream = io.StringIO()
    stream.write("""BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hlas_cadastral_vector_import'));
CREATE TEMP TABLE context_manifest(payload jsonb);
COPY context_manifest FROM STDIN WITH (FORMAT csv);
""")
    writer = csv.writer(stream, lineterminator="\n")
    writer.writerow([json.dumps({
        "source": dataset["source"],
        "symbols": dataset["symbols"],
        "technical_context": dataset["report"]["technical_context"],
    }, ensure_ascii=False)])
    stream.write("""\\.
DO $$ BEGIN
    IF current_database() NOT IN ('hlas_cadastral_survey', 'hlas_cadastral_survey_test')
       OR NOT EXISTS (SELECT 1 FROM cadastral_vector.maps m CROSS JOIN context_manifest c
                      WHERE m.year=2014 AND m.map_id='native'
                        AND m.payload->>'source'=c.payload->>'source') THEN
        RAISE EXCEPTION 'Wrong cadastral vector dataset';
    END IF;
END $$;
CREATE TEMP TABLE context_items(id uuid PRIMARY KEY, kind text, payload jsonb, geo jsonb);
COPY context_items FROM STDIN WITH (FORMAT csv);
""")
    for row in dataset["rows"]:
        if row["detail"].get("technicalContext") is True:
            writer.writerow((row["id"], row["kind"], json.dumps(row["detail"], ensure_ascii=False),
                             json.dumps(row["geometry"])))
    stream.write("""\\.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM context_items) OR EXISTS (
        SELECT 1 FROM context_items c JOIN cadastral_vector.items i
          ON i.year=2014 AND i.map_id='native' AND i.id=c.id
        WHERE i.payload->>'technicalContext' IS DISTINCT FROM 'true'
    ) THEN
        RAISE EXCEPTION 'Technical context is empty or conflicts with an existing object';
    END IF;
END $$;
INSERT INTO cadastral_vector.items (year,map_id,id,kind,state,payload,geometry)
SELECT 2014,'native',id,kind,'CANDIDATE',payload,
       public.ST_SetSRID(public.ST_GeomFromGeoJSON(geo),0)
FROM context_items
ON CONFLICT(year,map_id,id) DO UPDATE
    SET kind=EXCLUDED.kind,payload=EXCLUDED.payload,geometry=EXCLUDED.geometry;
UPDATE cadastral_vector.maps m
SET payload = m.payload || jsonb_build_object(
    'symbols',c.payload->'symbols','report',COALESCE(m.payload->'report','{}'::jsonb) ||
      jsonb_build_object('technical_context',c.payload->'technical_context'))
FROM context_manifest c WHERE m.year=2014 AND m.map_id='native';
COMMIT;
""")
    environment = dict(os.environ, PGCLIENTENCODING="UTF8", PGCONNECT_TIMEOUT="3")
    subprocess.run(["psql", "-X", "-w", "-h", "127.0.0.1", "-p", str(port), "-U", "vector_owner",
                    "-d", database, "-v", "ON_ERROR_STOP=1"], input=stream.getvalue().encode("utf-8"),
                   check=True, env=environment)


def proofed_technical_faces(lines, handles, marks, rules, source, frames):
    from shapely import STRtree, polygonize_full, unary_union
    from shapely.geometry import Polygon

    if not lines or not marks:
        return [], Counter()
    supported = rules["technicalLabels"]
    faces, cuts, dangles, invalid = polygonize_full([unary_union(lines)])
    labels = STRtree([mark[0] for mark in marks])
    edges = STRtree(lines)
    holes = [Polygon(ring) for face in faces.geoms for ring in face.interiors]
    hole_index = STRtree(holes)
    counts = Counter(faces=len(faces.geoms), cuts=len(cuts.geoms), dangles=len(dangles.geoms),
                     invalid=len(invalid.geoms))
    derived = []
    for face in faces.geoms:
        inside = labels.query(face, predicate="contains")
        if len(inside) != 1 or len(hole_index.query(face.representative_point(), predicate="within")):
            counts["missingOrAmbiguousLabel"] += 1
            continue
        _, text, label_handle = marks[inside[0]]
        kind = supported.get(normalized(text))
        if not kind:
            counts["unsupportedLabel"] += 1
            continue
        boundary = face.boundary
        trace, _, missing = trace_boundary(boundary, lines, handles, edges)
        if not trace or missing:
            counts["missingBoundaryTrace"] += 1
            continue
        sheets = [sheet for sheet, extent in frames.items() if extent.covers(face.representative_point())]
        uid = stable_id("map02-2014-technical", source, kind, label_handle, ",".join(trace))
        detail = {"source": source, "layer": "DIAVAT", "boundaryHandles": trace, "labelHandle": label_handle,
                  "labelLayer": "LOAINHA", "technicalLabel": text, "technicalContext": True,
                  "sheetCandidates": sheets,
                  "classificationBasis": "Vòng kín DIAVAT chứa một nhãn đối tượng LOAINHA có nghĩa xác định."}
        derived.append(item(uid, face, detail, "CANDIDATE", kind))
        counts[kind] += 1
    return derived, counts


def review_map02_context(cad, base):
    import ezdxf
    from shapely import unary_union
    from shapely.geometry import LineString, Point, box, shape

    digest = sha256_file(cad)
    if (base.get("year"), base.get("mapId"), base.get("datasetVersion"), base.get("source")) != (
            2014, "native", "map01-v3", digest):
        raise ValueError("Bản MAP-02 cần đúng nguồn CAD và bản vector map01-v3.")
    rules = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_text(encoding="utf-8"))
    frames = {sheet: box(*info["cadExtent"]) for sheet, info in base["report"]["deepReview"].items()}
    focus = unary_union(list(frames.values()))
    document = ezdxf.readfile(cad)
    original = [row for row in base["rows"] if row["kind"] in ("ROAD", "WATER", "BUILDING")]
    valid = Counter()
    mismatches = []
    for row in original:
        detail = row["detail"]
        handle = detail["handle"]
        entity = document.entitydb.get(handle)
        coords = vertices(entity) if entity is not None and entity.is_alive else None
        if (not coords or entity.dxf.layer.upper() != detail["layer"]
                or not shape(row["geometry"]).equals(LineString(coords))):
            mismatches.append(handle)
        else:
            valid[row["kind"]] += 1
    if mismatches:
        raise ValueError(f"Có {len(mismatches)} nét kỹ thuật v3 không khớp DXF theo handle.")
    lines, handles, marks = [], [], []
    for entity in document.modelspace():
        layer = entity.dxf.layer.upper()
        if layer == "DIAVAT":
            coords = vertices(entity)
            if coords:
                boundary = LineString(coords)
                if boundary.intersects(focus):
                    lines.append(boundary)
                    handles.append(entity.dxf.handle)
        elif layer == "LOAINHA" and entity.dxftype() == "TEXT":
            anchor = placement(entity)
            point = Point(anchor.x, anchor.y)
            if not point.is_empty and point.is_valid and focus.covers(point):
                marks.append((point, cad_text(entity.plain_text().strip(), entity.dxf.style), entity.dxf.handle))
    derived, summary = proofed_technical_faces(lines, handles, marks, rules, digest, frames)
    sheet_report = {}
    for sheet, region in frames.items():
        rows = [row for row in derived if sheet in row["detail"]["sheetCandidates"]]
        original_counts = Counter(row["kind"] for row in original if region.intersects(shape(row["geometry"])))
        baseline = base["report"]["deepReview"][sheet]
        sheet_report[sheet] = {"originalTechnicalLines": dict(original_counts), "derivedAreas": dict(Counter(
            row["kind"] for row in rows)), "labelledParcels": baseline["labelledPolygons"],
            "registerAndGeometry": baseline["withRegisterAndGeometry"],
            "registerRowsWithoutGeometry": baseline["withoutGeometry"], "registerConflicts": baseline["conflicts"],
            "corroborated": baseline["states"].get("CORROBORATED", 0)}
    report = {**base["report"], "technicalMap02": {"sourceLinesRechecked": dict(valid), "candidateFaces": dict(summary),
                                                 "sheets": sheet_report}}
    return {**base, "datasetVersion": "map02-context-v1", "rows": base["rows"] + derived,
            "report": report, "symbols": rules["symbols"]}


def derive_map02(arguments):
    parser = argparse.ArgumentParser(description="Dựng riêng vùng địa vật có nhãn và ranh DXF đối chứng.")
    parser.add_argument("--cad", type=Path, required=True)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    options = parser.parse_args(arguments)
    base = options.base.resolve(strict=True)
    destination = options.output.resolve()
    if not destination.is_relative_to(base.parent) or destination.parent == base.parent or destination.suffix != ".json":
        parser.error("Chọn tệp JSON trong thư mục phiên bản riêng bên dưới kho vector.")
    manifest = destination.with_suffix(".manifest.json")
    if destination.exists() or manifest.exists():
        parser.error("Tệp phiên bản đã tồn tại.")
    original = json.loads(base.read_text(encoding="utf-8"))
    result = review_map02_context(options.cad, original)
    destination.parent.mkdir(parents=True, exist_ok=True)
    survey_json(destination, result)
    survey_json(manifest, {"artifact": destination.name, "sha256": sha256_file(destination),
                           "cadSha256": result["source"], "datasetVersion": result["datasetVersion"],
                           "state": "REVIEW_ONLY", "rollbackArtifact": base.name, "rollbackSha256": sha256_file(base),
                           "technicalMap02": result["report"]["technicalMap02"]})
    print(json.dumps(result["report"]["technicalMap02"], ensure_ascii=True))


def main():
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "--derive-technical-map02":
        derive_map02(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "--activate-2014":
        import os
        from getpass import getpass

        activate = argparse.ArgumentParser(description="Đổi phiên bản 2014 trong kho PostGIS riêng.")
        activate.add_argument("release", type=Path)
        activate.add_argument("--port", type=int, default=55439)
        activate.add_argument("--database", default="hlas_cadastral_survey")
        options = activate.parse_args(sys.argv[2:])
        release = options.release.resolve(strict=True)
        original_release = release.parent.name == "HLAS_CADASTRAL_VECTOR" and release.name in (
            "cadastral-2014.json", "cadastral-2014.map01-v2.json", "cadastral-2014.map01-v3.json"
        )
        fix_release = release.parent.parent.name == "HLAS_CADASTRAL_VECTOR" and re.fullmatch(
            r"cadastral-2014\.map01-fix-(51(?:-r[1-9][0-9]*)?|cluster)\.json", release.name
        )
        if not original_release and not fix_release:
            activate.error("Chọn bản đã chuẩn bị trong kho HLAS_CADASTRAL_VECTOR.")
        manifest = json.loads(release.with_suffix(".manifest.json").read_text(encoding="utf-8"))
        if fix_release:
            rollback = release.parent.parent / "cadastral-2014.map01-v3.json"
            if (manifest.get("state") != "READY_FOR_PRODUCTION_REVIEW"
                    or manifest.get("rollbackArtifact") != rollback.name
                    or sha256_file(rollback) != manifest.get("rollbackSha256")):
                activate.error("Gói kiểm định thiếu bản quay lại map01-v3 hợp lệ.")
            if options.port != 55439:
                activate.error("Gói kiểm định chỉ được nạp vào cổng 55439 của kho vector riêng.")
        with release.open("rb") as stream:
            if file_digest(stream, "sha256").hexdigest() != manifest.get("sha256"):
                activate.error("Tệp phát hành không khớp mã băm trong manifest.")
        dataset = json.loads(release.read_text(encoding="utf-8"))
        if (dataset.get("year") != 2014 or dataset.get("mapId") != "native"
                or dataset.get("source") != manifest.get("cadSha256")
                or (fix_release and dataset.get("datasetVersion") != manifest.get("datasetVersion"))):
            activate.error("Manifest không khớp nguồn địa chính 2014.")
        has_session_password = bool(os.environ.get("PGPASSWORD"))
        if not has_session_password:
            if not sys.stdin.isatty():
                activate.error("Nhập mật khẩu vector_owner tại terminal cục bộ.")
            password = getpass("Mật khẩu vector_owner (kho vector riêng): ")
            if not password:
                activate.error("Chưa nhập mật khẩu kho vector.")
            os.environ["PGPASSWORD"] = password
        try:
            load_catalogue(release.parent, options.port, options.database, release)
        finally:
            if not has_session_password:
                os.environ.pop("PGPASSWORD", None)
        return
    if len(sys.argv) > 1 and sys.argv[1] == "--load":
        loader = argparse.ArgumentParser(description="Nạp kết quả dẫn xuất vào PostGIS riêng.")
        loader.add_argument("root", type=Path)
        loader.add_argument("--port", type=int, default=55439)
        loader.add_argument("--database", default="hlas_cadastral_survey")
        options = loader.parse_args(sys.argv[2:])
        if options.root.resolve().name != "HLAS_CADASTRAL_VECTOR":
            loader.error("Chọn kho vector đã cấu hình.")
        load_catalogue(options.root, options.port, options.database)
        return
    if len(sys.argv) > 1 and sys.argv[1] == "--refresh-context":
        refresh = argparse.ArgumentParser(description="Kiểm tra và bổ sung khung, nhãn từ DXF vào kho dẫn xuất.")
        refresh.add_argument("--cad", type=Path, required=True)
        refresh.add_argument("--vector", type=Path, required=True)
        refresh.add_argument("--apply", action="store_true")
        refresh.add_argument("--load-context", action="store_true")
        refresh.add_argument("--port", type=int, default=55439)
        refresh.add_argument("--database", default="hlas_cadastral_survey")
        options = refresh.parse_args(sys.argv[2:])
        if options.load_context and not options.apply:
            refresh.error("--load-context yêu cầu --apply.")
        path = options.vector.resolve(strict=True)
        if path.name != "cadastral-2014.json" or path.parent.name != "HLAS_CADASTRAL_VECTOR":
            refresh.error("Chọn đúng tệp cadastral-2014.json trong kho dẫn xuất HLAS_CADASTRAL_VECTOR.")
        dataset = json.loads(path.read_text(encoding="utf-8"))
        updated = refresh_technical_context(options.cad, dataset)
        if options.load_context:
            import os
            from getpass import getpass

            has_session_password = bool(os.environ.get("PGPASSWORD"))
            if not has_session_password:
                if not sys.stdin.isatty():
                    refresh.error("Nhập mật khẩu vector_owner trong terminal cục bộ hoặc cấu hình phiên hiện tại.")
                password = getpass("Mật khẩu vector_owner: ")
                if not password:
                    refresh.error("Cần mật khẩu của kho vector riêng.")
                os.environ["PGPASSWORD"] = password
            try:
                load_technical_context(updated, options.port, options.database)
            finally:
                if not has_session_password:
                    os.environ.pop("PGPASSWORD", None)
        if options.apply:
            survey_json(path, updated)
        print(json.dumps(updated["report"]["technical_context"]))
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cad", type=Path, required=True)
    parser.add_argument("--survey", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--context", action="append", default=[], metavar="LAYER:ROAD|WATER|ADMIN")
    parser.add_argument("--boundary-clean", action="store_true", help="Dựng bản khảo sát riêng, loại lưới kỹ thuật.")
    args = parser.parse_args()
    context = {}
    for value in args.context:
        layer, separator, kind = value.upper().partition(":")
        if not separator or not layer or kind not in ("ROAD", "WATER", "ADMIN") or layer in ("NOI", "RGP"):
            parser.error("Lớp đối chứng cần tên CAD và loại ROAD, WATER hoặc ADMIN.")
        context[layer] = kind
    if args.boundary_clean:
        root = args.survey.resolve(strict=True)
        folder = root.parent / "GIS-REBUILD-2014" / "boundary-clean-v2"
        output = folder / "cadastral-2014.survey.json"
        if root.name != "HLAS_SURVEY" or args.output.resolve() != output:
            parser.error("Cần thư mục mới GIS-REBUILD-2014/boundary-clean-v2 và tệp cadastral-2014.survey.json.")
        previous, previous_hash = read_previous_survey(output, HA_AN_2014_SOURCE)
        output = survey_revision(output, HA_AN_2014_SOURCE)
        dataset = build(args.cad, root, context, boundary_clean=True, previous=previous)
        if sha256_file(args.cad) != dataset["source"]:
            parser.error("Nguồn DXF đã thay đổi trong khi dựng ranh.")
        summary = write_boundary_clean_review(output, dataset, root, previous, previous_hash)
        print(json.dumps({"output": str(output), "summary": summary}))
        return
    if args.output.resolve().parent != args.survey.resolve().parent / "HLAS_CADASTRAL_VECTOR":
        parser.error("Đầu ra phải nằm trong kho vector bên cạnh kho khảo sát.")
    result = build(args.cad, args.survey, context)
    if args.output.name == "cadastral-2014.map01-v3.json":
        previous_path = args.output.with_name("cadastral-2014.json")
        previous = json.loads(previous_path.read_text(encoding="utf-8"))
        result["report"]["retainedVerifiedSheet51"] = preserve_verified_sheet51(result, previous)
        write_release_manifest(previous_path, previous, args.survey)
        survey_json(args.output, result)
        write_release_manifest(args.output, result, args.survey, previous_path)
    else:
        survey_json(args.output, result)
    print(json.dumps(result["report"]))


if __name__ == "__main__":
    main()
