#!/usr/bin/env python3
"""Khảo sát DXF theo cửa sổ tọa độ gốc và nhập vùng nháp vào PostGIS thử nghiệm.

CORE-04 → PlanningResults của CORE-05
- Bỏ khóa nhóm khi chưa phân tích. Dùng INSUFFICIENT_DATA khi thiếu nguồn,
  CRS, hoặc phạm vi phủ đã xác minh. ANALYZED với items rỗng biểu thị không
  có vùng giao trong phần đã phủ. Chạm biên có thể trả mục với diện tích 0.
- Mỗi mục có id, landUseCode, intersectionAreaM2, intersectionPercent,
  sourceVersion {id,label}, evidence MAP {position:{datasetVersionId,featureId}}.
  Mẫu số là diện tích thửa. Không cộng trùng diện tích các vùng chồng nhau.
- Locator CAD nằm ở source_regions. Chứng cứ MAP chỉ định vị vùng bản đồ.
"""

import argparse
import base64
from collections import Counter, defaultdict
import json
from math import degrees, isclose, isfinite, ulp
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import UUID

import ezdxf
from ezdxf.addons import iterdxf
from ezdxf.entities.boundary_paths import ArcEdge, EllipseEdge, LineEdge, PolylinePath, SplineEdge
from ezdxf.math import ConstructionArc, Vec2, bulge_to_arc
from ezdxf.path import make_path
from shapely.geometry import MultiPolygon, Point, Polygon, box
from shapely.strtree import STRtree
from shapely.validation import explain_validity

from import_sheet51 import source_metadata, stable_id, survey_json


DATABASE = "hlas_data02_test"
LABEL_LAYERS = {
    "GENERAL_PLANNING": {"VTSDD_To"},
    "ZONING_PLANNING": {"VTextSDD"},
    "LAND_USE_PLANNING": {"Level 33"},
}
OUTLINE_TYPES = {"LWPOLYLINE", "POLYLINE", "LINE", "ARC", "SPLINE", "ELLIPSE", "CIRCLE"}
TEXT_TYPES = {"TEXT", "MTEXT", "ATTRIB"}
LAND_CODE = re.compile(r"[A-Z0-9][A-Z0-9_.+-]{0,49}")
THEMATIC_LABEL = re.compile(r"[A-Z]{2,8}[A-Z0-9.+/-]{0,31}")
HANDLE = re.compile(r"[0-9A-F]+", re.IGNORECASE)
MAX_PILOT_INSERTS = 12
MAX_SOURCE_CANDIDATES = 50_000
MAX_GEOMETRY_VERTICES = 100_000


def arc_points(arc, tolerance):
    # Cung tròn dùng độ võng tối đa, giữ cả cung tròn kín.
    if not isfinite(arc.radius) or arc.radius <= 0:
        raise ValueError("Bán kính cung không hợp lệ.")
    return list(arc.flattening(min(tolerance, arc.radius / 4)))


def edge_points(edge, tolerance):
    if isinstance(edge, LineEdge):
        return [edge.start, edge.end]
    if isinstance(edge, ArcEdge):
        points = arc_points(edge.construction_tool(), tolerance)
    elif isinstance(edge, EllipseEdge):
        points = list(edge.construction_tool().flattening(tolerance, segments=8))
    elif isinstance(edge, SplineEdge):
        if not edge.control_points:
            raise ValueError("Spline thiếu điểm điều khiển.")
        return list(edge.construction_tool().flattening(tolerance, segments=8))
    else:
        raise ValueError("Kiểu cạnh HATCH chưa được hỗ trợ.")
    if not edge.ccw:
        points.reverse()
    return points


def polyline_segments(path, tolerance):
    if not path.is_closed or len(path.vertices) < 2:
        raise ValueError("Vòng polyline chưa khép kín.")
    for first, last in zip(path.vertices, path.vertices[1:] + path.vertices[:1]):
        start = Vec2(first[:2])
        end = Vec2(last[:2])
        bulge = first[2]
        if bulge == 0:
            yield [start, end]
        else:
            center, start_angle, end_angle, radius = bulge_to_arc(start, end, bulge)
            arc = ConstructionArc(center, radius, degrees(start_angle), degrees(end_angle))
            points = arc_points(arc, tolerance)
            if bulge < 0:
                points.reverse()
            yield points


def same_point(first, second):
    # Chỉ chấp nhận sai số biểu diễn số, không bắc cầu qua khe hở nguồn.
    precision = max(1e-8, 16 * max(ulp(value) for value in (*first, *second)))
    return all(isclose(a, b, rel_tol=0, abs_tol=precision) for a, b in zip(first, second))


def ring_polygon(hatch, path, tolerance):
    if isinstance(path, PolylinePath):
        segments = polyline_segments(path, tolerance)
    else:
        segments = (edge_points(edge, tolerance) for edge in path.edges)
    coordinates = []
    ocs = hatch.ocs()
    elevation = hatch.dxf.elevation.z
    for segment in segments:
        if len(segment) < 2:
            raise ValueError("Cạnh HATCH không đủ điểm.")
        points = [tuple(ocs.to_wcs((p.x, p.y, elevation)))[:2] for p in segment]
        if not all(isfinite(value) for point in points for value in point):
            raise ValueError("Vòng có tọa độ không hữu hạn.")
        if coordinates:
            if not same_point(coordinates[-1], points[0]):
                raise ValueError("Các cạnh của vòng không nối nhau.")
            coordinates.extend(points[1:])
        else:
            coordinates.extend(points)
        if len(coordinates) > MAX_GEOMETRY_VERTICES:
            raise ValueError("Vòng HATCH vượt giới hạn đỉnh, cần kiểm tra riêng.")
    if len(coordinates) < 4 or not same_point(coordinates[0], coordinates[-1]):
        raise ValueError("Vòng HATCH chưa khép kín.")
    coordinates[-1] = coordinates[0]
    polygon = Polygon(coordinates)
    if polygon.is_empty or not polygon.is_valid or polygon.area <= 0:
        raise ValueError(explain_validity(polygon))
    return polygon


def assemble_hatch(hatch, tolerance):
    normal = hatch.dxf.extrusion
    if not (isclose(normal.x, 0, abs_tol=1e-10) and isclose(normal.y, 0, abs_tol=1e-10)):
        raise ValueError("Mặt phẳng HATCH không nằm ngang.")
    paths = hatch.paths.paths
    if len(list(hatch.paths.rendering_paths(hatch.dxf.hatch_style))) != len(paths):
        raise ValueError("Kiểu tô bỏ qua một số vòng, cần xác minh ý nghĩa ranh và lỗ.")
    rings = sorted((ring_polygon(hatch, path, tolerance) for path in paths),
                   key=lambda ring: -ring.area)
    parents = [None] * len(rings)
    depths = [0] * len(rings)
    for index, ring in enumerate(rings):
        for parent_index in range(index - 1, -1, -1):
            parent = rings[parent_index]
            if parent.contains(ring) and parent.boundary.disjoint(ring.boundary):
                parents[index] = parent_index
                depths[index] = depths[parent_index] + 1
                break
    # Độ sâu lẻ là lỗ, độ sâu chẵn có thể là một đảo hoặc vùng độc lập.
    parts = [
        Polygon(ring.exterior, [child.exterior for j, child in enumerate(rings) if parents[j] == i])
        for i, ring in enumerate(rings) if depths[i] % 2 == 0
    ]
    shape = MultiPolygon(parts)
    if shape.is_empty or not shape.is_valid or not isfinite(shape.area) or shape.area <= 0:
        raise ValueError(explain_validity(shape))
    return shape


def hatch_bounds(hatch):
    """Lọc thô bằng bao bảo thủ, giữ các cung có thể vươn ra khỏi đỉnh."""
    min_x = min_y = float("inf")
    max_x = max_y = -float("inf")
    ocs = hatch.ocs()
    elevation = hatch.dxf.elevation.z

    def include(point, radius=0):
        nonlocal min_x, min_y, max_x, max_y
        center = ocs.to_wcs((point[0], point[1], elevation))
        min_x = min(min_x, center.x - radius)
        min_y = min(min_y, center.y - radius)
        max_x = max(max_x, center.x + radius)
        max_y = max(max_y, center.y + radius)

    for path in hatch.paths.paths:
        if isinstance(path, PolylinePath):
            for first, last in zip(path.vertices, path.vertices[1:] + path.vertices[:1]):
                include(first)
                if first[2]:
                    center, _, _, radius = bulge_to_arc(first[:2], last[:2], first[2])
                    include(center, radius)
        else:
            for edge in path.edges:
                if isinstance(edge, LineEdge):
                    include(edge.start)
                    include(edge.end)
                elif isinstance(edge, ArcEdge):
                    include(edge.center, abs(edge.radius))
                elif isinstance(edge, EllipseEdge):
                    include(edge.center, edge.major_axis.magnitude * max(1, edge.ratio))
                elif isinstance(edge, SplineEdge):
                    for point in edge.control_points or edge.fit_points:
                        include(point)
    if not all(isfinite(value) for value in (min_x, min_y, max_x, max_y)):
        raise ValueError("Không xác định được bao HATCH.")
    return min_x, min_y, max_x, max_y


def intersects_bounds(first, second):
    return first[0] <= second[2] and first[2] >= second[0] and first[1] <= second[3] and first[3] >= second[1]


def read_review(path, source, group):
    if path is None:
        return {}
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict) or data.get("sha256") != source["sha256"] or data.get("group") != group:
        raise ValueError("Bản đối chiếu phải khớp SHA-256 và nhóm quy hoạch.")
    mappings = data.get("zones")
    if not isinstance(mappings, list) or not mappings:
        raise ValueError("Bản đối chiếu chưa có danh sách vùng.")
    indexed = {}
    for mapping in mappings:
        if not isinstance(mapping, dict):
            raise ValueError("Bản đối chiếu vùng sai cấu trúc.")
        key = mapping.get("key")
        if not isinstance(key, str) or not all(HANDLE.fullmatch(part) for part in key.split("/")):
            raise ValueError("Định danh vùng phải là handle HATCH, kèm chuỗi INSERT nếu có.")
        key = key.upper()
        if key in indexed:
            raise ValueError("Có nhiều đối chiếu cho cùng một vùng.")
        for role in ("label", "legend"):
            item = mapping.get(role)
            if (not isinstance(item, dict) or not isinstance(item.get("handle"), str)
                    or not HANDLE.fullmatch(item["handle"]) or not isinstance(item.get("text"), str)
                    or not item["text"].strip()):
                raise ValueError("Mỗi đối chiếu cần handle và nội dung của nhãn, chú giải.")
        if mapping["label"]["handle"].upper() == mapping["legend"]["handle"].upper():
            raise ValueError("Nhãn và chú giải phải là hai thực thể riêng.")
        code = mapping.get("land_use_code")
        name = mapping.get("zone_name")
        reference = mapping.get("reference")
        if (not isinstance(code, str) or not LAND_CODE.fullmatch(code)
                or not isinstance(name, str) or not name.strip() or len(name) > 255
                or not isinstance(reference, str) or not reference.strip()):
            raise ValueError("Mã đất, tên vùng hoặc căn cứ đối chiếu không hợp lệ.")
        indexed[key] = mapping
    return indexed


def read_source_profile(path, source, group):
    if path is None:
        return None
    profile = json.loads(path.read_text(encoding="utf-8-sig"))
    if (not isinstance(profile, dict) or profile.get("sha256") != source["sha256"]
            or profile.get("group") != group or not isinstance(profile.get("reference"), str)
            or not profile["reference"].strip()):
        raise ValueError("Hồ sơ lớp nguồn phải khớp SHA-256, nhóm và có căn cứ.")
    for field in ("label_layers", "boundary_layers", "hatch_layers"):
        values = profile.get(field, [])
        if (not isinstance(values, list) or len(values) > 200 or any(
                not isinstance(item, str) or not item.strip() or len(item) > 255 for item in values)
                or len(values) != len(set(values))):
            raise ValueError("Danh sách lớp nguồn không hợp lệ: " + field)
    scope_handle = profile.get("scope_handle")
    if scope_handle is not None and (not isinstance(scope_handle, str) or not HANDLE.fullmatch(scope_handle)):
        raise ValueError("Handle ranh phạm vi nguồn không hợp lệ.")
    return profile


def closed_polyline_geometry(entity, tolerance):
    if entity.dxftype() not in {"LWPOLYLINE", "POLYLINE"}:
        raise ValueError("Chỉ nhận polyline kín có căn cứ trong nguồn.")
    normal = entity.dxf.get("extrusion", (0, 0, 1))
    if abs(normal[0]) > 1e-10 or abs(normal[1]) > 1e-10:
        raise ValueError("Polyline không nằm trên mặt phẳng ngang.")
    path = make_path(entity)
    if not path.is_closed:
        raise ValueError("Polyline nguồn chưa khép kín.")
    coordinates = []
    elevation = None
    for point in path.flattening(tolerance):
        if len(coordinates) >= MAX_GEOMETRY_VERTICES:
            raise ValueError("Polyline vượt giới hạn đỉnh, cần kiểm tra riêng.")
        if not all(isfinite(value) for value in point):
            raise ValueError("Polyline có tọa độ không hữu hạn.")
        if elevation is None:
            elevation = point.z
        if not isclose(point.z, elevation, rel_tol=0, abs_tol=1e-8):
            raise ValueError("Polyline có các đỉnh khác cao độ.")
        coordinates.append((point.x, point.y))
    if len(coordinates) < 4 or not same_point(coordinates[0], coordinates[-1]):
        raise ValueError("Polyline nguồn chưa khép kín.")
    coordinates[-1] = coordinates[0]
    shape = MultiPolygon([Polygon(coordinates)])
    if shape.is_empty or not shape.is_valid or not isfinite(shape.area) or shape.area <= 0:
        raise ValueError(explain_validity(shape))
    return shape


def profile_scope(dxf, profile, tolerance):
    handle = profile.get("scope_handle") if profile else None
    if handle is None:
        return None
    found = []
    for entity in iterdxf.modelspace(dxf, types={"LWPOLYLINE", "POLYLINE"}):
        if entity.dxf.handle.upper() == handle.upper():
            found.append(closed_polyline_geometry(entity, tolerance))
    if len(found) != 1:
        raise ValueError("Cần đúng một polyline nguồn cho phạm vi đã khai báo.")
    return found[0]


def geometry_audit(geometries, limit=10_000):
    shapes = [shape for shape, _ in geometries]
    index = STRtree(shapes)
    comparisons = overlaps = 0
    examples = []
    for first, shape in enumerate(shapes):
        for second in index.query(shape, predicate="intersects"):
            if second <= first:
                continue
            if comparisons >= limit:
                return {"complete": False, "comparisons": comparisons, "overlap_pairs": overlaps, "examples": examples}
            comparisons += 1
            area = shape.intersection(shapes[second]).area
            if area > 0:
                overlaps += 1
                if len(examples) < 30:
                    examples.append({"first": geometries[first][1]["key"],
                                     "second": geometries[second][1]["key"], "areaCad2": area})
    return {"complete": True, "comparisons": comparisons, "overlap_pairs": overlaps, "examples": examples}


def block_entities(insert, path, notes, depth=0):
    if depth >= 2 or insert.mcount != 1:
        notes.append({"insert_path": path, "issue": "INSERT nhiều ô hoặc vượt giới hạn mở block"})
        return

    def skipped(entity, reason):
        notes.append({"insert_path": path, "handle": entity.dxf.handle, "issue": reason})

    for entity in insert.virtual_entities(skipped_entity_callback=skipped):
        original = entity.source_of_copy
        if original is None or original.dxf.handle is None:
            notes.append({"insert_path": path, "issue": "Thiếu handle gốc của thực thể trong block"})
            continue
        handle = original.dxf.handle.upper()
        yield entity, handle, path
        if entity.dxftype() == "INSERT":
            yield from block_entities(entity, [*path, handle], notes, depth + 1)


def read_entities(dxf, insert_handles, notes):
    types = {"HATCH", "INSERT", *TEXT_TYPES, *OUTLINE_TYPES}
    if not insert_handles:
        for entity in iterdxf.modelspace(dxf, types=types):
            yield entity, entity.dxf.handle.upper(), []
        return
    document = ezdxf.readfile(dxf)
    model = document.modelspace()
    inserts = {}
    for entity in model:
        if entity.dxftype() in types:
            handle = entity.dxf.handle.upper()
            yield entity, handle, []
            if entity.dxftype() == "INSERT" and handle in insert_handles:
                inserts[handle] = entity
    if set(inserts) != set(insert_handles):
        raise ValueError("--inspect-insert phải trỏ đến INSERT cấp đầu trong modelspace.")
    for handle, entity in inserts.items():
        notes.append({"insert_path": [handle], "block": entity.dxf.name, "inspected": True})
        yield from block_entities(entity, [handle], notes)


def add_label(texts, entity, handle, path, layer, thematic):
    placement_confident = True
    if entity.dxftype() == "MTEXT":
        anchor = entity.dxf.insert
    else:
        _, point, second = entity.get_placement()
        if second is not None:
            placement_confident = False
            point = (point + second) / 2
        anchor = entity.ocs().to_wcs(point)
    coordinates = (anchor.x, anchor.y)
    texts.setdefault(handle, []).append({
        "handle": handle, "insert_path": path, "text": entity.plain_text().strip(),
        "layer": layer, "anchor": coordinates, "thematic": thematic, "placement_confident": placement_confident,
    })


def scan(dxf, group, window, tolerance, mappings, insert_handles, profile=None, scope=None):
    geometries = []
    rejected = []
    uncertain_areas = []
    notes = []
    outlines = []
    known_boundaries = set()
    unknown_hatch_extent = False
    texts = {}
    counts = Counter(hatch_scanned=0, hatch_bbox_candidates=0, valid_hatches=0,
                     polygons_with_holes=0, multipart_hatches=0, polyline_candidates=0,
                     valid_polylines=0, rejected_polylines=0, uninspected_inserts=0)
    pilot = scope if scope is not None else box(*window) if window is not None else None
    window = pilot.bounds if pilot is not None else None
    label_layers = set(profile.get("label_layers", [])) if profile else LABEL_LAYERS[group] if window is not None else set()
    boundary_layers = set(profile.get("boundary_layers", [])) if profile else set()
    hatch_layers = set(profile["hatch_layers"]) if profile is not None and "hatch_layers" in profile else None
    wanted_text = {m[role]["handle"].upper() for m in mappings.values() for role in ("label", "legend")}
    for entity, handle, path in read_entities(dxf, insert_handles, notes):
        kind = entity.dxftype()
        layer = entity.dxf.layer
        if kind in TEXT_TYPES:
            if handle in wanted_text or layer in label_layers:
                add_label(texts, entity, handle, path, layer, layer in label_layers)
        elif kind == "INSERT":
            if not path and handle not in insert_handles:
                counts["uninspected_inserts"] += 1
            for attr in entity.attribs:
                attr_handle = attr.dxf.handle
                if attr_handle is None and attr.origin_of_copy is not None:
                    attr_handle = attr.origin_of_copy.dxf.handle
                if attr_handle and (attr_handle.upper() in wanted_text or layer in label_layers):
                    add_label(texts, attr, attr_handle.upper(), [*path, handle], layer,
                              layer in label_layers and attr.dxf.tag in {"KH", "KIHIEU"})
        elif kind == "HATCH":
            counts["hatch_scanned"] += 1
            if hatch_layers is not None and layer not in hatch_layers and "/".join([*path, handle]) not in mappings:
                counts["hatch_outside_profile"] += 1
                continue
            try:
                bounds = hatch_bounds(entity)
            except (ValueError, ArithmeticError, ezdxf.DXFError) as error:
                unknown_hatch_extent = True
                rejected.append({"hatch_handle": handle, "insert_path": path, "reason": str(error)})
                continue
            if window is not None and not intersects_bounds(bounds, window):
                continue
            counts["hatch_bbox_candidates"] += 1
            boundary_handles = sorted({ref.upper() for loop in entity.paths.paths
                                       for ref in loop.source_boundary_objects if HANDLE.fullmatch(ref)})
            entry = {"hatch_handle": handle, "entity_type": "HATCH", "insert_path": path, "layer": layer,
                     "boundary_handles": boundary_handles, "pattern": entity.dxf.pattern_name}
            try:
                shape = assemble_hatch(entity, tolerance)
            except (ValueError, ZeroDivisionError, ezdxf.DXFError) as error:
                rejected.append({**entry, "reason": str(error)})
                uncertain_areas.append(box(*bounds))
                continue
            if pilot is None or shape.intersects(pilot):
                counts["valid_hatches"] += 1
                counts["polygons_with_holes"] += any(part.interiors for part in shape.geoms)
                counts["multipart_hatches"] += len(shape.geoms) > 1
                entry["key"] = "/".join([*path, handle])
                geometries.append((shape, entry))
                if len(geometries) > MAX_SOURCE_CANDIDATES:
                    raise ValueError("Vượt giới hạn số vùng nguồn, cần chia lô có phạm vi rõ ràng.")
        elif kind in OUTLINE_TYPES:
            known_boundaries.add((tuple(path), handle))
            key = "/".join([*path, handle])
            wanted_boundary = kind in {"LWPOLYLINE", "POLYLINE"} and (layer in boundary_layers or key in mappings)
            if wanted_boundary:
                counts["polyline_candidates"] += 1
                entry = {"hatch_handle": handle, "entity_type": kind, "insert_path": path, "layer": layer,
                         "boundary_handles": [handle], "pattern": None, "key": key}
                try:
                    shape = closed_polyline_geometry(entity, tolerance)
                except (ValueError, ArithmeticError, ezdxf.DXFError) as error:
                    counts["rejected_polylines"] += 1
                    unknown_hatch_extent = True
                    rejected.append({**entry, "reason": str(error)})
                else:
                    if pilot is None or shape.intersects(pilot):
                        counts["valid_polylines"] += 1
                        geometries.append((shape, entry))
            if len(geometries) > MAX_SOURCE_CANDIDATES:
                raise ValueError("Vượt giới hạn số vùng nguồn, cần chia lô có phạm vi rõ ràng.")
            if group != "ZONING_PLANNING" or (not wanted_boundary and not path
                    and not ("ranh" in layer.casefold() or layer == "hatchdat")):
                continue
            outline = make_path(entity)
            vertices = list(outline.control_vertices())
            if not vertices:
                continue
            bounds = (min(p.x for p in vertices), min(p.y for p in vertices),
                      max(p.x for p in vertices), max(p.y for p in vertices))
            if window is None or intersects_bounds(bounds, window) or path:
                outlines.append({"handle": handle, "insert_path": path, "layer": layer,
                                 "closed": outline.is_closed, "bounds": bounds})
    # Liên kết CAD có thể còn mã đối tượng đã xóa hoặc khác vị trí chèn.
    for _, entry in geometries:
        placement = tuple(entry["insert_path"])
        references = entry["boundary_handles"]
        entry["boundary_handles"] = [ref for ref in references if (placement, ref) in known_boundaries]
        entry["unresolved_boundary_handles"] = sorted(set(references) - set(entry["boundary_handles"]))
    label_audit = {"observed": 0, "without_region": 0, "ambiguous": 0, "examples": []}
    candidates = classify(geometries, texts, uncertain_areas, unknown_hatch_extent, mappings, pilot,
                          profile is not None, label_audit)
    counts["coded_zones"] = sum(zone["land_use_code"] is not None for zone in candidates)
    counts["rejected_hatches"] = sum(item.get("entity_type", "HATCH") == "HATCH" for item in rejected)
    return candidates, {"counts": dict(counts), "rejected": rejected, "outlines": outlines, "inserts": notes,
                        "topology": geometry_audit(geometries), "labels": label_audit,
                        "scope_handle": profile.get("scope_handle") if profile else None,
                        "scope_bbox": list(pilot.bounds) if pilot is not None else None,
                        "semantic_profile_reference": profile.get("reference") if profile else None,
                        "source_completeness": "NOT_ESTABLISHED"}


def classify(geometries, texts, uncertain_areas, unknown_hatch_extent, mappings, pilot, source_profile=False,
             label_audit=None):
    index = STRtree([shape for shape, _ in geometries])
    label_index = STRtree(uncertain_areas)
    related_by_zone = defaultdict(list)
    reviewed_labels = {row["label"]["handle"].upper() for row in mappings.values()}
    for handle, placements in texts.items():
        for label in placements:
            if not label["thematic"] and handle not in reviewed_labels:
                continue
            if not label["text"].strip():
                continue
            if (not THEMATIC_LABEL.fullmatch(label["text"]) and handle not in reviewed_labels
                    and not (source_profile and label["thematic"])):
                continue
            point = Point(*label["anchor"])
            if pilot is not None and not pilot.covers(point):
                continue
            hits = index.query(point, predicate="covered_by")
            uncertain = (unknown_hatch_extent or not label["placement_confident"]
                         or len(label_index.query(point, predicate="covered_by")) > 0)
            if label_audit is not None:
                label_audit["observed"] += 1
                label_audit["without_region"] += len(hits) == 0
                ambiguous = len(hits) > 1 or uncertain or any(not geometries[hit][0].contains(point) for hit in hits)
                label_audit["ambiguous"] += ambiguous
                if (len(hits) == 0 or ambiguous) and len(label_audit["examples"]) < 30:
                    label_audit["examples"].append({"handle": handle, "insert_path": label["insert_path"],
                                                    "text": label["text"], "anchor": label["anchor"],
                                                    "state": "NO_REGION" if len(hits) == 0 else "AMBIGUOUS"})
            for hit in hits:
                unique = len(hits) == 1 and not uncertain and geometries[hit][0].contains(point)
                related_by_zone[hit].append({"handle": handle, "insert_path": label["insert_path"],
                                            "text": label["text"], "state": "UNIQUE" if unique else "AMBIGUOUS"})

    zones = []
    matched_keys = set()
    for index_number, (shape, entry) in enumerate(geometries):
        mapping = mappings.get(entry["key"])
        related = related_by_zone[index_number]
        label_handles = []
        legend_handles = []
        review_reason = None
        if mapping:
            matched_keys.add(entry["key"])
            label = mapping["label"]
            legend = mapping["legend"]
            labels = [row for row in related if row["handle"] == label["handle"].upper()
                      and row["text"] == label["text"]]
            legends = [row for row in texts.get(legend["handle"].upper(), []) if row["text"] == legend["text"]]
            if ((pilot is None or pilot.covers(shape)) and not entry["unresolved_boundary_handles"] and len(labels) == 1
                    and labels[0]["state"] == "UNIQUE" and len(legends) == 1
                    and len({row["text"] for row in related}) == 1):
                label_handles.append(labels[0]["handle"])
                legend_handles.append(legends[0]["handle"])
                entry["land_use_code"] = mapping["land_use_code"]
                entry["zone_name"] = mapping["zone_name"]
                entry["review_reference"] = mapping["reference"]
            else:
                review_reason = "Vùng vượt phạm vi khảo sát hoặc chưa đủ căn cứ duy nhất về ranh, nhãn và chú giải."
        if not label_handles:
            entry["land_use_code"] = None
            entry["zone_name"] = "Ứng viên quy hoạch " + entry["key"]
            label_handles = sorted({label["handle"] for label in related})
        entry["review_state"] = "MATCHED" if entry["land_use_code"] else "UNVERIFIED"
        entry["review_reason"] = review_reason
        entry["label_candidates"] = related
        entry["label_handles"] = label_handles
        entry["legend_handles"] = legend_handles
        entry["processed_wkt"] = shape.wkt
        entry["parts"] = len(shape.geoms)
        entry["holes"] = sum(len(part.interiors) for part in shape.geoms)
        zones.append(entry)
    if set(mappings) != matched_keys:
        raise ValueError("Có vùng đã đối chiếu nằm ngoài phạm vi khảo sát hoặc không dựng được hình học.")
    return zones


def import_payload(args, source, zones):
    result = []
    for zone in zones:
        original = sorted({zone["hatch_handle"], *zone["insert_path"], *zone["boundary_handles"],
                           *zone["label_handles"], *zone["legend_handles"]})
        locator = {
            "v": 1, "entity_handles": original, "hatch_handle": zone["hatch_handle"],
            "insert_path": zone["insert_path"], "boundary_handles": zone["boundary_handles"],
            "unresolved_boundary_handles": zone["unresolved_boundary_handles"],
            "label_handles": zone["label_handles"], "legend_handles": zone["legend_handles"],
            "label_candidates": zone["label_candidates"], "review_state": zone["review_state"],
            "review_reference": zone.get("review_reference"),
            "entity_type": zone.get("entity_type", "HATCH"),
            "geometry_role": "DERIVED_FROM_" + zone.get("entity_type", "HATCH"),
            "curve_tolerance_drawing_units": args.curve_tolerance,
        }
        result.append({
            "id": stable_id("data02", args.version, source["sha256"], zone["key"]),
            "region_id": stable_id("data02", "region", args.version, source["sha256"], zone["key"]),
            "zone_code": "CAD-" + stable_id("data02", source["sha256"], zone["key"]),
            "zone_name": zone["zone_name"], "land_use_code": zone["land_use_code"],
            "wkt": zone["processed_wkt"], "locator": locator,
        })
    return {"group": args.group, "version": str(args.version), "actor": str(args.actor),
            "source": source, "zones": result}


def apply_to_postgis(payload, port):
    encoded = base64.b64encode(json.dumps(payload, ensure_ascii=True, allow_nan=False).encode("utf-8")).decode("ascii")
    sql = r"""
\set ON_ERROR_STOP on
\set VERBOSITY terse
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TEMP TABLE data02_payload (encoded text NOT NULL) ON COMMIT DROP;
COPY pg_temp.data02_payload FROM stdin;
""" + encoded + "\n\\.\n" + IMPORT_SQL
    # Cùng cơ chế psql loopback của DATA-01, dùng cấu hình xác thực cục bộ.
    env = dict(os.environ, PGCLIENTENCODING="UTF8", PGCONNECT_TIMEOUT="5")
    command = ["psql", "-X", "-w", "-q", "-h", "127.0.0.1", "-p", str(port), "-d", DATABASE]
    result = subprocess.run(command, input=sql, encoding="utf-8", capture_output=True, env=env, check=False)
    if result.returncode:
        raise ValueError("PostGIS từ chối lượt nhập. " + result.stderr.strip())


IMPORT_SQL = r"""
DO $import$
DECLARE
    batch jsonb;
    target hlas.dataset_versions%ROWTYPE;
    source jsonb;
    original hlas.source_files%ROWTYPE;
    zone jsonb;
    region hlas.source_regions%ROWTYPE;
    existing hlas.planning_zones%ROWTYPE;
    shape public.geometry;
BEGIN
    IF current_database() <> 'hlas_data02_test' THEN
        RAISE EXCEPTION 'Database đích phải là hlas_data02_test.';
    END IF;
    SELECT convert_from(decode(encoded, 'base64'), 'UTF8')::jsonb
    INTO STRICT batch FROM pg_temp.data02_payload;

    IF NOT EXISTS (SELECT 1 FROM hlas.users WHERE id = (batch ->> 'actor')::uuid
                   AND role = 'ADMIN' AND status = 'ACTIVE') THEN
        RAISE EXCEPTION 'Cần tài khoản quản trị đang hoạt động.';
    END IF;
    SELECT v.* INTO target
    FROM hlas.dataset_versions v JOIN hlas.datasets d ON d.id = v.dataset_id
    WHERE v.id = (batch ->> 'version')::uuid AND v.status = 'DRAFT'
      AND d.dataset_type = 'PLANNING' AND d.code = batch ->> 'group'
      AND d.code IN ('GENERAL_PLANNING', 'ZONING_PLANNING', 'LAND_USE_PLANNING')
    FOR UPDATE OF v;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Phiên bản đích phải là bản nháp đúng nhóm quy hoạch.';
    END IF;

    source := batch -> 'source';
    -- Chỉ dùng hồ sơ CRS được xác nhận trước, ràng buộc với đúng tệp và trục.
    IF (target.srid IS NOT NULL AND target.crs_verified_by IS NOT NULL AND target.crs_verified_at IS NOT NULL
        AND target.quality_metadata #>> '{data02_crs_review,cad_sha256}' = source ->> 'sha256'
        AND target.quality_metadata #> '{data02_crs_review,srid}' = to_jsonb(target.srid)
        AND target.quality_metadata #>> '{data02_crs_review,axis_order}' = 'EAST_NORTH'
        AND jsonb_typeof(target.quality_metadata #> '{data02_crs_review,reference}') = 'string'
        AND btrim(target.quality_metadata #>> '{data02_crs_review,reference}') <> '') IS NOT TRUE THEN
        RAISE EXCEPTION 'Chưa có hồ sơ CRS đã duyệt khớp tệp DXF, SRID và thứ tự trục.';
    END IF;
    IF jsonb_array_length(batch -> 'zones') = 0 THEN
        RAISE EXCEPTION 'Không có vùng hợp lệ để nhập.';
    END IF;

    INSERT INTO hlas.source_files
        (original_name, storage_key, mime_type, size_bytes, sha256, document_type, file_kind, scope_type, created_by)
    VALUES (source ->> 'name', source ->> 'key', source ->> 'mime', (source ->> 'size')::bigint,
            source ->> 'sha256', source ->> 'type', 'ORIGINAL', 'BASE', (batch ->> 'actor')::uuid)
    ON CONFLICT (storage_key) DO NOTHING;
    SELECT * INTO STRICT original FROM hlas.source_files WHERE storage_key = source ->> 'key' FOR SHARE;
    IF original.sha256 <> source ->> 'sha256' OR original.size_bytes <> (source ->> 'size')::bigint
        OR original.mime_type <> source ->> 'mime' OR original.document_type <> source ->> 'type'
        OR original.scope_type <> 'BASE' OR original.file_kind <> 'ORIGINAL' OR original.document_status = 'REVOKED' THEN
        RAISE EXCEPTION 'Nguồn trùng khóa lưu trữ nhưng khác nội dung, phân loại hoặc đã thu hồi.';
    END IF;

    INSERT INTO hlas.dataset_sources (dataset_version_id, source_file_id, source_role)
    SELECT target.id, original.id, 'ORIGINAL'
    WHERE NOT EXISTS (SELECT 1 FROM hlas.dataset_sources
        WHERE dataset_version_id = target.id AND source_file_id = original.id AND source_role = 'ORIGINAL');

    FOR zone IN SELECT jsonb_array_elements(batch -> 'zones')
    LOOP
        shape := public.ST_GeomFromText(zone ->> 'wkt', target.srid);
        IF (public.GeometryType(shape) = 'MULTIPOLYGON' AND NOT public.ST_IsEmpty(shape)
            AND public.ST_IsValid(shape) AND public.ST_Area(shape) > 0) IS NOT TRUE THEN
            RAISE EXCEPTION 'Polygon xử lý không hợp lệ.';
        END IF;
        SELECT * INTO existing FROM hlas.planning_zones WHERE id = (zone ->> 'id')::uuid;
        IF FOUND THEN
            SELECT * INTO STRICT region FROM hlas.source_regions WHERE id = existing.source_region_id;
            IF existing.dataset_version_id <> target.id OR existing.srid <> target.srid
                OR existing.zone_code <> zone ->> 'zone_code' OR existing.zone_name <> zone ->> 'zone_name'
                OR existing.land_use_code IS DISTINCT FROM zone ->> 'land_use_code'
                OR region.source_file_id <> original.id OR region.locator_type <> 'CAD_ENTITY'
                OR region.locator <> zone -> 'locator'
                OR NOT public.ST_Equals(existing.geometry, shape) THEN
                RAISE EXCEPTION 'Vùng hoặc căn cứ đã thay đổi. Cần đối chiếu trước khi nhập bản khác.';
            END IF;
        ELSE
            INSERT INTO hlas.source_regions (id, source_file_id, locator_type, locator, extraction_method, created_by)
            VALUES ((zone ->> 'region_id')::uuid, original.id, 'CAD_ENTITY', zone -> 'locator',
                    'PARSER', (batch ->> 'actor')::uuid);
            INSERT INTO hlas.planning_zones
                (id, dataset_version_id, zone_code, zone_name, land_use_code, srid, geometry, source_region_id)
            VALUES ((zone ->> 'id')::uuid, target.id, zone ->> 'zone_code', zone ->> 'zone_name',
                    zone ->> 'land_use_code', target.srid, shape, (zone ->> 'region_id')::uuid);
        END IF;
    END LOOP;
END;
$import$;
COMMIT;
"""


def main():
    parser = argparse.ArgumentParser(
        description="Khảo sát vùng CAD theo phạm vi hoặc toàn nguồn, giữ trạng thái và chứng cứ gốc.",
        epilog="JSON --review gồm sha256, group, zones. Mỗi mục có key (chuỗi INSERT/HATCH), "
               "label và legend ({handle,text}), land_use_code, zone_name và reference. "
               "Chỉ apply khi bản nháp có hồ sơ CRS data02_crs_review đã duyệt cho SHA/SRID/trục.",
    )
    parser.add_argument("--dxf", type=Path, required=True)
    parser.add_argument("--storage-root", type=Path, required=True)
    parser.add_argument("--group", choices=LABEL_LAYERS, required=True)
    scope_options = parser.add_mutually_exclusive_group(required=True)
    scope_options.add_argument("--bbox", type=float, nargs=4, metavar=("MIN_X", "MIN_Y", "MAX_X", "MAX_Y"))
    scope_options.add_argument("--full-scope", action="store_true", help="Khảo sát toàn nguồn, không dùng giới hạn pilot")
    parser.add_argument("--source-profile", type=Path, help="Lớp nhãn/ranh và handle phạm vi có căn cứ, gắn đúng SHA nguồn")
    parser.add_argument("--curve-tolerance", type=float, default=0.05, help="Dung sai theo đơn vị tọa độ gốc")
    parser.add_argument("--review", type=Path, help="Đối chiếu do người kiểm tra lập cho đúng SHA-256")
    parser.add_argument("--inspect-insert", action="append", default=[], help="Handle INSERT cần mở có giới hạn")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--dry-run", action="store_true", help="Mặc định, chỉ xuất JSON ra stdout")
    modes.add_argument("--apply", action="store_true", help="Nhập bản nháp trên loopback")
    modes.add_argument("--survey-output", type=Path, help="Lưu hình học khảo sát CAD theo vùng, không công bố")
    parser.add_argument("--port", type=int)
    parser.add_argument("--actor", type=UUID)
    parser.add_argument("--version", type=UUID)
    args = parser.parse_args()

    if args.bbox is not None:
        min_x, min_y, max_x, max_y = args.bbox
        if not all(map(isfinite, args.bbox)) or min_x >= max_x or min_y >= max_y:
            parser.error("--bbox cần bốn số hữu hạn với min nhỏ hơn max.")
    if not isfinite(args.curve_tolerance) or args.curve_tolerance <= 0:
        parser.error("--curve-tolerance phải dương và hữu hạn.")
    if (len(args.inspect_insert) > MAX_PILOT_INSERTS or any(not HANDLE.fullmatch(h) for h in args.inspect_insert)):
        parser.error("--inspect-insert nhận tối đa 12 handle DXF.")
    if args.apply and (not args.port or not 1 <= args.port <= 65535 or not args.actor or not args.version):
        parser.error("--apply cần --port, --actor và --version của môi trường thử nghiệm.")

    try:
        if args.dxf.suffix.lower() != ".dxf" or not args.storage_root.is_dir():
            raise ValueError("Cần tệp DXF gốc và thư mục kho hiện có.")
        root = args.storage_root.resolve(strict=True)
        source = source_metadata(args.dxf, root, "application/dxf", "PLANNING_MAP")
        mappings = read_review(args.review, source, args.group)
        profile = read_source_profile(args.source_profile, source, args.group)
        scope = profile_scope(args.dxf, profile, args.curve_tolerance) if args.full_scope else None
        zones, audit = scan(args.dxf, args.group, args.bbox, args.curve_tolerance,
                            mappings, set(h.upper() for h in args.inspect_insert), profile, scope)
        if source != source_metadata(args.dxf, root, "application/dxf", "PLANNING_MAP"):
            raise ValueError("Tệp DXF đã thay đổi trong lúc đọc.")
        report = {
            "mode": "apply" if args.apply else "dry-run", "group": args.group, "source": source,
            "native_bbox": args.bbox, "scope": "FULL_SOURCE" if args.full_scope else "BOUNDED",
            "state": "SURVEY_ONLY", "crs": "NOT_ASSIGNED_BY_IMPORTER", "coordinateTransform": "NONE",
            "coordinateUnits": "CAD_NATIVE_NOT_CERTIFIED_METERS", "analysisEligible": False,
            "curve_tolerance_drawing_units": args.curve_tolerance,
            "curve_method": "Độ võng cung tròn, làm phẳng thích nghi ellipse/spline theo ezdxf",
            "curve_error_limit": "Dung sai theo thuật toán, chưa phải sai số vị trí trên mặt đất",
            "coverage": "NOT_ESTABLISHED", "zones": zones, **audit,
        }
        if args.apply:
            apply_to_postgis(import_payload(args, source, zones), args.port)
            report["committed_to"] = DATABASE
        if args.survey_output:
            output = args.survey_output.resolve()
            repository = Path(__file__).resolve().parents[1]
            if output in (root, repository) or root in output.parents or repository in output.parents:
                raise ValueError("Kho khảo sát phải nằm ngoài dữ liệu gốc và repository.")
            suffix = "-" + source["sha256"] if args.full_scope else ""
            survey_json(output / ("planning-" + args.group + suffix + ".json"), report)
            print(json.dumps({"group": args.group, "candidates": len(zones), "coded": audit["counts"].get("coded_zones", 0)}))
        else:
            print(json.dumps(report, ensure_ascii=True, allow_nan=False))
    except (ValueError, OSError, ezdxf.DXFError) as error:
        print(f"DATA-02: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.exit(main())
