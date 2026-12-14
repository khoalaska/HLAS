"""Tách vùng kín trên scan 1997; lưu ứng viên và gói hiệu chỉnh QGIS từng tờ."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import csv
from hashlib import file_digest
import io
import json
from pathlib import Path
import re
import subprocess
import unicodedata
from uuid import NAMESPACE_URL, uuid5


PROCESS_VERSION = 2


def save(path, value):
    from index_registers_1997 import save_json
    save_json(path, value)


def normalized(value):
    value = unicodedata.normalize("NFD", value.casefold().replace("đ", "d"))
    return "".join(character for character in value if not unicodedata.combining(character))


def register_lines(history):
    index = defaultdict(list)
    for row in json.loads(history.read_text(encoding="utf-8"))["records"]:
        text = normalized(row["text"])
        sheet = re.search(r"\bto(?:\s+(?:ban do|so))?\s*[:.]?\s*(f[-0-9a-z]+|[0-9]+)\b", text)
        parcel = re.search(r"\bthua(?:\s+dat)?(?:\s+so)?\s*[:.]?\s*([0-9]+)\b", text)
        if sheet and parcel:
            index[sheet[1], str(int(parcel[1]))].append(row)
    return index


def recognize(image, executable):
    command = [str(executable), "stdin", "stdout", "--psm", "11", "tsv"]
    data = io.BytesIO()
    image.save(data, format="PNG")
    result = subprocess.run(command, input=data.getvalue(), capture_output=True,
                            timeout=85, check=True)
    labels = []
    for row in csv.DictReader(io.StringIO(result.stdout.decode("utf-8")), delimiter="\t"):
        text = row["text"].strip()
        if not re.fullmatch(r"[1-9][0-9]{0,3}", text) or float(row["conf"]) < 50:
            continue
        x, y, w, h = (int(row[key]) for key in ("left", "top", "width", "height"))
        if w and h and h <= 50:
            labels.append((text, x, y, w, h))
    return labels


def enclosed_faces(image, labels):
    from PIL import ImageChops, ImageDraw, ImageFilter, ImageOps

    darkness = ImageChops.subtract(image.filter(ImageFilter.BoxBlur(9)), image)
    ink = darkness.point(lambda pixel: 255 if pixel >= 9 else 0)
    closed = ink.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
    mask = ImageOps.invert(closed).convert("I")
    pixels = mask.load()
    width, height = mask.size
    groups = {}
    color = 256
    for label in labels:
        _, x, y, w, h = label
        middle_x, middle_y = x + w // 2, y + h // 2
        anchors = [(middle_x, y - 2), (middle_x, y + h + 2),
                   (x - 2, middle_y), (x + w + 2, middle_y)]
        anchors = [(px, py) for px, py in anchors if 0 < px < width - 1 and 0 < py < height - 1]
        filled = {pixels[point] for point in anchors if pixels[point] not in (0, 255)}
        if not filled:
            white = [point for point in anchors if pixels[point] == 255]
            if not white:
                continue
            ImageDraw.floodfill(mask, white[0], color)
            filled = {color}
            color += 1
        for shade in filled:
            groups.setdefault(shade, []).append(label)
    # Tạo ứng viên chưa đọc số thửa để tránh phụ thuộc hoàn toàn vào OCR nhãn.
    for y in range(65, height - 65, 27):
        for x in range(65, width - 65, 27):
            if pixels[x, y] == 255:
                ImageDraw.floodfill(mask, (x, y), color)
                groups[color] = [(None, x, y, 0, 0)]
                color += 1
    edges = defaultdict(set)
    boundary = set()
    for y in range(height):
        for x in range(width):
            shade = pixels[x, y]
            if shade not in groups or len(groups[shade]) != 1:
                continue
            if x in (0, width - 1) or y in (0, height - 1):
                boundary.add(shade)
                continue
            if pixels[x, y - 1] != shade:
                edges[shade].add(((x, y), (x + 1, y)))
            if pixels[x + 1, y] != shade:
                edges[shade].add(((x + 1, y), (x + 1, y + 1)))
            if pixels[x, y + 1] != shade:
                edges[shade].add(((x + 1, y + 1), (x, y + 1)))
            if pixels[x - 1, y] != shade:
                edges[shade].add(((x, y + 1), (x, y)))
    for shade, segments in edges.items():
        if shade in boundary or not 16 <= len(segments) <= 3500:
            continue
        loops = rings(segments)
        # Các vòng con có thể là chữ in hoặc lỗ thật. Giữ nguyên để người duyệt phân biệt.
        if loops:
            yield groups[shade][0], loops


def rings(segments):
    adjacency = defaultdict(list)
    for a, b in segments:
        adjacency[a].append(b)
    if any(len(targets) != 1 for targets in adjacency.values()):
        return []
    loops = []
    while adjacency:
        start = next(iter(adjacency))
        vertex = start
        ring = [start]
        while vertex in adjacency:
            vertex = adjacency.pop(vertex)[0]
            ring.append(vertex)
            if vertex == start:
                break
        if ring[-1] != start or len(ring) < 5:
            return []
        loops.append(ring)
    return sorted(loops, key=lambda ring: abs(sum(a[0] * b[1] - b[0] * a[1]
                                                    for a, b in zip(ring, ring[1:]))), reverse=True)


def scan_file(path, executable, index, output):
    import pymupdf
    from PIL import Image, ImageOps

    with path.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
    map_id = digest
    checkpoint = output / "scans" / (map_id + ".json")
    review = output / "qgis" / (map_id + ".geojson")
    if is_complete(output, digest):
        return json.loads(checkpoint.read_text(encoding="utf-8"))["report"]
    rows = []
    counts = Counter()
    with pymupdf.open(path) as reader:
        for number, page in enumerate(reader, 1):
            scale = 2300 / max(page.rect.width, page.rect.height)
            pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csGRAY)
            image = Image.frombytes("L", (pixmap.width, pixmap.height), pixmap.samples)
            try:
                labels = recognize(ImageOps.autocontrast(image, cutoff=1), executable)
            except (subprocess.TimeoutExpired, subprocess.CalledProcessError, ValueError):
                counts["pages_failed"] += 1
                labels = []
            counts.update(pages=1, labels=len(labels))
            # Kho tương tác dùng một mặt phẳng ảnh. Các trang khác vẫn được kiểm kê.
            if number != 1:
                continue
            for (parcel, x, y, w, h), loops in enclosed_faces(image, labels):
                proof = index.get((path.stem.casefold(), parcel), [])
                uid = str(uuid5(NAMESPACE_URL, f"hlas:scan:{digest}:{number}:{x}:{y}:{parcel}"))
                coordinates = [[[point[0], pixmap.height - point[1]] for point in ring] for ring in loops]
                rows.append({"id": uid, "kind": "PARCEL", "state": "CANDIDATE",
                             "geometry": {"type": "Polygon", "coordinates": coordinates},
                             "detail": {"id": uid, "sheet": path.stem, "parcel": parcel, "fields": [],
                                        "geometryStatus": "CANDIDATE",
                                        "scan": {"id": digest, "page": number, "width": pixmap.width,
                                                 "height": pixmap.height,
                                                 "bbox": [x / pixmap.width, y / pixmap.height,
                                                          (x+w) / pixmap.width, (y+h) / pixmap.height]},
                                        "registerCandidates": proof[:5]}})
                counts["candidate_matches"] += bool(proof)
    counts["candidate_polygons"] = len(rows)
    counts["corroborated"] = 0
    features = [{"type": "Feature", "geometry": row["geometry"], "properties": {
        "id": row["id"], "sheet": row["detail"]["sheet"], "parcel": row["detail"]["parcel"],
        "source": digest, "page": 1, "reviewed": False, "reviewer": "", "registerFields": "[]",
        "locator": json.dumps(row["detail"]["scan"])}}
        for row in rows]
    save(review, {"type": "FeatureCollection", "name": "review_local_pixels", "features": features,
                  "coordinateSpace": "LOCAL_SCAN_PIXELS"})
    report = dict(counts)
    save(checkpoint, {"year": 1997, "mapId": map_id, "label": path.stem, "version": PROCESS_VERSION,
                      "source": digest, "rows": rows, "report": report})
    return report


def pilot_p3(root):
    """Kiểm tra nguồn và nạp lớp P3 được chủ dự án chuẩn bị theo tọa độ ảnh."""
    import sqlite3

    from shapely import from_wkb, from_wkt
    from shapely.geometry import Point, mapping

    bundle = root.parent / "HLAS_1997_P3_MVP"
    manifest_path = bundle / "P3_review_manifest.json"
    if not manifest_path.is_file():
        return None
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if (manifest["sheet"], manifest["year"], manifest["status"]) != ("P3", 1997, "REVIEW_ONLY"):
        raise ValueError("Gói P3 thiếu trạng thái rà soát.")
    scan = manifest["map_source"]
    register = manifest["register_source"]
    orig = root.parents[1] / "original"
    archive = orig / scan["archive_member"]
    if archive.resolve().parent != (orig / "cadastral-1997").resolve():
        raise ValueError("Nguồn scan P3 ngoài danh mục.")
    catalogue = json.loads((root.parent / "HLAS_SURVEY" / "history-sources.json").read_text(encoding="utf-8"))
    sources = {item["id"]: item for item in catalogue["sources"]}
    register_path = orig / sources[register["sha256"]]["key"]
    if register_path.resolve().parent != (orig / "registers-1997").resolve():
        raise ValueError("Nguồn sổ P3 ngoài danh mục.")
    for path, expected in ((archive, scan["sha256"]), (bundle / "P3.pdf", scan["sha256"]),
                           (register_path, register["sha256"])):
        with path.open("rb") as stream:
            if file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError("SHA-256 P3 khác nguồn gốc.")
    with sqlite3.connect((bundle / "P3_review.gpkg").resolve().as_uri() + "?mode=ro", uri=True) as package:
        evidence = dict(package.execute("SELECT CAST(parcel AS TEXT),geom FROM parcels_review WHERE sheet='P3' AND year=1997"))
    allowed = {"4", "5", "6", "7", "9", "10", "11", "12", "15"}
    width = scan["render_width_px"]
    height = scan["render_height_px"]
    rows = []
    shapes = []
    seen = set()
    for record in manifest["parcels"]:
        parcel = str(record["parcel"])
        if (parcel not in allowed or parcel in seen or not record["map_register_number_area_match"]
                or record["map_sha256"] != scan["sha256"] or record["register_sha256"] != register["sha256"]
                or record["map_pdf_page"] != scan["page"] or record["register_pdf_page"] != register["pdf_page_1_based"]
                or record["land_code_raw"] != "T" or record["owner_name"] is not None
                or record["crs_verified"] or record["history_link_verified"] or record["ledger_area_m2"] <= 0):
            raise ValueError("Thiếu căn cứ hoặc dữ liệu P3 vượt phạm vi được duyệt.")
        seen.add(parcel)
        bbox = record["register_bbox_normalized"]
        label_box = record["map_label_bbox_normalized"]
        for bounds in (bbox, label_box):
            if len(bounds) != 4 or not all(0 <= value <= 1 for value in bounds) or bounds[0] >= bounds[2] or bounds[1] >= bounds[3]:
                raise ValueError("Locator P3 ngoài trang.")
        shape = from_wkt(record["polygon_wkt"])
        stored = evidence[parcel]
        envelope_words = {0: 0, 1: 4, 2: 6, 3: 6, 4: 8}[(stored[3] >> 1) & 7]
        label_point = Point((label_box[0] + label_box[2]) * width / 2, -(label_box[1] + label_box[3]) * height / 2)
        if (shape.geom_type != "Polygon" or not shape.is_valid or shape.is_empty or shape.area <= 0
                or not shape.equals_exact(from_wkb(stored[8 + 8 * envelope_words:]), 1e-6)
                or not shape.contains(label_point)):
            raise ValueError("Ranh hoặc nhãn P3 không khớp dữ liệu đối chứng.")
        if any(shape.relate_pattern(other, "T********") for other in shapes):
            raise ValueError("Polygon P3 chồng phần trong.")
        shapes.append(shape)
        uid = str(uuid5(NAMESPACE_URL, "hlas:p3:review:" + scan["sha256"] + ":" + parcel))
        locator = {"source": register["sha256"], "page": register["pdf_page_1_based"],
                   "printedPage": register["printed_page"], "bbox": bbox}
        fields = [
            dict(locator, code="REGISTER_CURRENT_AREA_M2", label="Diện tích ghi trong sổ 1997",
                 value=str(record["ledger_area_m2"]), unit="m²"),
            dict(locator, code="REGISTER_CURRENT_LAND_TYPE", label="Mã đất ghi trong sổ 1997",
                 value=record["land_code_raw"], unit=None),
        ]
        detail = {"id": uid, "sheet": "P3", "parcel": parcel, "fields": fields, "geometryStatus": "CANDIDATE",
                  "reviewPilot": True, "scan": {"id": scan["sha256"], "page": scan["page"],
                  "width": width, "height": height, "bbox": label_box}}
        rows.append({"id": uid, "kind": "PARCEL", "state": "CANDIDATE", "geometry": mapping(shape), "detail": detail})
    if seen != allowed or set(evidence) != allowed:
        raise ValueError("Phạm vi P3 không đủ đúng 9 thửa.")
    return {"year": 1997, "mapId": scan["sha256"], "label": "P3 · Rà soát",
            "source": scan["sha256"], "reviewPilot": True, "report": {"candidate_polygons": len(rows)},
            "rows": rows}


def reviewed_rows(root, source):
    path = root / "qgis" / (source["mapId"] + ".reviewed.gpkg")
    if not path.is_file():
        return source["rows"]
    allowed = json.loads((root.parent / "HLAS_SURVEY" / "history-sources.json").read_text(encoding="utf-8"))
    documents = {item["id"] for item in allowed["sources"] if item["kind"] == "PDF"}
    export = subprocess.run(["ogr2ogr", "-f", "GeoJSON", "/vsistdout/", str(path), "candidates"],
                            capture_output=True, check=True, timeout=90)
    work = json.loads(export.stdout)
    rows = {record["id"]: record for record in source["rows"]}
    assigned = set()
    for patch in work["features"]:
        info = patch["properties"]
        if info.get("reviewed") is not True:
            continue
        previous = rows.get(info.get("id"))
        if previous is None or previous["state"] != "CANDIDATE" or not str(info.get("reviewer", "")).strip():
            raise ValueError("Thiếu ứng viên gốc hoặc người đối chứng.")
        detail = previous["detail"]
        scan = detail["scan"]
        if info.get("source") != scan["id"] or info.get("page") != scan["page"]:
            raise ValueError("Bản sửa phải giữ đúng bản scan và trang gốc.")
        parcel = str(info["parcel"])
        if not re.fullmatch(r"[0-9]{1,10}", parcel) or parcel in assigned:
            raise ValueError("Số thửa đối chứng sai hoặc trùng.")
        geometry = patch["geometry"]
        if geometry["type"] != "Polygon" or not geometry["coordinates"]:
            raise ValueError("Ranh đối chứng phải là polygon theo pixel của tờ.")
        for ring in geometry["coordinates"]:
            if len(ring) < 4 or ring[0] != ring[-1] or any(
                    len(point) != 2 or not 0 <= point[0] <= scan["width"] or not 0 <= point[1] <= scan["height"]
                    for point in ring):
                raise ValueError("Ranh dẫn xuất nằm ngoài bản scan hoặc chưa đóng.")
        fields = info.get("registerFields")
        if isinstance(fields, str):
            fields = json.loads(fields)
        if not isinstance(fields, list) or not fields:
            raise ValueError("Thiếu chứng cứ từ sổ gốc.")
        used = set()
        for field in fields:
            bbox = field.get("bbox")
            if (field.get("source") not in documents or type(field.get("page")) is not int or not 1 <= field["page"] <= 391
                    or not isinstance(bbox, list) or len(bbox) != 4
                    or not all(type(value) in (int, float) and 0 <= value <= 1 for value in bbox)
                    or bbox[0] >= bbox[2] or bbox[1] >= bbox[3]
                    or not isinstance(field.get("value"), str) or not field["value"].strip()
                    or not isinstance(field.get("label"), str) or not field["label"].strip()
                    or not isinstance(field.get("code"), str) or field["code"] in used):
                raise ValueError("Locator hoặc trường đối chứng không hợp lệ.")
            used.add(field["code"])
            page = root.parent / "HLAS_SURVEY" / "history-pages" / field["source"] / f'{field["page"]:04}.json'
            if not page.is_file():
                raise ValueError("Trang sổ không thuộc hồ sơ OCR gốc.")
        assigned.add(parcel)
        verified = dict(detail, parcel=parcel, fields=fields, reviewedBy=info["reviewer"],
                        geometryStatus="CORROBORATED")
        rows[previous["id"]] = dict(previous, geometry=geometry, state="CORROBORATED", detail=verified)
    return list(rows.values())


def export_qgis_layers(output):
    def convert(source):
        target = source.with_suffix(".gpkg")
        if target.is_file() and target.stat().st_mtime_ns >= source.stat().st_mtime_ns:
            return
        import tempfile
        with tempfile.TemporaryDirectory(dir=target.parent) as working:
            folder = Path(working)
            layers = json.loads(source.read_text(encoding="utf-8"))
            for feature in layers["features"]:
                feature["properties"].setdefault("reviewer", "")
                feature["properties"].setdefault("registerFields", "[]")
            input_path = folder / "local-pixels.geojson"
            save(input_path, layers)
            export_path = folder / "local-pixels.gpkg"
            subprocess.run(["ogr2ogr", "-f", "GPKG", "-a_srs", "NONE", str(export_path), str(input_path),
                            "-nln", "candidates"], capture_output=True, timeout=60, check=True)
            export_path.replace(target)

    paths = [path for path in (output / "qgis").glob("*.geojson") if path.stat().st_size > 300]
    with ThreadPoolExecutor(max_workers=3) as workers:
        list(workers.map(convert, paths))


def is_complete(output, digest):
    checkpoint = output / "scans" / (digest + ".json")
    review = output / "qgis" / (digest + ".geojson")
    return checkpoint.is_file() and review.is_file() and (
        json.loads(checkpoint.read_text(encoding="utf-8")).get("version") == PROCESS_VERSION)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scans", type=Path, required=True)
    parser.add_argument("--history", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--tesseract", type=Path, required=True)
    parser.add_argument("--batch-size", type=int, default=68)
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 68 or args.output.resolve().name != "HLAS_CADASTRAL_VECTOR":
        parser.error("Chọn kho vector riêng và lô tối đa 68 tờ.")
    source = args.scans.resolve(strict=True)
    output = args.output.resolve()
    if source == output or source in output.parents or output in source.parents:
        parser.error("Kho ghi phải tách khỏi thư mục scan gốc.")
    index = register_lines(args.history)
    paths = sorted(source.glob("*.pdf"))
    remaining = []
    seen = set()
    for path in paths:
        with path.open("rb") as stream:
            digest = file_digest(stream, "sha256").hexdigest()
        if digest in seen:
            continue
        seen.add(digest)
        if not is_complete(output, digest):
            remaining.append(path)
    with ThreadPoolExecutor(max_workers=3) as workers:
        for _ in workers.map(lambda path: scan_file(path, args.tesseract, index, output),
                             remaining[:args.batch_size]):
            pass
    results = Counter()
    files = list((output / "scans").glob("*.json"))
    for file in files:
        data = json.loads(file.read_text(encoding="utf-8"))
        if data.get("version") == PROCESS_VERSION:
            results.update(data["report"])
            results["scans_completed"] += 1
            reviewed = reviewed_rows(output, data)
            accepted = sum(row["state"] == "CORROBORATED" for row in reviewed)
            results["reviewed_polygons"] += accepted
            results["usable_sheets"] += bool(accepted)
            results["review_missing_number"] += sum(not row["detail"].get("parcel") for row in reviewed)
            results["review_missing_source_match"] += sum(bool(row["detail"].get("parcel"))
                and row["state"] == "CANDIDATE" and not row["detail"].get("registerCandidates") for row in reviewed)
    results.update(scan_files=len(paths), duplicate_files=len(paths) - len(seen), exact_register_keys=len(index))
    export_qgis_layers(output)
    print(json.dumps(results))


if __name__ == "__main__":
    main()
