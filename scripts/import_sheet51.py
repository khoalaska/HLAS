#!/usr/bin/env python3
"""Nhập bản nháp tờ 51 vào PostGIS thử nghiệm từ nguồn cục bộ đã khảo sát."""

import argparse
import base64
import csv
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unicodedata
from collections import Counter
from decimal import Decimal
from pathlib import Path
from uuid import UUID, uuid5


# Kiểm tra đúng mẫu sổ trước khi đọc các trường theo cột.
REGISTER_HEADERS = {
    "A2": "Tờ", "A3": "bản", "A4": "đồ", "A5": "số",
    "B2": "Thửa", "B3": "đất", "B4": "số",
    "C3": "Tên người sử dụng,", "C4": "quản lý đất",
    "D2": "Mã đối", "D3": "tượng SD,", "D4": "quản lý", "D5": "đất",
    "E2": "Hiện trạng sử", "E3": "dụng đất", "E4": "Diện tích", "E5": "(m2)",
    "F4": "Loại", "F5": "đất",
    "G2": "Giấy tờ pháp lý", "G3": "về QSDĐ", "G4": "Diện tích", "G5": "(m2)",
    "H4": "Loại", "H5": "đất",
}
REGISTER_FIELDS = (
    ("C", "REGISTER_LAND_USER", "Tên ghi trong sổ mục kê", "TEXT", None),
    ("D", "REGISTER_USER_CATEGORY", "Mã đối tượng ghi trong sổ mục kê", "TEXT", None),
    ("E", "REGISTER_CURRENT_AREA_M2", "Diện tích hiện trạng ghi trong sổ mục kê", "DECIMAL", "m²"),
    ("F", "REGISTER_CURRENT_LAND_TYPE", "Mã loại đất hiện trạng ghi trong sổ mục kê", "TEXT", None),
    ("G", "REGISTER_DOCUMENT_AREA_M2", "Diện tích giấy tờ ghi trong sổ mục kê", "DECIMAL", "m²"),
    ("H", "REGISTER_DOCUMENT_LAND_TYPE", "Mã loại đất giấy tờ ghi trong sổ mục kê", "TEXT", None),
)
UNICODE_REGISTER_FONTS = {
    "arial", "arial narrow", "times new roman", "calibri", "tahoma", "segoe ui", "cambria", "aptos",
}


# Mã ABC của font .VnTime theo bảng đối chiếu VietUnicode.
TCVN3_LOWERCASE = dict(zip(
    bytes.fromhex("B5 B8 B6 B7 B9 A8 BB BE BC BD C6 A9 C7 CA C8 C9 CB AE CC D0 CE CF D1 "
                  "AA D2 D5 D3 D4 D6 D7 DD D8 DC DE DF E3 E1 E2 E4 AB E5 E8 E6 E7 E9 "
                  "AC EA ED EB EC EE EF F3 F1 F2 F4 AD F5 F8 F6 F7 F9 FA FD FB FC FE").decode("latin-1"),
    "àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ",
    strict=True,
))


def _register_unsigned_integer(cell, xlrd):
    if cell.ctype == xlrd.XL_CELL_NUMBER:
        number = float(cell.value)
        if 0 < number < 10**15 and number.is_integer():
            return str(int(number))
    if cell.ctype == xlrd.XL_CELL_TEXT:
        value = cell.value.strip()
        if re.fullmatch(r"[0-9]{1,30}", value) and any(ch != "0" for ch in value):
            return value
    return None


def _register_value(book, sheet, row, column, field_type, xlrd):
    cell = sheet.cell(row, column)
    if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
        return None, "missing_cells"
    raw = str(cell.value)
    if not raw.strip():
        return None, "missing_cells"
    if field_type == "DECIMAL":
        if cell.ctype == xlrd.XL_CELL_NUMBER:
            area = Decimal(raw)
            if area.is_finite() and area > 0:
                return (format(area, "f"), raw), None
        return None, "unreadable_cells"

    if cell.ctype != xlrd.XL_CELL_TEXT:
        return None, "unreadable_cells"
    normalized = unicodedata.normalize("NFC", raw.strip())
    if column == 2:
        xf = book.xf_list[sheet.cell_xf_index(row, column)]
        font = book.font_list[xf.font_index].name.casefold()
        if font == ".vntime":
            # Chừa nguyên những ô có font trộn hoặc ký tự ngoài bảng mã đã đối chiếu.
            if sheet.rich_text_runlist_map.get((row, column)) or any(
                ord(char) > 127 and char not in TCVN3_LOWERCASE for char in raw
            ):
                return None, "unreadable_cells"
            normalized = unicodedata.normalize("NFC", "".join(TCVN3_LOWERCASE.get(char, char) for char in raw.strip()))
        elif font not in UNICODE_REGISTER_FONTS:
            return None, "unreadable_cells"
        if any(unicodedata.category(char).startswith("C") for char in normalized):
            return None, "unreadable_cells"
    elif not re.fullmatch(r"[A-Za-z0-9]{1,30}", normalized):
        return None, "unreadable_cells"
    return (normalized, raw), None


def read_register(path: Path, sheet_name: str, pilot_rows: dict[str, int] | None, sheet_number: str):
    import xlrd

    try:
        workbook = xlrd.open_workbook(file_contents=path.read_bytes(), formatting_info=True)
    except (xlrd.XLRDError, UnicodeError) as error:
        raise ValueError("Không đọc được cấu trúc XLS gốc.") from error
    try:
        try:
            sheet = workbook.sheet_by_name(sheet_name)
        except xlrd.XLRDError as exc:
            raise ValueError("Không tìm thấy tên sheet đã chỉ định trong sổ mục kê.") from exc
        if sheet.nrows < 7 or sheet.ncols < 8:
            raise ValueError("Sheet không có cấu trúc sổ mục kê.")
        for cell, expected in REGISTER_HEADERS.items():
            value = sheet.cell_value(int(cell[1:]) - 1, ord(cell[0]) - ord("A"))
            if not isinstance(value, str) or unicodedata.normalize("NFC", value.strip()) != expected:
                raise ValueError(f"Tiêu đề sổ mục kê không khớp mẫu tại ô {cell}.")

        # Lấy số tờ từ cột A; số thửa chỉ có nghĩa trong đúng nhóm tờ.
        indices = {}
        collisions = set()
        current_sheet = None
        for index in range(6, sheet.nrows):
            marker = sheet.cell(index, 0)
            if str(marker.value).strip():
                current_sheet = _register_unsigned_integer(marker, xlrd)
            if current_sheet != sheet_number:
                continue
            parcel = _register_unsigned_integer(sheet.cell(index, 1), xlrd)
            if parcel is None:
                continue
            if parcel in indices:
                collisions.add(parcel)
            indices[parcel] = index + 1

        if pilot_rows is None:
            pilot_rows = {parcel: row for parcel, row in indices.items() if parcel not in collisions}
        if not pilot_rows or any(not isinstance(row, int) or not 7 <= row <= sheet.nrows
                                 for row in pilot_rows.values()):
            raise ValueError("Danh sách hàng khảo sát trống hoặc nằm ngoài vùng dữ liệu.")
        if len(set(pilot_rows.values())) != len(pilot_rows):
            raise ValueError("Hai số thửa cùng trỏ tới một hàng mục kê.")

        records = []
        stats = Counter(missing_cells=0, unreadable_cells=0, attributes=0, conflicting_parcels=len(collisions))
        for number, row in pilot_rows.items():
            if number in collisions:
                raise ValueError(f"Số thửa bị lặp trong sổ tại ô B{row}.")
            if indices.get(number) != row:
                raise ValueError(f"Số tờ/thửa khác báo cáo khảo sát tại ô B{row}.")
            fields = []
            for column, key, label, field_type, unit in REGISTER_FIELDS:
                pair, skipped = _register_value(workbook, sheet, row - 1, ord(column) - ord("A"), field_type, xlrd)
                if skipped:
                    stats[skipped] += 1
                    continue
                value, raw = pair
                fields.append({
                    "key": key, "label": label, "value_type": field_type,
                    "unit": unit, "value": value, "raw": raw, "cell": f"{column}{row}",
                })
                stats["attributes"] += 1
            records.append({"number": number, "fields": fields})
        return records, dict(stats)
    finally:
        workbook.release_resources()


def trace_boundaries(cad_path: Path, polygon_csv: Path, parcel_numbers: set[str]) -> tuple[dict[str, dict], dict]:
    """Tìm thực thể ranh gốc phủ kín WKT khảo sát, giữ riêng nhãn CAD."""
    import math

    import ezdxf
    from shapely import from_wkt
    from shapely.errors import GEOSException
    from shapely.geometry import LineString, Point, box
    from shapely.ops import unary_union
    from shapely.strtree import STRtree

    review = {
        "candidates": 0, "invalid_polygons": 0, "ambiguous_polygons": 0,
        "unmatched_labels": 0, "unmatched_boundaries": 0, "traced": 0,
    }
    candidates = []
    ambiguous = set()
    seen = set()
    with polygon_csv.open(encoding="utf-8-sig", newline="") as file:
        reader = csv.DictReader(file)
        required = {"parcel_numbers", "polygon_id", "all_label_handles", "flags", "wkt"}
        if not reader.fieldnames or not required.issubset(reader.fieldnames):
            raise ValueError("Báo cáo polygon thiếu cột truy vết tờ 51.")
        for row in reader:
            members = set((row["parcel_numbers"] or "").split(";"))
            requested = members & parcel_numbers
            if not requested:
                continue
            review["candidates"] += 1
            flags = set((row["flags"] or "").split(";"))
            if len(members) != 1 or flags & {"SHARED_POLYGON", "CROSSES_RGP", "DUPLICATE_NUMBER"}:
                ambiguous.update(requested)
                continue
            number = next(iter(requested))
            if number in seen:
                ambiguous.add(number)
                continue
            seen.add(number)
            try:
                polygon = from_wkt(row["wkt"] or "")
            except GEOSException:
                review["invalid_polygons"] += 1
                continue
            if (polygon.geom_type != "Polygon" or polygon.is_empty or polygon.has_z or polygon.has_m
                    or not polygon.is_valid or not math.isfinite(polygon.area) or polygon.area <= 0):
                review["invalid_polygons"] += 1
                continue
            candidates.append((number, row, polygon))

    if not candidates:
        review["ambiguous_polygons"] = len(ambiguous)
        return {}, review

    polygons = [polygon for _, _, polygon in candidates]
    polygon_tree = STRtree(polygons)
    for index, (number, _, polygon) in enumerate(candidates):
        for neighbor in polygon_tree.query(polygon, predicate="intersects"):
            if neighbor > index and polygon.relate_pattern(polygons[neighbor], "T********"):
                ambiguous.update((number, candidates[neighbor][0]))
    review["ambiguous_polygons"] = len(ambiguous)

    candidates = [candidate for candidate in candidates if candidate[0] not in ambiguous]
    if not candidates:
        return {}, review
    min_x = min(polygon.bounds[0] for _, _, polygon in candidates)
    min_y = min(polygon.bounds[1] for _, _, polygon in candidates)
    max_x = max(polygon.bounds[2] for _, _, polygon in candidates)
    max_y = max(polygon.bounds[3] for _, _, polygon in candidates)
    window = box(min_x, min_y, max_x, max_y)
    drawing = ezdxf.readfile(cad_path)
    modelspace = drawing.modelspace()

    # Dùng đúng lớp NOI và các loại đoạn thẳng của khảo sát tờ 51.
    lines = []
    handles = []
    for entity in modelspace:
        if entity.dxf.layer.upper() != "NOI":
            continue
        if entity.dxftype() == "LINE":
            vertices = [entity.dxf.start, entity.dxf.end]
        elif entity.dxftype() == "LWPOLYLINE" and not entity.has_arc:
            vertices = list(entity.vertices_in_wcs())
            if entity.closed and vertices and vertices[0] != vertices[-1]:
                vertices.append(vertices[0])
        else:
            continue
        if len(vertices) < 2 or not all(math.isfinite(v.x) and math.isfinite(v.y) and math.isfinite(v.z) for v in vertices):
            continue
        if any(v.z != vertices[0].z for v in vertices):
            continue
        points = [(v.x, v.y) for v in vertices]
        if len(set(points)) < 2:
            continue
        line = LineString(points)
        if line.intersects(window):
            lines.append(line)
            handles.append(entity.dxf.handle.upper())

    result = {}
    line_tree = STRtree(lines)
    for number, row, polygon in candidates:
        label_handles = sorted({handle.upper() for handle in (row["all_label_handles"] or "").split(";") if handle})
        labels_match = bool(label_handles)
        for handle in label_handles:
            label = drawing.entitydb.get(handle)
            if (not re.fullmatch(r"[0-9A-F]+", handle) or label is None or not label.is_alive
                    or label.dxftype() != "TEXT" or label.dxf.layer.upper() != "SOTHUA"
                    or label.dxf.owner != modelspace.layout_key or label.plain_text().strip().lstrip("0") != number.lstrip("0")):
                labels_match = False
                break
            alignment, first, second = label.get_placement()
            if alignment.name in ("ALIGNED", "FIT"):
                if second is None:
                    labels_match = False
                    break
                first = (first + second) / 2
            point = label.ocs().to_wcs(first)
            if not math.isfinite(point.x) or not math.isfinite(point.y) or not polygon.contains(Point(point.x, point.y)):
                labels_match = False
                break
        if not labels_match:
            review["unmatched_labels"] += 1
            continue

        # Chỉ chấp nhận phần ranh trùng thật, không dùng đường gần nhất làm chứng cứ.
        boundary = polygon.boundary
        portions = []
        matched = []
        for index in line_tree.query(boundary, predicate="intersects"):
            part = boundary.intersection(lines[index])
            if part.length > 0:
                portions.append(part)
                matched.append(handles[index])
        if not portions or not unary_union(portions).covers(boundary):
            review["unmatched_boundaries"] += 1
            continue
        result[number] = {
            "wkt": row["wkt"], "polygon_id": row["polygon_id"],
            "boundary_handles": sorted(set(matched)), "label_handles": label_handles,
        }
    review["traced"] = len(result)
    return result, review


TEST_DATABASE = "hlas_data01_test"
IMPORT_NAMESPACE = UUID("ce8566ba-217f-44ef-b54e-f06ee6091376")


def read_pilot(path, sheet_number="51"):
    rows = {}
    positions = set()
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        if not {"sheet_candidate", "parcel_number", "excel_row"} <= set(reader.fieldnames or ()):
            raise ValueError("CSV pilot thiếu cột tờ, thửa hoặc dòng Excel.")
        for entry in reader:
            if entry["sheet_candidate"] != sheet_number:
                raise ValueError("CSV pilot chứa số tờ khác yêu cầu.")
            number, row = entry["parcel_number"], entry["excel_row"]
            if not re.fullmatch(r"[1-9][0-9]{0,29}", number or "") or not re.fullmatch(r"[1-9][0-9]{0,4}", row or ""):
                raise ValueError("Số thửa hoặc dòng Excel trong CSV pilot không hợp lệ.")
            position = int(row)
            if not 7 <= position <= 65_536 or number in rows or position in positions:
                raise ValueError("Dòng Excel ngoài phạm vi hoặc trùng tờ/thửa trong CSV pilot.")
            rows[number] = position
            positions.add(position)
    if not rows:
        raise ValueError("CSV pilot chưa có thửa để nhập.")
    return rows


def source_metadata(path, storage_root, mime_type, document_type):
    storage_key = path.resolve(strict=True).relative_to(storage_root).as_posix()
    parts = storage_key.split("/")
    if not path.is_file() or len(storage_key) > 512 or len(path.name) > 255 or any(
        not part or part.endswith((".", " ")) or any(ord(char) < 32 or char in "\\:" for char in part)
        for part in parts
    ):
        raise ValueError("Tệp gốc phải có khóa lưu trữ hợp lệ trong kho.")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        size = os.fstat(stream.fileno()).st_size
    if size == 0:
        raise ValueError("Tệp nguồn rỗng.")
    return {"name": path.name, "key": storage_key, "sha256": digest, "size": size,
            "mime": mime_type, "type": document_type}


def stable_id(*parts):
    return str(uuid5(IMPORT_NAMESPACE, "/".join(str(part) for part in parts)))


def build_payload(args):
    root = args.storage_root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Kho lưu trữ phải là một thư mục.")
    if args.workbook.suffix.lower() != ".xls":
        raise ValueError("Importer tờ 51 hiện dùng tệp XLS gốc.")
    if args.cad and args.cad.suffix.lower() != ".dxf":
        raise ValueError("Truy vết ranh cần tệp DXF gốc.")
    pilot_rows = read_pilot(args.pilot, args.sheet_number) if args.pilot else None
    workbook = source_metadata(args.workbook, root, "application/vnd.ms-excel", "CADASTRAL_REGISTER")
    parcels, excel_report = read_register(args.workbook, args.sheet, pilot_rows, args.sheet_number)
    # Đối chiếu hash lại để tránh ghi nguồn vừa thay đổi trong lúc đọc.
    if workbook != source_metadata(args.workbook, root, "application/vnd.ms-excel", "CADASTRAL_REGISTER"):
        raise ValueError("Tệp Excel đã thay đổi trong lúc đọc.")
    if not parcels:
        raise ValueError("Không có thửa đối chiếu được với sổ mục kê.")

    cad = None
    traces = {}
    cad_report = None
    if args.cad:
        cad = source_metadata(args.cad, root, "application/dxf", "CADASTRAL_MAP")
        traces, cad_report = trace_boundaries(args.cad, args.polygons, {parcel["number"] for parcel in parcels})
        if cad != source_metadata(args.cad, root, "application/dxf", "CADASTRAL_MAP"):
            raise ValueError("Tệp DXF đã thay đổi trong lúc truy vết.")
    if args.geometry and not traces:
        raise ValueError("Chưa có polygon truy được đầy đủ handle đường ranh.")

    for parcel in parcels:
        if args.apply:
            parcel["parcel_id"] = stable_id(args.version, args.sheet_number, parcel["number"])
            parcel["version_id"] = stable_id(args.version, args.sheet_number, parcel["number"], "version")
            for field in parcel["fields"]:
                field["record_id"] = stable_id(parcel["version_id"], field["key"], workbook["sha256"], field["cell"])
        if args.geometry and parcel["number"] in traces:
            parcel["geometry"] = traces[parcel["number"]]

    report = {"mode": "apply" if args.apply else "dry-run", "parcel_count": len(parcels),
              "field_count": sum(len(parcel["fields"]) for parcel in parcels), "excel": excel_report,
              "cad": cad_report, "geometries_selected": len(traces) if args.geometry else 0}
    payload = {"workbook": workbook, "cad": cad, "sheet": args.sheet, "sheet_number": args.sheet_number, "parcels": parcels,
               "actor": str(args.actor), "version": str(args.version), "geometry": args.geometry}
    return payload, report


def apply_to_postgis(payload, port, database=TEST_DATABASE):
    encoded = base64.b64encode(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")).decode("ascii")
    sql = r"""
\set ON_ERROR_STOP on
\set VERBOSITY terse
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TEMP TABLE data01_payload (encoded text NOT NULL) ON COMMIT DROP;
COPY pg_temp.data01_payload FROM stdin;
""" + encoded + "\n\\.\n" + IMPORT_SQL
    env = dict(os.environ, PGCLIENTENCODING="UTF8", PGCONNECT_TIMEOUT="5")
    command = ["psql", "-X", "-w", "-q", "-A", "-t", "-h", "127.0.0.1", "-p", str(port), "-d", database]
    result = subprocess.run(command, input=sql, encoding="utf-8", capture_output=True, env=env, check=False)
    if result.returncode:
        raise ValueError("PostGIS từ chối lượt nhập. " + result.stderr.strip())
    print(json.dumps({"committed_to": database, "version": payload["version"]}, ensure_ascii=False))


def inventory(directory: Path):
    import xlrd

    counts = Counter(files=0, matching_sheets=0, unsupported_files=0, rows=0, fields=0,
                     duplicate_keys=0, unreadable_cells=0, missing_cells=0)
    seen = set()
    for path in sorted(directory.glob("*.xls")):
        counts["files"] += 1
        matching = False
        try:
            book = xlrd.open_workbook(path, formatting_info=True, on_demand=True)
        except (xlrd.XLRDError, UnicodeError, OSError):
            counts["unreadable_files"] += 1
            continue
        try:
            for sheet in book.sheets():
                if sheet.nrows < 7 or sheet.ncols < 8:
                    continue
                if any(unicodedata.normalize("NFC", str(sheet.cell_value(int(cell[1:]) - 1,
                        ord(cell[0]) - ord("A"))).strip()) != expected for cell, expected in REGISTER_HEADERS.items()):
                    continue
                matching = True
                counts["matching_sheets"] += 1
                number = None
                for row in range(6, sheet.nrows):
                    marker = sheet.cell(row, 0)
                    if str(marker.value).strip():
                        number = _register_unsigned_integer(marker, xlrd)
                    parcel = _register_unsigned_integer(sheet.cell(row, 1), xlrd)
                    if not number or not parcel:
                        continue
                    key = (number, parcel)
                    if key in seen:
                        counts["duplicate_keys"] += 1
                    seen.add(key)
                    counts["rows"] += 1
                    for column, _, _, field_type, _ in REGISTER_FIELDS:
                        value, reason = _register_value(book, sheet, row, ord(column) - ord("A"), field_type, xlrd)
                        counts[reason or "fields"] += 1
        finally:
            book.release_resources()
        if not matching:
            counts["unsupported_files"] += 1
    counts["unique_sheet_parcel_keys"] = len(seen)
    return counts


def survey_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as output:
        temp = Path(output.name)
        try:
            json.dump(value, output, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        except BaseException:
            output.close()
            temp.unlink(missing_ok=True)
            raise
    temp.replace(path)


def survey_workbooks(directory, storage_root):
    import xlrd

    for path in sorted(directory.glob("*.xls")):
        try:
            book = xlrd.open_workbook(path, formatting_info=True, on_demand=True)
        except (xlrd.XLRDError, UnicodeError, OSError):
            continue
        try:
            for sheet in book.sheets():
                if sheet.nrows < 7 or sheet.ncols < 8 or any(
                    unicodedata.normalize("NFC", str(sheet.cell_value(int(cell[1:]) - 1,
                        ord(cell[0]) - ord("A"))).strip()) != expected
                    for cell, expected in REGISTER_HEADERS.items()
                ):
                    continue
                numbers = {_register_unsigned_integer(sheet.cell(row, 0), xlrd) for row in range(6, sheet.nrows)}
                metadata = source_metadata(path, storage_root, "application/vnd.ms-excel", "CADASTRAL_REGISTER")
                for number in sorted(value for value in numbers if value and not value.startswith("0")):
                    try:
                        records, _ = read_register(path, sheet.name, None, number)
                    except ValueError:
                        continue
                    yield metadata, sheet.name, number, records
        finally:
            book.release_resources()


def write_survey(args, payload):
    from shapely import from_wkt
    from shapely.geometry import mapping

    output = args.survey_output.resolve()
    original = args.storage_root.resolve(strict=True)
    repository = Path(__file__).resolve().parents[1]
    if output in (original, repository) or original in output.parents or repository in output.parents:
        raise ValueError("Kho khảo sát phải nằm ngoài dữ liệu gốc và repository.")
    sources = {}
    details = {}
    conflicts = set()
    geometries = {}

    def remember(metadata, kind):
        digest = metadata["sha256"]
        sources[digest] = dict(id=digest, label=metadata["name"], key=metadata["key"], kind=kind)
        return digest

    def collect(metadata, worksheet, sheet, parcels):
        digest = remember(metadata, "XLS")
        for parcel in parcels:
            number = parcel["number"]
            identifier = stable_id("survey-2014", sheet, number)
            if identifier in details:
                conflicts.add(identifier)
                continue
            fields = [dict(code=field["key"], label=field["label"], value=field["value"],
                           unit=field["unit"], source=digest, worksheet=worksheet, cell=field["cell"], raw=field["raw"])
                      for field in parcel["fields"]]
            detail = dict(id=identifier, sheet=sheet, parcel=number, fields=fields)
            if parcel.get("geometry") and fields:
                trace = parcel["geometry"]
                shape = from_wkt(trace["wkt"])
                if shape.is_valid and shape.area > 0:
                    geometries[identifier] = dict(id=identifier, extent=list(shape.bounds), geometry=mapping(shape))
                    detail["boundary"] = dict(source=remember(payload["cad"], "CAD"),
                        handles=trace["boundary_handles"], labels=trace["label_handles"])
            details[identifier] = detail

    collect(payload["workbook"], payload["sheet"], payload["sheet_number"], payload["parcels"])
    if args.register_directory:
        # Giữ tờ đã đối chiếu và cách ly mọi khóa bị lặp ở các tờ bổ sung.
        for workbook, sheet, number, records in survey_workbooks(args.register_directory, original):
            if number != payload["sheet_number"]:
                collect(workbook, sheet, number, records)
    sheets = {}
    used_sources = set()
    for identifier, detail in details.items():
        if identifier in conflicts:
            continue
        locator = sheets.setdefault(detail["sheet"], {})
        locator[detail["parcel"]] = identifier
        used_sources.update(field["source"] for field in detail["fields"])
        if detail.get("boundary"):
            used_sources.add(detail["boundary"]["source"])
        survey_json(output / "parcels" / (identifier + ".json"), detail)
    for sheet, mapping_by_number in sheets.items():
        survey_json(output / "sheets" / (sheet + ".json"), mapping_by_number)

    vector = [shape for identifier, shape in geometries.items() if identifier not in conflicts]
    survey_json(output / "vector.json", {"sha256": payload["cad"]["sha256"], "features": vector})
    survey_json(output / "survey-sources.json", {"sources": [sources[key] for key in sorted(used_sources)]})
    return {"survey_parcels": len(details) - len(conflicts), "survey_interactive": len(vector),
            "interactive_fields": sum(len(details[item["id"]]["fields"]) for item in vector),
            "excluded_conflicts": len(conflicts), "sheets": len(sheets)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--workbook", type=Path, help="File XLS gốc")
    inputs.add_argument("--inventory", type=Path, help="Kiểm kê chỉ đọc các tệp XLS cùng mẫu")
    parser.add_argument("--sheet-number", default="51", help="Số tờ ghi trong cột A")
    parser.add_argument("--sheet", default="Sheet1", help="Tên sheet chính xác trong XLS")
    parser.add_argument("--pilot", type=Path, help="CSV đối chiếu số thửa với dòng Excel")
    parser.add_argument("--cad", type=Path, help="DXF gốc để truy vết handle đường ranh")
    parser.add_argument("--polygons", type=Path, help="polygons_review.csv từ khảo sát tờ 51")
    parser.add_argument("--storage-root", type=Path, help="Kho gốc đã chứa các tệp, chế độ chỉ đọc")
    parser.add_argument("--geometry", action="store_true", help="Chuẩn bị CANDIDATE cho phiên bản đã duyệt CRS")
    parser.add_argument("--survey-output", type=Path, help="Kho khảo sát CAD gốc tách riêng")
    parser.add_argument("--register-directory", type=Path, help="Bổ sung sổ mục kê cùng mẫu cho tra cứu")
    parser.add_argument("--dry-run", action="store_true", help="Thống kê nguồn và ứng viên, không kết nối database")
    parser.add_argument("--apply", action="store_true", help="Nhập nháp vào database thử nghiệm")
    parser.add_argument("--database", choices=(TEST_DATABASE, "hlas_final_integration_test"), default=TEST_DATABASE)
    parser.add_argument("--port", type=int, help="Cổng PostgreSQL loopback của database thử nghiệm")
    parser.add_argument("--actor", type=UUID, help="UUID tài khoản ADMIN đang hoạt động")
    parser.add_argument("--version", type=UUID, help="UUID phiên bản CADASTRAL_2014 DRAFT có sẵn")
    args = parser.parse_args()
    if args.inventory:
        if args.apply or args.geometry or args.pilot or args.cad or args.polygons:
            parser.error("--inventory chỉ dùng để kiểm kê XLS.")
        print(json.dumps(inventory(args.inventory), ensure_ascii=False))
        return 0
    if not args.storage_root or not re.fullmatch(r"[1-9][0-9]{0,29}", args.sheet_number):
        parser.error("Cần kho gốc và số tờ hợp lệ.")
    if args.cad and (args.sheet_number != "51" or not args.pilot):
        parser.error("Truy vết CAD hiện chỉ hỗ trợ tờ 51 với CSV đối chiếu.")
    if args.survey_output and (args.apply or args.dry_run or not args.geometry or not args.cad):
        parser.error("Xuất khảo sát cần DXF, ranh đối chiếu và --geometry; không kết hợp ghi DB hoặc dry-run.")
    if args.register_directory and not args.survey_output:
        parser.error("--register-directory chỉ dùng với --survey-output.")
    if args.dry_run and args.apply:
        parser.error("Chọn dry-run hoặc apply.")
    if bool(args.cad) != bool(args.polygons) or (args.geometry and not args.cad):
        parser.error("Cần cả --cad và --polygons để truy vết hình học.")
    if args.apply and (not args.port or not 1 <= args.port <= 65535 or not args.version or not args.actor):
        parser.error("--apply cần cổng thử nghiệm, --version và --actor.")
    try:
        payload, report = build_payload(args)
        if args.survey_output:
            report.update(write_survey(args, payload))
            report["mode"] = "survey"
        print(json.dumps(report, ensure_ascii=False), flush=True)
        if args.apply:
            apply_to_postgis(payload, args.port, args.database)
    except (ValueError, OSError, ImportError) as error:
        print(f"DATA-01: {error}", file=sys.stderr)
        return 1
    return 0


IMPORT_SQL = r"""
DO $import$
DECLARE
    batch jsonb;
    target hlas.dataset_versions%ROWTYPE;
    source jsonb;
    original hlas.source_files%ROWTYPE;
    workbook_id uuid;
    cad_id uuid;
    sheet hlas.map_sheets%ROWTYPE;
    parcel jsonb;
    feature hlas.parcel_versions%ROWTYPE;
    field jsonb;
    definition hlas.attribute_definitions%ROWTYPE;
    attribute_record hlas.attribute_records%ROWTYPE;
    field_value jsonb;
    row_locator jsonb;
    boundary jsonb;
    region_id uuid;
    shape public.geometry;
BEGIN
    IF current_database() NOT IN ('hlas_data01_test', 'hlas_final_integration_test') THEN
        RAISE EXCEPTION 'Database đích phải là database thử nghiệm DATA-01 hoặc FINAL INTEGRATION.';
    END IF;
    SELECT convert_from(decode(encoded, 'base64'), 'UTF8')::jsonb INTO STRICT batch FROM pg_temp.data01_payload;
    IF NOT EXISTS (SELECT 1 FROM hlas.users WHERE id = (batch ->> 'actor')::uuid AND role = 'ADMIN' AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'Cần tài khoản quản trị đang hoạt động.';
    END IF;

    -- Tuần tự hóa lượt nhập và khóa phiên bản trước khi gắn các nguồn.
    PERFORM pg_advisory_xact_lock(hashtextextended('hlas-data01-sheet51', 0));
    SELECT v.* INTO target
    FROM hlas.dataset_versions v JOIN hlas.datasets d ON d.id = v.dataset_id
    WHERE v.id = (batch ->> 'version')::uuid AND v.status = 'DRAFT'
      AND d.code = 'CADASTRAL_2014' AND d.dataset_type = 'CADASTRAL' AND d.reference_year = 2014
    FOR UPDATE OF v;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Phiên bản đích phải là bản nháp địa chính 2014.';
    END IF;

    IF (batch ->> 'geometry')::boolean THEN
        IF (target.srid IS NOT NULL AND target.crs_verified_by IS NOT NULL AND target.crs_verified_at IS NOT NULL
            AND target.quality_metadata #>> '{data01_crs_review,cad_sha256}' = batch #>> '{cad,sha256}'
            AND target.quality_metadata #> '{data01_crs_review,srid}' = to_jsonb(target.srid)
            AND target.quality_metadata #>> '{data01_crs_review,axis_order}' = 'EAST_NORTH'
            AND jsonb_typeof(target.quality_metadata #> '{data01_crs_review,reference}') = 'string'
            AND btrim(target.quality_metadata #>> '{data01_crs_review,reference}') <> '') IS NOT TRUE THEN
            RAISE EXCEPTION 'Chưa có hồ sơ CRS đã duyệt khớp tệp DXF, SRID và thứ tự trục.';
        END IF;
    END IF;

    FOR source IN SELECT jsonb_array_elements(jsonb_build_array(batch -> 'workbook', batch -> 'cad'))
    LOOP
        IF source = 'null'::jsonb THEN CONTINUE; END IF;
        INSERT INTO hlas.source_files
            (original_name, storage_key, mime_type, size_bytes, sha256, document_type, file_kind, scope_type, created_by)
        VALUES (source ->> 'name', source ->> 'key', source ->> 'mime', (source ->> 'size')::bigint,
                source ->> 'sha256', source ->> 'type', 'ORIGINAL', 'BASE', (batch ->> 'actor')::uuid)
        ON CONFLICT (storage_key) DO NOTHING;

        SELECT * INTO STRICT original FROM hlas.source_files WHERE storage_key = source ->> 'key' FOR SHARE;
        IF original.sha256 <> source ->> 'sha256' OR original.size_bytes <> (source ->> 'size')::bigint
           OR original.mime_type <> source ->> 'mime' OR original.scope_type <> 'BASE'
           OR original.file_kind <> 'ORIGINAL' OR original.document_status = 'REVOKED' THEN
            RAISE EXCEPTION 'Nguồn trùng khóa lưu trữ nhưng sai nội dung hoặc đã thu hồi.';
        END IF;

        INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
        SELECT target.id, original.id, 'ORIGINAL'
        WHERE NOT EXISTS (SELECT 1 FROM hlas.dataset_sources
            WHERE dataset_version_id = target.id AND source_file_id = original.id AND source_role = 'ORIGINAL');
        IF source = batch -> 'workbook' THEN workbook_id := original.id;
        ELSE cad_id := original.id;
        END IF;
    END LOOP;

    SELECT * INTO sheet FROM hlas.map_sheets WHERE dataset_version_id = target.id AND sheet_number = batch ->> 'sheet_number';
    IF NOT FOUND THEN
        INSERT INTO hlas.map_sheets (dataset_version_id, sheet_number, source_file_id)
        VALUES (target.id, batch ->> 'sheet_number', workbook_id) RETURNING * INTO sheet;
    ELSIF sheet.source_file_id <> workbook_id AND (cad_id IS NULL OR sheet.source_file_id <> cad_id) THEN
        RAISE EXCEPTION 'Tờ địa chính đã tồn tại với nguồn khác.';
    END IF;

    FOR parcel IN SELECT jsonb_array_elements(batch -> 'parcels')
    LOOP
        SELECT * INTO feature FROM hlas.parcel_versions
        WHERE dataset_version_id = target.id AND map_sheet_id = sheet.id AND parcel_number = parcel ->> 'number';
        IF NOT FOUND THEN
            INSERT INTO hlas.parcels (id, dataset_id)
            VALUES ((parcel ->> 'parcel_id')::uuid, target.dataset_id) ON CONFLICT (id) DO NOTHING;
            INSERT INTO hlas.parcel_versions (id, parcel_id, dataset_id, dataset_version_id, map_sheet_id, parcel_number)
            VALUES ((parcel ->> 'version_id')::uuid, (parcel ->> 'parcel_id')::uuid, target.dataset_id,
                    target.id, sheet.id, parcel ->> 'number') RETURNING * INTO feature;
        ELSIF feature.id <> (parcel ->> 'version_id')::uuid THEN
            RAISE EXCEPTION 'Thửa đã tồn tại từ một luồng nhập khác, cần đối chiếu trước.';
        END IF;

        FOR field IN SELECT jsonb_array_elements(parcel -> 'fields')
        LOOP
            INSERT INTO hlas.attribute_definitions (code, display_name, value_type, unit)
            VALUES (field ->> 'key', field ->> 'label', field ->> 'value_type', field ->> 'unit')
            ON CONFLICT (code) DO NOTHING;
            SELECT * INTO STRICT definition FROM hlas.attribute_definitions WHERE code = field ->> 'key';
            IF definition.value_type <> field ->> 'value_type' OR definition.unit IS DISTINCT FROM field ->> 'unit'
               OR NOT definition.active THEN
                RAISE EXCEPTION 'Định nghĩa thuộc tính hiện có khác hợp đồng nhập.';
            END IF;
            IF definition.value_type = 'DECIMAL' THEN
                field_value := to_jsonb((field ->> 'value')::numeric);
            ELSE
                field_value := field -> 'value';
            END IF;
            SELECT * INTO attribute_record FROM hlas.attribute_records WHERE id = (field ->> 'record_id')::uuid;
            IF NOT FOUND THEN
                INSERT INTO hlas.attribute_records
                    (id, definition_id, parcel_version_id, value, raw_value, assertion_type, created_by)
                VALUES ((field ->> 'record_id')::uuid, definition.id, feature.id, field_value,
                        field ->> 'raw', 'DOCUMENT_RECORDED', (batch ->> 'actor')::uuid)
                RETURNING * INTO attribute_record;
            ELSIF attribute_record.parcel_version_id <> feature.id OR attribute_record.definition_id <> definition.id
               OR attribute_record.value IS DISTINCT FROM field_value OR attribute_record.raw_value IS DISTINCT FROM field ->> 'raw'
               OR attribute_record.assertion_type <> 'DOCUMENT_RECORDED' THEN
                RAISE EXCEPTION 'Thuộc tính đã đổi, cần phiên bản mới thay vì ghi đè.';
            END IF;

            row_locator := jsonb_build_object('v', 1, 'sheet', batch ->> 'sheet',
                'row', (substring(field ->> 'cell' from '[0-9]+$'))::integer, 'range', field ->> 'cell');
            SELECT id INTO region_id FROM hlas.source_regions
            WHERE source_file_id = workbook_id AND locator_type = 'EXCEL_CELL' AND locator = row_locator
            ORDER BY id LIMIT 1;
            IF NOT FOUND THEN
                INSERT INTO hlas.source_regions (source_file_id, locator_type, locator, extraction_method, created_by)
                VALUES (workbook_id, 'EXCEL_CELL', row_locator, 'PARSER', (batch ->> 'actor')::uuid)
                RETURNING id INTO region_id;
            END IF;
            INSERT INTO hlas.evidence_links
                (attribute_record_id, source_region_id, relation_type, created_by)
            SELECT attribute_record.id, region_id, 'SUPPORTS', (batch ->> 'actor')::uuid
            WHERE NOT EXISTS (SELECT 1 FROM hlas.evidence_links
                WHERE attribute_record_id = attribute_record.id AND source_region_id = region_id AND relation_type = 'SUPPORTS');
        END LOOP;

        IF parcel ? 'geometry' THEN
            shape := public.ST_Multi(public.ST_GeomFromText(parcel #>> '{geometry,wkt}', target.srid));
            IF public.ST_IsEmpty(shape) OR NOT public.ST_IsValid(shape) OR public.ST_Area(shape) <= 0 THEN
                RAISE EXCEPTION 'Polygon nguồn không hợp lệ.';
            END IF;
            boundary := jsonb_build_object('v', 1, 'entity_handles', parcel #> '{geometry,boundary_handles}',
                'label_handles', parcel #> '{geometry,label_handles}');
            SELECT id INTO region_id FROM hlas.source_regions
            WHERE source_file_id = cad_id AND locator_type = 'CAD_ENTITY' AND locator = boundary
            ORDER BY id LIMIT 1;
            IF NOT FOUND THEN
                INSERT INTO hlas.source_regions (source_file_id, locator_type, locator, extraction_method, created_by)
                VALUES (cad_id, 'CAD_ENTITY', boundary, 'PARSER', (batch ->> 'actor')::uuid) RETURNING id INTO region_id;
            END IF;

            IF feature.geometry_status = 'NOT_DIGITIZED' THEN
                UPDATE hlas.parcel_versions SET geometry = shape, srid = target.srid,
                    geometry_status = 'CANDIDATE', source_region_id = region_id WHERE id = feature.id;
            ELSIF feature.srid IS DISTINCT FROM target.srid OR feature.source_region_id IS DISTINCT FROM region_id
                OR NOT public.ST_Equals(feature.geometry, shape) THEN
                RAISE EXCEPTION 'Hình học hoặc nguồn ranh đã thay đổi, cần phiên bản mới.';
            END IF;
        END IF;
    END LOOP;
END;
$import$;
COMMIT;
"""


if __name__ == "__main__":
    raise SystemExit(main())
