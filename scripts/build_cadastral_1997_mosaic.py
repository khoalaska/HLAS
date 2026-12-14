"""Kiểm định và dựng bản ghép 1997 trên lưới in của tài liệu nguồn."""
import argparse
from collections import Counter, defaultdict, deque
from hashlib import file_digest
import io
import json
import math
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageOps
import pymupdf


OPPOSITE = {"N": "S", "NE": "SW", "E": "W", "SE": "NW",
            "S": "N", "SW": "NE", "W": "E", "NW": "SE"}
DIRECTIONS = {"N": (0, 1), "NE": (1, 1), "E": (1, 0), "SE": (1, -1),
              "S": (0, -1), "SW": (-1, -1), "W": (-1, 0), "NW": (-1, 1)}
TILE_SIZE = 256


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2), encoding="utf-8")


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def pair(values):
    if len(values) != 2 or not all(type(value) in (int, float) and math.isfinite(value) for value in values):
        raise ValueError("Cặp tọa độ phải có hai số hữu hạn.")
    return tuple(values)


def box(values):
    x0, y0 = pair(values[:2])
    x1, y1 = pair(values[2:])
    if x0 >= x1 or y0 >= y1:
        raise ValueError("Vùng ảnh không có kích thước dương.")
    return x0, y0, x1, y1


def pdf_image(page, scale=1.0, clip=None):
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), clip=clip,
                             colorspace=pymupdf.csGRAY, alpha=False)
    return Image.frombytes("L", (pixmap.width, pixmap.height), pixmap.samples)


def crop_region(page, fractions, max_width=1700):
    width, height = page.rect.br
    left, top, right, bottom = fractions
    region = pymupdf.Rect(left * width, top * height, right * width, bottom * height)
    preview = ImageOps.autocontrast(pdf_image(page, min(5, max_width / region.width), region), cutoff=1)
    return region, preview


def recognize_region(image, tesseract):
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    result = subprocess.run([tesseract, "stdin", "stdout", "--psm", "11", "-l", "eng", "tsv"],
                            input=buffer.getvalue(), capture_output=True, timeout=15, check=True)
    words = []
    for line in result.stdout.decode("utf-8", errors="replace").splitlines()[1:]:
        columns = line.split("\t", 11)
        if len(columns) == 12 and columns[0] == "5" and columns[11].strip():
            words.append({"text": columns[11], "pixelBox": [int(x) for x in columns[6:10]],
                          "confidence": float(columns[10])})
    return words


def save_contact_sheets(output, entries):
    sheet_width, sheet_height = 4, 3
    columns, rows = 535, 420
    page_size = sheet_width * sheet_height
    for start in range(0, len(entries), page_size):
        batch = entries[start:start + page_size]
        with Image.new("RGB", (columns * sheet_width, rows * math.ceil(len(batch) / sheet_width)), "white") as contact:
            draw = ImageDraw.Draw(contact)
            for index, (digest, entry) in enumerate(batch):
                x, y = index % sheet_width * columns, index // sheet_width * rows
                label = entry["files"][0].encode("ascii", "replace").decode()
                draw.text((x + 5, y + 6), f"{start + index + 1:02d}  {label}  {digest[:8]}", fill="black")
                with Image.open(output / "diagram-candidates" / f"{digest}.png") as thumbnail:
                    thumbnail.thumbnail((columns - 14, rows - 25))
                    contact.paste(thumbnail, (x + 5, y + 24))
            contact.save(output / f"contact-{start // page_size + 1:02d}.jpg", quality=92)


def inspect_regions(page, folder, digest, tesseract):
    # Chỉ nhận dạng các dải phục vụ bản ghép, bảo toàn vùng và từ OCR thô.
    regions = {
        "diagram": (.63, .006, .995, .31),
        "scale": (.27, .84, .73, .985),
        "gridNorth": (.03, .036, .975, .31),
        "gridSouth": (.03, .76, .975, .978),
        "gridWest": (.025, .07, .105, .939),
        "gridEast": (.895, .07, .978, .939),
    }
    entry = {}
    for purpose, bounds in regions.items():
        location, image = crop_region(page, bounds, 1450 if purpose in ("diagram", "scale") else 1800)
        if purpose == "diagram":
            path = folder / "diagram-candidates" / f"{digest}.png"
        else:
            path = folder / "source-regions" / f"{digest}-{purpose}.png"
        image.save(path)
        inspection = {"pdfBox": list(location), "size": list(image.size), "path": path.relative_to(folder).as_posix()}
        if purpose in ("diagram", "scale"):
            try:
                inspection["tokens"] = recognize_region(image, tesseract)
                inspection["state"] = "OCR_HINTS" if inspection["tokens"] else "OCR_EMPTY"
            except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
                inspection.update(state="OCR_FAILED", tokens=[])
        entry[purpose] = inspection
    return entry


def inventory(pdf_root, output, tesseract):
    by_digest = defaultdict(list)
    for path in sorted(pdf_root.glob("*.pdf")):
        by_digest[sha256(path)].append(path)
    if not by_digest:
        raise ValueError("Không tìm thấy PDF nguồn.")
    if tesseract:
        (output / "diagram-candidates").mkdir(exist_ok=True)
        (output / "source-regions").mkdir(exist_ok=True)
    sheets = {}
    for digest, paths in by_digest.items():
        with pymupdf.open(paths[0]) as pdf:
            page = pdf[0]
            width, height = page.rect.br
            sheet = {"files": [path.name for path in paths], "page": 1, "size": [width, height],
                     "pdfRotation": page.rotation, "pageCount": len(pdf), "diagramStatus": "NOT_REVIEWED"}
            if tesseract:
                regions = inspect_regions(page, output, digest, tesseract)
                sheet.update(regions=regions, diagramStatus=regions["diagram"]["state"])
            sheets[digest] = sheet
    if tesseract:
        save_contact_sheets(output, list(sheets.items()))
    return sheets


def graph(sheets):
    labels = {spec["label"]: name for name, spec in sheets.items()}
    if len(labels) != len(sheets):
        raise ValueError("Số hiệu trùng trong bộ sơ đồ đã đọc.")
    links = defaultdict(set)
    report = []
    for digest, spec in sheets.items():
        for direction, neighbor in sorted(spec["neighbors"].items()):
            if direction not in OPPOSITE:
                raise ValueError(f"Hướng không hợp lệ cho tờ {spec['label']}.")
            other = labels.get(neighbor)
            if other is None:
                state = "MISSING_OR_UNREVIEWED"
            elif other == digest:
                state = "CONFLICT"
            elif sheets[other]["scale"] != spec["scale"]:
                state = "DIFFERENT_SCALE"
            elif spec.get("series") and sheets[other].get("series") and spec["series"] != sheets[other]["series"]:
                state = "DIFFERENT_SERIES"
            else:
                reverse = sheets[other]["neighbors"].get(OPPOSITE[direction])
                if reverse is None and spec["label"] not in sheets[other]["neighbors"].values():
                    state = "REVERSE_UNREAD"
                elif reverse != spec["label"]:
                    state = "CONFLICT"
                else:
                    state = "RECIPROCAL"
                    links[digest].add(other)
            report.append({"source": digest, "target": other, "label": neighbor, "direction": direction,
                           "state": state})
    return report, connected_components(sheets, links)


def connected_components(sheets, links):
    unseen = set(sheets)
    components = []
    while unseen:
        start = min(unseen)
        unseen.remove(start)
        component = [start]
        queue = deque([start])
        while queue:
            current = queue.popleft()
            for other in sorted(links.get(current, set()) & unseen):
                unseen.remove(other)
                component.append(other)
                queue.append(other)
        components.append(component)
    return components


def transform(matrix, point):
    x, y = point
    a, b, c, d, e, f = matrix
    return a * x + b * y + c, d * x + e * y + f


def affine(controls):
    if len(controls) < 3:
        raise ValueError("Affine cần ít nhất ba điểm nắn chỉnh.")
    source = [pair(entry["pdf"]) for entry in controls]
    target = [pair(entry["grid"]) for entry in controls]
    mean_x, mean_y = (sum(axis) / len(source) for axis in zip(*source))
    centered = [(x - mean_x, y - mean_y) for x, y in source]
    xx = sum(x * x for x, _ in centered)
    xy = sum(x * y for x, y in centered)
    yy = sum(y * y for _, y in centered)
    det = xx * yy - xy * xy
    if det <= xx * yy * 1e-10:
        raise ValueError("Điểm nắn chỉnh không phủ hai chiều.")
    coefficient = []
    for axis in zip(*target):
        mean = sum(axis) / len(axis)
        tx = sum(x * (value - mean) for (x, _), value in zip(centered, axis))
        ty = sum(y * (value - mean) for (_, y), value in zip(centered, axis))
        left = (tx * yy - ty * xy) / det
        right = (ty * xx - tx * xy) / det
        coefficient.extend((left, right, mean - left * mean_x - right * mean_y))
    return coefficient


def similarity(controls):
    if len(controls) < 2:
        raise ValueError("Similarity cần ít nhất hai điểm nắn chỉnh.")
    source = [(x, -y) for x, y in (pair(entry["pdf"]) for entry in controls)]
    target = [pair(entry["grid"]) for entry in controls]
    mx, my = (sum(axis) / len(axis) for axis in zip(*source))
    mu, mv = (sum(axis) / len(axis) for axis in zip(*target))
    centered = [(x - mx, y - my) for x, y in source]
    sq = sum(x * x + y * y for x, y in centered)
    if sq <= 0:
        raise ValueError("Điểm nắn chỉnh trùng vị trí.")
    a = sum(x * (u - mu) + y * (v - mv)
            for (x, y), (u, v) in zip(centered, target)) / sq
    b = sum(x * (v - mv) - y * (u - mu)
            for (x, y), (u, v) in zip(centered, target)) / sq
    return a, b, mu - a * mx + b * my, b, -a, mv - b * mx - a * my


def measure(matrix, points):
    residuals = [{"id": point["id"], "error": math.dist(transform(matrix, pair(point["pdf"])), pair(point["grid"]))}
                 for point in points]
    errors = [residual["error"] for residual in residuals]
    return {"points": residuals, "rmse": math.sqrt(sum(error ** 2 for error in errors) / len(errors)),
            "max": max(errors)}


def valid_frame(frame):
    points = [pair(point) for point in frame]
    edges = [(x2 - x1, y2 - y1) for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1])]
    turns = [dx1 * dy2 - dy1 * dx2 for (dx1, dy1), (dx2, dy2) in zip(edges, edges[1:] + edges[:1])]
    return all(turn > 0 for turn in turns) or all(turn < 0 for turn in turns)


def calibrate(spec, review):
    fit, independent = spec["fit"], spec["check"]
    portal = spec["frame"]
    if len(portal) != 4 or not valid_frame(portal):
        raise ValueError("Cần bốn góc theo thứ tự quanh khung trong, tạo tứ giác lồi.")
    if len(independent) < 2:
        raise ValueError("Cần ít nhất hai điểm kiểm tra độc lập.")
    ids = [point["id"] for point in fit + independent]
    source = [pair(point["pdf"]) for point in fit + independent]
    target = [pair(point["grid"]) for point in fit + independent]
    if len(set(ids)) != len(ids) or len(set(source)) != len(source) or len(set(target)) != len(target):
        raise ValueError("Điểm nắn chỉnh và kiểm tra không được trùng.")
    limit = review["plotToleranceMm"] * spec["scale"] * review["gridUnitsPerMetre"] / 1000
    if not math.isfinite(limit) or limit <= 0 or not review.get("toleranceBasis"):
        raise ValueError("Cần ngưỡng và căn cứ sai số in.")
    models = []
    for solver in (similarity, affine):
        if solver is affine and len(fit) < 3:
            break
        matrix = solver(fit)
        a, b, _, d, e, _ = matrix
        if a * e - b * d >= 0:
            raise ValueError("Phép chuyển từ trục ảnh sang lưới bị lật sai.")
        check = measure(matrix, independent)
        result = {"model": solver.__name__, "matrix": matrix, "fit": measure(matrix, fit), "check": check,
                  "limit": limit, "state": "GRID_CHECKED" if check["max"] <= limit else "EXCEEDS_TOLERANCE"}
        models.append({"model": result["model"], "checkRmse": check["rmse"], "checkMax": check["max"]})
        if result["state"] == "GRID_CHECKED":
            break
    result["models"] = models
    result["frame"] = [transform(matrix, pair(point)) for point in portal]
    result["sourceFrame"] = portal
    if result["state"] == "GRID_CHECKED" and review.get("qualityGateApproved") is not True:
        result["state"] = "TOLERANCE_NOT_APPROVED"
    return result


def scan_diagram_previews(output, sources, specs, pdf_root):
    proofs = output / "diagrams"
    proofs.mkdir(exist_ok=True)
    for digest, spec in specs.items():
        src = sources[digest]
        x0, y0, x1, y1 = box(spec["diagramBox"])
        width, height = src["size"]
        if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
            raise ValueError("Locator sơ đồ nằm ngoài trang.")
        with pymupdf.open(pdf_root / src["files"][0]) as pdf:
            pdf_image(pdf[0], min(4, 1200 / (x1 - x0)), pymupdf.Rect(x0, y0, x1, y1)).save(
                proofs / f"{digest}.png")


def review_calibrations(specs, review):
    fits = {}
    for digest, spec in specs.items():
        if not spec.get("fit"):
            continue
        try:
            fits[digest] = calibrate(spec, review)
        except (KeyError, TypeError, ValueError) as failure:
            # Lỗi của một mảnh không chặn kiểm tra các mảnh khác.
            fits[digest] = {"state": "REVIEW", "issue": str(failure)}
    return fits


def sheet_states(sources, specs, edges, fits, placed):
    reciprocal = {edge["source"] for edge in edges if edge["state"] == "RECIPROCAL"}
    disputed = {edge["source"] for edge in edges if edge["state"] == "CONFLICT"}
    states = {}
    for digest, source in sources.items():
        spec = specs.get(digest)
        fit = fits.get(digest)
        if digest in placed:
            state = "MOSAIC_INCLUDED"
        elif digest in disputed or fit and fit["state"] != "GRID_CHECKED":
            state = "REVIEW"
        elif fit:
            state = "TRANSFORM_CHECKED"
        elif digest in reciprocal:
            state = "ADJACENCY_CHECKED"
        elif spec:
            state = "DIAGRAM_READ"
        else:
            state = "OCR_HINTS" if source["diagramStatus"] == "OCR_HINTS" else "NOT_REVIEWED"
        states[digest] = state
    return states


def approved_component(review, sources, specs, fits, edges):
    selected = set(review.get("include", []))
    if not selected:
        return [], []
    if len(selected) < 2 or not selected <= specs.keys():
        raise ValueError("Chọn ít nhất hai mảnh đã đọc sơ đồ để dựng mosaic.")
    links = defaultdict(set)
    measured = []
    reviewed_edges = {frozenset((edge["from"], edge["to"])): edge for edge in review.get("seams", [])}
    calibrated = {digest for digest, fit in fits.items() if "matrix" in fit}
    for edge in edges:
        left, right = edge["source"], edge["target"]
        if edge["state"] != "RECIPROCAL" or left not in selected or right not in selected or left >= right:
            continue
        links[left].add(right)
        links[right].add(left)
        if not {left, right} <= calibrated:
            measured.append({"from": left, "to": right, "state": "MISSING_CALIBRATION"})
            continue
        proof = reviewed_edges.get(frozenset((left, right)))
        distances = []
        if proof and proof.get("visualObservation") and len(proof.get("checks", [])) >= 2:
            checks = proof["checks"]
            first, second = proof["from"], proof["to"]
            used = {digest: {tuple(point["pdf"]) for point in specs[digest]["fit"]} for digest in (first, second)}
            unique = len({tuple(check["fromPdf"]) for check in checks}) == len(checks) and len(
                {tuple(check["toPdf"]) for check in checks}) == len(checks)
            if unique and all(tuple(item[f"{key}Pdf"]) not in used[digest] for item in checks
                              for key, digest in (("from", first), ("to", second))):
                distances = [math.dist(transform(fits[first]["matrix"], pair(item["fromPdf"])),
                                       transform(fits[second]["matrix"], pair(item["toPdf"]))) for item in checks]
        state = "SEAM_NOT_VERIFIED"
        limit = min(fits[left]["limit"], fits[right]["limit"])
        # Dùng cùng lưới gốc cho mọi mảnh để kiểm tra cả hướng và vòng khép kín.
        if distances and max(distances) <= limit and all(fits[digest]["state"] == "GRID_CHECKED"
                                                         for digest in (left, right)):
            direction = DIRECTIONS[edge["direction"]]
            centers = [transform(fits[digest]["matrix"], tuple(size / 2 for size in sources[digest]["size"]))
                       for digest in (left, right)]
            delta = tuple(to - start for start, to in zip(*centers))
            if all(sign == 0 or sign * step > 0 for sign, step in zip(direction, delta)):
                state = "SEAM_CHECKED"
        measured.append({"from": left, "to": right, "errors": distances, "limit": limit, "state": state})
    blocked = [edge for edge in measured if edge["state"] != "SEAM_CHECKED"]
    blocked.extend({"from": edge["source"], "to": edge["target"], "state": "CONFLICTING_ADJACENCY"}
                   for edge in edges if edge["state"] == "CONFLICT")
    ready = []
    for cluster in connected_components(selected, links):
        members = set(cluster)
        if len(cluster) >= 2 and not any({e["from"], e["to"]} <= members for e in blocked):
            ready.append(sorted(cluster))
    # Má»™t gÃ³i chá»‰ chá»©a má»™t cá»¥m trong má»™t lÆ°á»›i, giá»¯ cÃ¡c cá»¥m khÃ¡c Ä‘á»ƒ kiá»ƒm Ä‘á»‹nh riÃªng.
    ready.sort(key=lambda cluster: (-len(cluster), cluster))
    measured.extend(item for item in blocked if item["state"] == "CONFLICTING_ADJACENCY"
                    and {item["from"], item["to"]} <= selected)
    return (ready[0] if ready else []), measured


def inside(point, frame):
    px, py = point
    sides = [(x2 - x1) * (py - y1) - (y2 - y1) * (px - x1)
             for (x1, y1), (x2, y2) in zip(frame, frame[1:] + frame[:1])]
    return all(side >= 0 for side in sides) or all(side <= 0 for side in sides)


def reproject_row(row, fit, size):
    geometry = row["geometry"]
    if row["kind"] != "PARCEL" or not geometry or geometry["type"] not in ("Polygon", "MultiPolygon"):
        return None
    scan = row["detail"]["scan"]
    xfactor = size[0] / scan["width"]
    yfactor = size[1] / scan["height"]

    coordinates = geometry["coordinates"]
    polygon = geometry["type"] == "Polygon"
    rings = [coordinates] if polygon else coordinates
    positions = [[[(x * xfactor, (scan["height"] - y) * yfactor) for x, y in ring]
                  for ring in shape] for shape in rings]
    # Loại khỏi bản ghép nếu hình cắt qua mép giấy, bảo toàn nguyên bản để rà soát.
    if any(not inside(point, fit["sourceFrame"]) for shape in positions for ring in shape for point in ring):
        return None
    fitted = [[[transform(fit["matrix"], point) for point in ring] for ring in shape] for shape in positions]
    if polygon:
        fitted = fitted[0]
    return {**row, "geometry": {**geometry, "coordinates": fitted},
            "detail": {**row["detail"], "alignmentStatus": fit["state"], "sourceMapId": scan["id"]}}


def extent(points):
    xs, ys = zip(*points)
    return min(xs), min(ys), max(xs), max(ys)


def inverse(matrix):
    a, b, c, d, e, f = matrix
    det = a * e - b * d
    if abs(det) < 1e-12:
        raise ValueError("Phép chuyển không khả nghịch.")
    return e / det, -b / det, (b * f - e * c) / det, -d / det, a / det, (d * c - a * f) / det


def raster_tiles(output, pdf_root, sources, specs, fits, included):
    footprint = extent(point for digest in included for point in fits[digest]["frame"])
    resolutions = [4, 2, 1, .5, .25, .125]
    origin = [footprint[0], footprint[3]]
    for digest in included:
        src = sources[digest]
        with pymupdf.open(pdf_root / src["files"][0]) as doc:
            scan = pdf_image(doc[0], min(2, 3800 / max(src["size"]))).convert("RGBA")
        scale_x, scale_y = (pixels / points for pixels, points in zip(scan.size, src["size"]))
        mask = Image.new("L", scan.size)
        ImageDraw.Draw(mask).polygon([(x * scale_x, y * scale_y) for x, y in specs[digest]["frame"]], fill=255)
        scan.putalpha(mask)
        a, b, c, d, e, f = inverse(fits[digest]["matrix"])
        x0, y0, x1, y1 = extent(fits[digest]["frame"])
        for zoom, res in enumerate(resolutions):
            span = TILE_SIZE * res
            start_x, start_y = int((x0 - origin[0]) / span), int((origin[1] - y1) / span)
            end_x, end_y = int((x1 - origin[0]) / span), int((origin[1] - y0) / span)
            for ix in range(start_x, end_x + 1):
                for iy in range(start_y, end_y + 1):
                    left, top = origin[0] + ix * span, origin[1] - iy * span
                    sampled = scan.transform((TILE_SIZE, TILE_SIZE), Image.Transform.AFFINE,
                                             (a * res * scale_x, -b * res * scale_x,
                                              (a * left + b * top + c) * scale_x,
                                              d * res * scale_y, -e * res * scale_y,
                                              (d * left + e * top + f) * scale_y),
                                             Image.Resampling.BILINEAR)
                    if not sampled.getbbox():
                        continue
                    path = output / "tiles" / str(zoom) / str(ix) / f"{iy}.png"
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if path.exists():
                        with Image.open(path) as previous:
                            sampled = Image.alpha_composite(sampled, previous.convert("RGBA"))
                    sampled.save(path)
    return {"extent": footprint, "origin": origin, "resolutions": resolutions, "tileSize": TILE_SIZE,
            "tileCount": sum(1 for _ in (output / "tiles").rglob("*.png"))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scans", type=Path, required=True)
    parser.add_argument("--vectors", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--review", type=Path)
    parser.add_argument("--tesseract")
    parser.add_argument("--render", action="store_true")
    arguments = parser.parse_args()
    scans, output, vectors = arguments.scans.resolve(strict=True), arguments.output.resolve(), arguments.vectors.resolve(strict=True)
    if output.is_relative_to(scans) or output.is_relative_to(vectors / "scans"):
        parser.error("Kết quả dẫn xuất phải nằm ngoài thư mục nguồn.")
    if output.exists():
        parser.error("Chọn thư mục phiên bản mới để bảo toàn kết quả trước.")
    if arguments.render and not arguments.review:
        parser.error("Cần sơ đồ và điểm kiểm tra đã đối chứng trước khi dựng tile.")
    output.mkdir(parents=True)
    sources = inventory(scans, output, arguments.tesseract)
    manifest = {"formatVersion": 1, "coordinateSystem": "LOCAL_PRINTED_GRID", "verifiedCrs": None,
                "status": "INVENTORY", "sources": sources, "sourceCount": len(sources), "included": []}
    if arguments.review:
        review = read_json(arguments.review)
        specs = review["sheets"]
        if not specs.keys() <= sources.keys():
            parser.error("Bộ đối chứng chứa SHA-256 không thuộc kho nguồn.")
        scan_diagram_previews(output, sources, specs, scans)
        edges, components = graph(specs)
        fits = review_calibrations(specs, review)
        included, seams = approved_component(review, sources, specs, fits, edges)
        rows = []
        if included and arguments.render:
            raster = raster_tiles(output, scans, sources, specs, fits, included)
            for digest in included:
                doc = read_json(vectors / "scans" / f"{digest}.json")
                original = doc["rows"]
                if digest == review.get("reviewedPilotSha256"):
                    from digitize_cadastral_1997 import pilot_p3
                    accepted = pilot_p3(vectors)
                    if not accepted or accepted["source"] != digest:
                        raise ValueError("Gói P3 không khớp nguồn scan.")
                    historic = {row["detail"]["parcel"] for row in accepted["rows"]}
                    original = [row for row in original if row["detail"]["parcel"] not in historic] + accepted["rows"]
                rows.extend(fitted for row in original if (fitted := reproject_row(row, fits[digest], sources[digest]["size"])))
            release_sha = sha256(arguments.review)
            write_json(output / "vectors.json", {"year": 1997, "mapId": release_sha, "label": "Bản ghép 1997",
                                                "source": release_sha, "datasetVersion": output.name, "rows": rows,
                                                "report": {"mosaic": True, "sourceCount": len(included)},
                                                "mosaic": raster})
            manifest["raster"] = raster
        manifest.update(status="BUILT" if included and arguments.render else "REVIEW",
                        reviewed=specs, graph=edges, components=components, calibration=fits, seams=seams,
                        included=included if arguments.render else [], eligible=included, vectorCount=len(rows),
                        reviewSha256=sha256(arguments.review),
                        sheetStates=sheet_states(sources, specs, edges, fits, manifest.get("included", [])))
    write_json(output / "manifest.json", manifest)
    print(json.dumps({key: manifest[key] for key in ("status", "sourceCount", "included")}, ensure_ascii=True))
    if arguments.render and manifest["status"] != "BUILT":
        raise SystemExit(2)


if __name__ == "__main__":
    main()
