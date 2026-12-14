"""Tạo thư viện bản đồ nguồn ngoài repo. Chạy build bằng Python có ezdxf.
Python phục vụ tile cần PyMuPDF và Pillow. Tất cả tọa độ vẫn là tọa độ CAD gốc.
"""
import argparse
from contextlib import closing
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile

TILE_SIZE = 512
DETAIL_RESOLUTION = 0.08
BUILDER_VERSION = 1
MAX_ZOOM = 16
GROUPS = {
    "CADASTRAL_2014": ("cadastral-2014", "HaAn_2014_2015.dxf"),
    "GENERAL_PLANNING": ("planning", "QHC thị xã năm 2023.dxf"),
    "ZONING_PLANNING": ("planning", "QHSDD_PK125_QY0808_DTL.dxf"),
    "LAND_USE_PLANNING": ("planning", "Quy hoạch sử dụng đất - 2021 - 2030 - QUANGYEN (12.03.2025).dxf"),
}
SCHEMA = """
CREATE TABLE drawing(id INTEGER PRIMARY KEY, rank INTEGER NOT NULL, color TEXT NOT NULL,
    weight REAL NOT NULL, style TEXT NOT NULL, path TEXT NOT NULL, size REAL NOT NULL);
CREATE VIRTUAL TABLE bounds USING rtree(id, west, east, south, north);
CREATE TABLE metadata(json TEXT NOT NULL);
"""


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def atomic_output(target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".building-", delete=False) as temp:
        return Path(temp.name)


def write_json(path, data):
    temp = atomic_output(path)
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def index_document(source, database, digest):
    import ezdxf
    from ezdxf.addons import iterdxf
    from ezdxf.addons.drawing import Frontend, RenderContext
    from ezdxf.addons.drawing.backend import Backend
    from ezdxf.addons.drawing.config import BackgroundPolicy, Configuration, ImagePolicy
    from ezdxf.path import Command

    class IndexedBackend(Backend):
        def __init__(self, connection, order):
            super().__init__()
            self.connection = connection
            self.order = order
            self.origin = None
            self.features = []
            self.envelopes = []
            self.count = 0
            self.extent = [math.inf, math.inf, -math.inf, -math.inf]

        def set_background(self, color):
            pass

        def clear(self):
            if self.count:
                raise RuntimeError("Không thể xóa một phần chỉ mục đang xây dựng")

        def coordinate(self, point):
            return f"{point.x - self.origin[0]:.4f} {self.origin[1] - point.y:.4f}"

        def add(self, rectangles, write_path, properties, style):
            west = min(rect[0].x for rect in rectangles)
            south = min(rect[0].y for rect in rectangles)
            east = max(rect[1].x for rect in rectangles)
            north = max(rect[1].y for rect in rectangles)
            if not all(math.isfinite(value) and abs(value) <= 1e9 for value in (west, south, east, north)):
                raise ValueError("Tọa độ CAD không hữu hạn hoặc ngoài miền hỗ trợ")
            if self.origin is None:
                self.origin = [round(west), round(north)]
            self.extent = [min(self.extent[0], west), min(self.extent[1], south),
                           max(self.extent[2], east), max(self.extent[3], north)]
            self.count += 1
            sort_handle = self.order.get(properties.handle, properties.handle)
            rank = int(sort_handle or "1", 16) or 2**62
            color = properties.color if re.fullmatch(r"#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?", properties.color) else "#FFFFFF"
            self.features.append((self.count, rank, color, properties.lineweight, style,
                                  write_path(), max(east - west, north - south)))
            self.envelopes.append((self.count, west - self.origin[0], east - self.origin[0],
                                   south - self.origin[1], north - self.origin[1]))
            if len(self.features) >= 4096:
                self.flush()

        def flush(self):
            self.connection.executemany("INSERT INTO drawing VALUES(?,?,?,?,?,?,?)", self.features)
            self.connection.executemany("INSERT INTO bounds VALUES(?,?,?,?,?)", self.envelopes)
            self.features.clear()
            self.envelopes.clear()

        def draw_path(self, path, properties):
            if len(path):
                self.add([path.extents()], lambda: self.path_commands(path), properties, "stroke")

        def path_commands(self, path):
            commands = ["M " + self.coordinate(path.start)]
            for command in path.commands():
                if command.type == Command.LINE_TO:
                    commands.append("L " + self.coordinate(command.end))
                elif command.type == Command.MOVE_TO:
                    commands.append("M " + self.coordinate(command.end))
                elif command.type == Command.CURVE3_TO:
                    commands.append("Q " + self.coordinate(command.ctrl) + " " + self.coordinate(command.end))
                elif command.type == Command.CURVE4_TO:
                    commands.append("C " + self.coordinate(command.ctrl1) + " " + self.coordinate(command.ctrl2)
                                    + " " + self.coordinate(command.end))
            return " ".join(commands)

        def draw_point(self, pos, properties):
            self.add([(pos, pos)], lambda: self.coordinate(pos), properties, "point")

        def draw_line(self, start, end, properties):
            from ezdxf.math import Vec2
            box = (Vec2(min(start.x, end.x), min(start.y, end.y)),
                   Vec2(max(start.x, end.x), max(start.y, end.y)))
            self.add([box], lambda: "M " + self.coordinate(start) + " L " + self.coordinate(end),
                     properties, "stroke")

        def draw_filled_polygon(self, points, properties):
            if len(points) >= 3:
                self.add([points.extents()],
                         lambda: "M " + " L ".join(map(self.coordinate, points.vertices())) + " Z",
                         properties, "fill")

        def draw_filled_paths(self, paths, properties):
            closed = [path for path in paths if len(path)]
            if closed:
                self.add([path.extents() for path in closed],
                         lambda: " ".join(self.path_commands(path) + " Z" for path in closed),
                         properties, "fill")

        def draw_image(self, image_data, properties):
            # Chỉ phục vụ nội dung vector trong bản CAD, không đọc ảnh ngoài.
            return

    temp = atomic_output(database)
    try:
        with tempfile.TemporaryDirectory(dir=database.parent) as directory:
            frame = Path(directory) / "context.dxf"
            reader = iterdxf.opendxf(source)
            try:
                reader.export(frame).close()
                document = ezdxf.readfile(frame)
                modelspace = document.modelspace()
                with closing(sqlite3.connect(temp)) as connection:
                    connection.executescript(SCHEMA)
                    connection.execute("PRAGMA cache_size=-32768")
                    with connection:
                        backend = IndexedBackend(connection, dict(modelspace.get_redraw_order()))
                        frontend = Frontend(RenderContext(document), backend, config=Configuration(
                            background_policy=BackgroundPolicy.BLACK, image_policy=ImagePolicy.IGNORE,
                            hatching_timeout=4, lineweight_scaling=0.5,
                        ))
                        frontend.draw_layout(modelspace, finalize=False)

                        def entities():
                            for number, entity in enumerate(reader.modelspace(), start=1):
                                # Giữ BLOCK, kiểu chữ và thuộc tính lớp trong ngữ cảnh gốc.
                                entity.doc = document
                                finish = entity.post_load_hook(document)
                                if finish is not None:
                                    finish()
                                if number % 100000 == 0:
                                    print(f"{source.stem}: {number} đối tượng", flush=True)
                                yield entity

                        frontend.draw_entities(entities())
                        backend.flush()
                        west, south, east, north = backend.extent
                        if not backend.origin or west >= east or south >= north:
                            raise ValueError("Không lấy được phạm vi hình vẽ CAD")
                        span = max(east - west, north - south) * 1.005
                        zoom = min(MAX_ZOOM, max(0, math.ceil(math.log2(span / TILE_SIZE / DETAIL_RESOLUTION))))
                        meta = dict(extent=backend.extent, origin=backend.origin, span=span,
                                    gridWest=west - span * .002, gridNorth=north + span * .002,
                                    maxZoom=zoom, revision=digest, version=BUILDER_VERSION)
                        connection.execute("INSERT INTO metadata VALUES(?)", (json.dumps(meta),))
                        print(f"{source.stem}: {backend.count} nét vẽ, z0–{zoom}", flush=True)
            finally:
                reader.close()
        temp.replace(database)
        return meta
    finally:
        temp.unlink(missing_ok=True)


def read_metadata(database):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        return json.loads(connection.execute("SELECT json FROM metadata").fetchone()[0])


def tile_name(directory, z, x, y):
    return directory / "tiles" / str(z) / str(x) / (str(y) + ".png")


def valid_tile(path):
    from PIL import Image
    try:
        with Image.open(path) as image:
            if image.format != "PNG" or image.size != (TILE_SIZE, TILE_SIZE):
                return False
            image.verify()
        return True
    except (OSError, SyntaxError):
        return False


def render_tile(directory, z, x, y):
    import pymupdf
    from PIL import Image

    database = directory / "drawing.sqlite"
    metadata = read_metadata(database)
    if not 0 <= z <= metadata["maxZoom"] or not (0 <= x < 2**z and 0 <= y < 2**z):
        raise ValueError("Chỉ số tile không hợp lệ")
    output = tile_name(directory, z, x, y)
    if valid_tile(output):
        return
    span = metadata["span"] / 2**z
    resolution = span / TILE_SIZE
    west = metadata["gridWest"] - metadata["origin"][0] + x * span
    north = metadata["gridNorth"] - metadata["origin"][1] - y * span
    padding = 2 * resolution
    image = Image.new("RGBA", (TILE_SIZE, TILE_SIZE), "#000000")
    header = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{TILE_SIZE}" height="{TILE_SIZE}" '
              f'viewBox="{west:.7f} {-north:.7f} {span:.7f} {span:.7f}">')

    def composite(parts):
        if not parts:
            return
        svg = (header + "".join(parts) + "</svg>").encode("utf-8")
        with pymupdf.open(stream=svg, filetype="svg") as drawing:
            pixmap = drawing[0].get_pixmap(alpha=True)
            overlay = Image.frombytes("RGBa", (pixmap.width, pixmap.height), pixmap.samples).convert("RGBA")
            image.alpha_composite(overlay)

    parts = []
    byte_count = 0
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        connection.execute("PRAGMA cache_size=-16384")
        connection.execute("PRAGMA temp_store=FILE")
        cursor = connection.execute("""
            SELECT drawing.color, drawing.weight, drawing.style, drawing.path
            FROM bounds CROSS JOIN drawing ON drawing.id = bounds.id
            WHERE bounds.west <= ? AND bounds.east >= ? AND bounds.south <= ? AND bounds.north >= ?
              AND (drawing.size >= ? OR drawing.style = 'point')
            ORDER BY drawing.rank, drawing.id
            """, (west + span + padding, west - padding, north + padding, north - span - padding, resolution * .23))
        for color, weight, style, path in cursor:
            opacity = int(color[7:9], 16) / 255 if len(color) == 9 else 1
            if style == "point":
                cx, cy = path.split()
                element = f'<circle cx="{cx}" cy="{cy}" r="{resolution / 2}" fill="{color[:7]}" opacity="{opacity}"/>'
            elif style == "fill":
                element = f'<path d="{path}" fill="{color[:7]}" fill-rule="evenodd" opacity="{opacity}"/>'
            else:
                width = min(2.5, max(0.65, weight * 1.25)) * resolution
                element = (f'<path d="{path}" fill="none" stroke="{color[:7]}" stroke-width="{width:.7f}" '
                           f'stroke-linejoin="round" opacity="{opacity}"/>')
            parts.append(element)
            byte_count += len(element)
            if byte_count >= 1024 * 1024:
                composite(parts)
                parts.clear()
                byte_count = 0
        composite(parts)
    temp = atomic_output(output)
    try:
        image.convert("RGB").save(temp, "PNG", compress_level=3)
        temp.replace(output)
    finally:
        temp.unlink(missing_ok=True)


def scans(original, output):
    result = []
    for source in sorted((original / "cadastral-1997").glob("*.pdf")):
        # Chỉ đưa các bản quét có số hiệu tờ thuộc thư mục nguồn địa chính.
        if not re.fullmatch(r"[A-Za-z](?:[0-9]{1,3}|-[0-9]+(?:-[^\W_]+)+)", source.stem):
            print(f"Bỏ qua tên tờ không hợp lệ: {source.name}", flush=True)
            continue
        with source.open("rb") as stream:
            if not stream.read(5) == b"%PDF-":
                print(f"Bỏ qua tờ không có định dạng PDF: {source.name}", flush=True)
                continue
        digest = sha256(source)
        path = output / "scans" / (digest + ".pdf")
        if not path.is_file() or sha256(path) != digest:
            temp = atomic_output(path)
            try:
                shutil.copyfile(source, temp)
                temp.replace(path)
            finally:
                temp.unlink(missing_ok=True)
        result.append(dict(id=digest, label=source.stem))
    return result


def pilot_metadata(pilot, sources):
    if pilot is None:
        return None
    data = json.loads((pilot / "pilot_manifest.json").read_text(encoding="utf-8-sig"))
    if data["status"] != "REVIEW_ONLY_NOT_PUBLISHED":
        raise ValueError("Trạng thái hồ sơ căn chỉnh không hợp lệ")
    window = data["sources"][0]["extent"]
    candidates = {}
    for entry in data["sources"]:
        group = entry["group"]
        if group not in GROUPS or entry["report"] != group + ".json":
            raise ValueError("Tệp đối chứng không thuộc danh mục CAD")
        report = json.loads((pilot / (group + ".json")).read_text(encoding="utf-8-sig"))
        if report["extent"] != window or report["group"] != entry["group"]:
            raise ValueError("Các raster đối chứng không cùng cửa sổ khảo sát")
        source = sources.get(entry["group"])
        if not source or source["revision"].split("-", 1)[1] != report["sha256"]:
            continue
        candidates[entry["group"]] = [
            dict(handle=item["handle"], intersection=item["intersection"]) for item in report["hatch_candidates"]
        ]
    if "CADASTRAL_2014" not in candidates:
        return None
    target = data["target"]
    return dict(extent=window, groups=list(candidates), target=target["coordinates"], sheet=str(target["sheet_new"]),
                parcel=str(target["parcel_new"]), candidates=candidates)


def build(args):
    original = args.original.resolve(strict=True)
    output = args.output.resolve()
    repository = Path(__file__).resolve().parents[1]
    if output == original or original in output.parents or output == repository or repository in output.parents:
        raise ValueError("Thư viện cần thư mục dẫn xuất riêng")
    output.mkdir(parents=True, exist_ok=True)
    manifest_path = output / "catalogue.json"
    previous = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    sources = {item["group"]: item for item in previous.get("sources", [])}
    for group, (folder, filename) in GROUPS.items():
        if args.group and group not in args.group:
            continue
        source = original / folder / filename
        digest = sha256(source)
        revision = f"v{BUILDER_VERSION}-{digest}"
        directory = output / group / revision
        directory.mkdir(parents=True, exist_ok=True)
        database = directory / "drawing.sqlite"
        metadata = read_metadata(database) if database.is_file() else index_document(source, database, digest)
        for zoom in range(min(args.warm_zoom, metadata["maxZoom"]) + 1):
            for x in range(2**zoom):
                for y in range(2**zoom):
                    subprocess.run([str(args.renderer), __file__, "tile", str(directory),
                                    str(zoom), str(x), str(y)], check=True, timeout=120)
        sources[group] = {key: metadata[key] for key in ("extent", "span", "gridWest", "gridNorth", "maxZoom")}
        sources[group].update(group=group, revision=revision)
        pilot = pilot_metadata(args.pilot, sources)
        if pilot and group in pilot["groups"]:
            west, south, east, north = pilot["extent"]
            level = min(metadata["maxZoom"], max(0, math.floor(math.log2(metadata["span"] / 650))))
            step = metadata["span"] / 2**level
            x = math.floor(((west + east) / 2 - metadata["gridWest"]) / step)
            y = math.floor((metadata["gridNorth"] - (south + north) / 2) / step)
            if 0 <= x < 2**level and 0 <= y < 2**level:
                subprocess.run([str(args.renderer), __file__, "tile", str(directory),
                                str(level), str(x), str(y)], check=True, timeout=120)
                sources[group]["preview"] = [level, x, y]
        write_json(manifest_path, dict(sources=list(sources.values()), scans=previous.get("scans", []),
                                       pilot=pilot_metadata(args.pilot, sources)))
        print(f"Sẵn sàng {group}", flush=True)
    write_json(manifest_path, dict(sources=list(sources.values()), scans=scans(original, output),
                                   pilot=pilot_metadata(args.pilot, sources)))


def demo_tiles(catalogue, vector_data):
    from itertools import product

    def polygon_points(geometry):
        rings = geometry["coordinates"]
        if geometry["type"] == "MultiPolygon":
            return [point for polygon in rings for ring in polygon for point in ring]
        if geometry["type"] == "Polygon":
            return [point for ring in rings for point in ring]
        raise ValueError("Cần hình học thửa dạng polygon.")

    parcels = [row for row in vector_data["rows"] if row["kind"] == "PARCEL"
               and row["state"] == "CORROBORATED" and str(row["detail"]["sheet"]) == "51"]
    if len(parcels) != 99:
        raise ValueError("Thiếu lớp vector 99 thửa tờ 51.")
    points = [p for row in parcels for p in polygon_points(row["geometry"])]
    focus = catalogue["pilot"]["extent"]
    centers = [
        ((min(p[0] for p in points) + max(p[0] for p in points)) / 2,
         (min(p[1] for p in points) + max(p[1] for p in points)) / 2),
        ((focus[0] + focus[2]) / 2, (focus[1] + focus[3]) / 2),
    ]
    if {source["group"] for source in catalogue["sources"]} != set(GROUPS):
        raise ValueError("Cần đủ bốn nguồn CAD.")
    for source in catalogue["sources"]:
        if not re.fullmatch(r"v[0-9]{1,4}-[a-f0-9]{64}", source["revision"]):
            raise ValueError("Phiên bản nguồn CAD không hợp lệ.")
        max_demo_zoom = min(source["maxZoom"], max(0, math.ceil(math.log2(source["span"] / (TILE_SIZE * .18)))))
        tiles = {(0, 0, 0)}
        if source.get("preview"):
            tiles.add(tuple(source["preview"]))
        for zoom in range(1, max_demo_zoom + 1):
            side = source["span"] / 2**zoom
            # Giữ toàn cảnh ở zoom thấp và quanh hai khu vực trình diễn ở zoom cao.
            if zoom <= 2:
                tiles.update((zoom, x, y) for x, y in product(range(2**zoom), repeat=2))
                continue
            radius = min(12_000, max(155, side * 1.30))
            for east, north in centers:
                x0 = max(0, math.floor((east - radius - source["gridWest"]) / side))
                x1 = min(2**zoom - 1, math.floor((east + radius - source["gridWest"]) / side))
                y0 = max(0, math.floor((source["gridNorth"] - north - radius) / side))
                y1 = min(2**zoom - 1, math.floor((source["gridNorth"] - north + radius) / side))
                tiles.update((zoom, x, y) for x, y in product(range(x0, x1 + 1), range(y0, y1 + 1)))
        yield source, sorted(tiles)


def check_demo_p3(root, manifest, catalogue):
    from PIL import Image

    if manifest["year"] != 1997 or manifest["sheet"] != "P3" or manifest["status"] != "REVIEW_ONLY":
        raise ValueError("Thiếu gói scan P3 dùng để rà soát.")
    scan = manifest["map_source"]
    digest = scan["sha256"]
    if (not re.fullmatch(r"[a-f0-9]{64}", digest) or len(manifest["parcels"]) != 9
            or not any(entry["id"] == digest for entry in catalogue["scans"])):
        raise ValueError("Scan P3 chưa khớp danh mục và 9 vùng tương tác.")
    if sha256(root / "scans" / (digest + ".pdf")) != digest:
        raise ValueError("PDF P3 chưa khớp nguồn.")
    with Image.open(root / "scans" / (digest + ".png")) as image:
        if image.format != "PNG" or image.size != (scan["render_width_px"], scan["render_height_px"]):
            raise ValueError("Ảnh nền P3 chưa khớp tọa độ pixel.")
        image.verify()


def prepare_demo_tile(job):
    directory, coords = job
    render_tile(directory, *coords)
    if not valid_tile(tile_name(directory, *coords)):
        raise ValueError(f'Tile chưa hợp lệ: {directory.parent.name} {coords}')


def sheet51_cache(args):
    from concurrent.futures import ProcessPoolExecutor

    root = args.library.resolve(strict=True)
    catalogue = json.loads((root / "catalogue.json").read_text(encoding="utf-8"))
    source = next(source for source in catalogue["sources"] if source["group"] == "CADASTRAL_2014")
    vector_data = json.loads(args.release.read_text(encoding="utf-8"))
    if vector_data["source"] != source["revision"].split("-", 1)[1]:
        raise ValueError("Gói vector và thư viện tile khác nguồn CAD.")
    west, south, east, north = vector_data["report"]["deepReview"]["51"]["cadExtent"]
    margin = 160
    directory = (root / source["group"] / source["revision"]).resolve(strict=True)
    if not directory.is_relative_to(root):
        raise ValueError("Nguồn CAD ngoài thư viện.")
    max_zoom = min(source["maxZoom"], max(0, math.ceil(math.log2(source["span"] / (TILE_SIZE * .18)))))
    jobs = []
    total = 0
    for zoom in range(max_zoom + 1):
        side = source["span"] / 2**zoom
        grid_west, grid_north = source["gridWest"], source["gridNorth"]
        min_x = max(0, math.floor((west - margin - grid_west) / side))
        max_x = min(2**zoom - 1, math.floor((east + margin - grid_west) / side))
        min_y = max(0, math.floor((grid_north - north - margin) / side))
        max_y = min(2**zoom - 1, math.floor((grid_north - south + margin) / side))
        coordinates = [(zoom, x, y) for x in range(min_x, max_x + 1) for y in range(min_y, max_y + 1)]
        missing = [tile for tile in coordinates if not valid_tile(tile_name(directory, *tile))]
        print(f"Tờ 51 zoom {zoom}: {len(coordinates) - len(missing)}/{len(coordinates)} tile.", flush=True)
        jobs.extend(missing)
        total += len(coordinates)
    if args.apply and jobs:
        with ProcessPoolExecutor(max_workers=2) as workers:
            for _ in workers.map(prepare_demo_tile, ((directory, tile) for tile in jobs), chunksize=2):
                pass
    print(f"Tờ 51: {total} tile, thiếu ban đầu {len(jobs)}, tạo {len(jobs) if args.apply else 0}.")
    if jobs and not args.apply:
        raise SystemExit(1)


def prepare_demo(args):
    root = args.library.resolve(strict=True)
    catalogue = json.loads((root / "catalogue.json").read_text(encoding="utf-8"))
    vector_data = json.loads((args.vector / "cadastral-2014.json").read_text(encoding="utf-8"))
    scan_manifest = json.loads((args.p3 / "P3_review_manifest.json").read_text(encoding="utf-8"))
    check_demo_p3(root, scan_manifest, catalogue)
    required = 0
    missing_total = 0
    for source, tiles in demo_tiles(catalogue, vector_data):
        directory = (root / source["group"] / source["revision"]).resolve(strict=True)
        if not directory.is_relative_to(root):
            raise ValueError("Nguồn CAD ngoài thư viện.")
        missing = [coords for coords in tiles if not valid_tile(tile_name(directory, *coords))]
        required += len(tiles)
        missing_total += len(missing)
        print(f'{source["group"]}: {len(tiles) - len(missing)}/{len(tiles)} tiles ready', flush=True)
        if args.check or args.dry_run:
            continue
        if missing:
            from concurrent.futures import ProcessPoolExecutor
            # Hai tiến trình riêng để PyMuPDF không chia sẻ trạng thái giữa các luồng.
            with ProcessPoolExecutor(max_workers=2) as workers:
                for _ in workers.map(prepare_demo_tile, ((directory, coords) for coords in missing), chunksize=2):
                    pass
        print(f'{source["group"]}: generated {len(missing)} tiles', flush=True)
    print(f'P3: full scan ready; CAD tiles checked: {required}; initially missing: {missing_total}', flush=True)
    if args.check and missing_total:
        raise SystemExit("Demo cache incomplete. Run prepare-demo before starting production.")


def prepare_history_previews(library):
    import pymupdf

    root = library.resolve(strict=True)
    scans_directory = (root / "scans").resolve(strict=True)
    if scans_directory.parent != root or root.name != "HLAS_MAP_LIBRARY":
        raise ValueError("Chọn đúng thư viện bản đồ đã chuẩn bị.")
    catalogue = json.loads((root / "catalogue.json").read_text(encoding="utf-8"))
    identifiers = {entry["id"] for entry in catalogue["scans"]}
    for identifier in sorted(identifiers):
        if not re.fullmatch(r"[0-9a-f]{64}", identifier):
            raise ValueError("Mã bản quét không hợp lệ.")
        source = (scans_directory / (identifier + ".pdf")).resolve(strict=True)
        target = scans_directory / (identifier + ".png")
        if source.parent != scans_directory or target.is_symlink():
            raise ValueError("Tệp bản quét nằm ngoài thư viện.")
        if target.is_file():
            with target.open("rb") as stream:
                if stream.read(8) == b"\x89PNG\r\n\x1a\n":
                    continue
        if sha256(source) != identifier:
            raise ValueError("Bản quét không khớp mã băm trong danh mục.")
        with pymupdf.open(source) as pdf:
            if pdf.needs_pass or not pdf.page_count:
                raise ValueError("Bản quét không đọc được.")
            page = pdf.load_page(0)
            scale = min(1, 460 / max(page.rect.width, page.rect.height))
            preview = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csGRAY, alpha=False)
            temp = atomic_output(target)
            try:
                temp.write_bytes(preview.tobytes("png"))
                temp.replace(target)
            finally:
                temp.unlink(missing_ok=True)
    print(f"1997: {len(identifiers)} scan previews for {len(catalogue['scans'])} sheet labels.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    builder = commands.add_parser("build")
    builder.add_argument("--original", type=Path, required=True)
    builder.add_argument("--output", type=Path, required=True)
    builder.add_argument("--renderer", type=Path, required=True)
    builder.add_argument("--pilot", type=Path)
    builder.add_argument("--group", choices=GROUPS, action="append")
    builder.add_argument("--warm-zoom", type=int, choices=range(3), default=2)
    tile = commands.add_parser("tile")
    tile.add_argument("directory", type=Path)
    for coordinate in ("z", "x", "y"):
        tile.add_argument(coordinate, type=int)
    demo = commands.add_parser("prepare-demo")
    demo.add_argument("library", type=Path)
    demo.add_argument("vector", type=Path)
    demo.add_argument("p3", type=Path)
    mode = demo.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    sheet51 = commands.add_parser("prepare-sheet51")
    sheet51.add_argument("library", type=Path)
    sheet51.add_argument("release", type=Path)
    sheet51.add_argument("--apply", action="store_true")
    historic = commands.add_parser("prepare-history-previews")
    historic.add_argument("library", type=Path)
    args = parser.parse_args()
    if args.command == "build":
        build(args)
    elif args.command == "prepare-demo":
        prepare_demo(args)
    elif args.command == "prepare-sheet51":
        sheet51_cache(args)
    elif args.command == "prepare-history-previews":
        prepare_history_previews(args.library)
    else:
        render_tile(args.directory, args.z, args.x, args.y)


if __name__ == "__main__":
    main()
