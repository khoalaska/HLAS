"""Bổ sung địa vật có locator quanh tờ 51, giữ nguyên polygon và sổ gốc."""
import argparse
import hashlib
import json
from pathlib import Path
import re

from import_cadastral_2014 import cad_text, normalized, placement, vertices
from import_sheet51 import stable_id, survey_json


def curate(cad, store):
    import ezdxf
    from shapely import unary_union
    from shapely.geometry import LineString, Point, Polygon, mapping, shape

    with cad.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    data_file = store / "cadastral-2014.json"
    data = json.loads(data_file.read_text(encoding="utf-8"))
    if data["source"] != digest or store.resolve().name != "HLAS_CADASTRAL_VECTOR":
        raise ValueError("DXF không khớp kho dẫn xuất đã xác nhận.")
    parcels = [shape(row["geometry"]) for row in data["rows"] if row["kind"] == "PARCEL"
               and row["state"] == "CORROBORATED" and row["detail"]["sheet"] == "51"]
    if len(parcels) != 99:
        raise ValueError("Thay đổi số lượng polygon tờ 51.")
    focus = unary_union(parcels).envelope.buffer(600)
    geometry_layers = {"KHUNG": "SHEET_FRAME", "KHUNGDC": "SHEET_FRAME"}
    output = []
    outline_candidates = []
    building_notes = []
    frame_markers = []
    for entity in ezdxf.readfile(cad).modelspace():
        layer = entity.dxf.layer.upper()
        if entity.dxftype() == "TEXT" and layer in ("KHUNG", "KHUNGDC", "LOAINHA", "NHA"):
            text = cad_text(entity.plain_text(), entity.dxf.style).strip()
            anchor = placement(entity)
            point = Point(anchor.x, anchor.y)
            if not focus.covers(point):
                continue
            if layer in ("KHUNG", "KHUNGDC"):
                match = re.fullmatch(r"(?:to(?: ban do)?|manh)(?: so)? *[:.-]* *([0-9]{1,4})", normalized(text))
                if match:
                    frame_markers.append((entity.dxf.handle, point, "Tờ " + match[1], layer))
            elif re.fullmatch(r"nha(?: [\w -]{1,45})?", normalized(text)):
                building_notes.append((point, entity.dxf.handle))
        if layer not in geometry_layers and layer not in ("NHA", "DIAVAT"):
            continue
        coords = vertices(entity)
        if not coords:
            continue
        line = LineString(coords)
        if not focus.intersects(line):
            continue
        if layer in geometry_layers:
            output.append((entity.dxf.handle, line, geometry_layers[layer], layer, None, []))
        elif len(coords) >= 4 and coords[0] == coords[-1]:
            polygon = Polygon(coords)
            if polygon.is_valid and polygon.area > 0 and focus.intersects(polygon):
                outline_candidates.append((entity.dxf.handle, polygon, layer))
    for handle, polygon, layer in outline_candidates:
        labels = [locator for point, locator in building_notes if polygon.contains(point)]
        if layer == "NHA" or len(labels) == 1:
            output.append((handle, polygon.boundary, "BUILDING", layer, None, labels))
    for handle, point, label, layer in frame_markers:
        output.append((handle, point, "LABEL", layer, label, []))

    context = []
    for handle, geom, kind, layer, label, supporting in output:
        context.append({"id": str(stable_id("sheet51-context", digest, handle)), "kind": kind, "state": "CANDIDATE",
                        "geometry": mapping(geom), "detail": {"source": digest, "handle": handle, "layer": layer,
                            "technicalContext": True, "label": label, "supportingHandles": supporting}})
    selected = {row["detail"]["handle"] for row in context}
    data["rows"] = [row for row in data["rows"] if not row["detail"].get("technicalContext")
                    and (row["kind"] == "PARCEL" or row["detail"].get("handle") not in selected)] + context
    symbols = json.loads(Path(__file__).with_name("cadastral_symbology.json").read_text(encoding="utf-8"))
    data["symbols"] = symbols["symbols"]
    survey_json(data_file, data)
    from collections import Counter
    print(json.dumps(dict(Counter(row["kind"] for row in context))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cad", type=Path)
    parser.add_argument("store", type=Path)
    options = parser.parse_args()
    curate(options.cad, options.store)
