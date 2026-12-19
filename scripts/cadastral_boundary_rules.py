"""Classify source CAD lines without changing their coordinates."""
import math


HA_AN_2014_SOURCE = "a0730175b9e570905323a68182829c93811c46569156f207e348b0fdfd89d60e"
GRID_STEP_NATIVE = 250.0
GRID_PRECISION_NATIVE = 0.000001
GRID_WIDTHS_NATIVE = (1.0, 4.0)
CONTEXT_SQUARE_NATIVE = 1000.0


def straight_coordinates(entity):
    kind = entity.dxftype()
    if kind == "LINE":
        points = [entity.dxf.start, entity.dxf.end]
    elif kind in ("LWPOLYLINE", "POLYLINE"):
        if entity.has_arc or kind == "POLYLINE" and not entity.is_2d_polyline:
            return None
        points = list(entity.vertices_in_wcs() if kind == "LWPOLYLINE" else entity.points_in_wcs())
        if entity.is_closed and points and points[0] != points[-1]:
            points.append(points[0])
    else:
        return None
    if len(points) < 2 or any(not all(math.isfinite(value) for value in point) for point in points):
        return None
    if any(abs(point.z - points[0].z) > 1e-9 for point in points):
        return None
    coordinates = [(point.x, point.y) for point in points]
    return coordinates if len(set(coordinates)) >= 2 else None


def polyline_width(entity):
    if entity.dxftype() == "LWPOLYLINE":
        widths = [entity.dxf.get("const_width", 0)]
        widths.extend(value for pair in entity.get_points("se") for value in pair)
    elif entity.dxftype() == "POLYLINE":
        widths = [entity.dxf.get("default_start_width", 0), entity.dxf.get("default_end_width", 0)]
        for vertex in entity.vertices:
            widths.extend((vertex.dxf.get("start_width", 0), vertex.dxf.get("end_width", 0)))
    else:
        return 0.0
    if any(not math.isfinite(value) or value < 0 for value in widths):
        raise ValueError("Bề rộng polyline không hợp lệ: " + entity.dxf.handle)
    return max(widths, default=0.0)


def effective_color(entity):
    if entity.dxf.hasattr("true_color"):
        return "RGB:" + format(entity.dxf.true_color, "06X")
    color = entity.dxf.get("color", 256)
    if color == 256:
        if entity.dxf.layer not in entity.doc.layers:
            return "BYLAYER"
        layer = entity.doc.layers.get(entity.dxf.layer)
        if layer.dxf.hasattr("true_color"):
            return "RGB:" + format(layer.dxf.true_color, "06X")
        color = abs(layer.dxf.color)
    return "ACI:" + str(color)


def on_grid(value):
    return abs(value - round(value / GRID_STEP_NATIVE) * GRID_STEP_NATIVE) <= GRID_PRECISION_NATIVE


def drafting_square(coordinates, size):
    # This drafting grid also has translated copies. Never snap them onto the sheet grid.
    if len(coordinates) != 5 or coordinates[0] != coordinates[-1] or len(set(coordinates)) != 4:
        return False
    xs, ys = zip(*coordinates)
    for span in (max(xs) - min(xs), max(ys) - min(ys)):
        if abs(span - size) > GRID_PRECISION_NATIVE:
            return False
    for start, end in zip(coordinates, coordinates[1:]):
        if abs(math.dist(start, end) - size) > GRID_PRECISION_NATIVE:
            return False
    return True


def classify_boundary_line(entity, coordinates, source):
    layer = entity.dxf.layer.upper()
    record = {"handle": entity.dxf.handle, "layer": layer, "entityType": entity.dxftype(),
              "source": source, "role": "PARCEL_BOUNDARY" if layer == "NOI" else "OTHER"}
    if layer in ("RGP", "KHUNG"):
        return dict(record, role="SHEET_FRAME", reason="EXPLICIT_FRAME_LAYER")
    if (layer == "LEDUONG" and source == HA_AN_2014_SOURCE and coordinates
            and entity.dxftype() in ("LWPOLYLINE", "POLYLINE") and not entity.has_arc
            and entity.is_closed and entity.dxf.get("linetype", "").upper() == "LEDUONG"
            and polyline_width(entity) in (0.0, 5.0) and drafting_square(coordinates, CONTEXT_SQUARE_NATIVE)):
        return dict(record, role="CONTEXT_GRID", reason="SOURCE_1000_NATIVE_SQUARE",
                    widthNative=polyline_width(entity), color=effective_color(entity), coordinates=coordinates)
    if layer != "NOI" or entity.dxftype() not in ("LWPOLYLINE", "POLYLINE") or not coordinates:
        return record
    width = polyline_width(entity)
    color = effective_color(entity)
    record.update(widthNative=width, color=color, linetype=entity.dxf.get("linetype", "BYLAYER"))
    # This profile applies only to the inspected source, not to red parcel edges in other drawings.
    if (source != HA_AN_2014_SOURCE or width not in GRID_WIDTHS_NATIVE
            or color not in ("ACI:1", "ACI:2", "RGB:FF0000", "RGB:FFFF00")):
        return record
    if entity.is_closed:
        # Only the inspected closed grid square qualifies. Closed parcel outlines stay intact.
        if (entity.dxf.handle.upper() == "F04F3" and width == 1.0 and color == "ACI:1"
                and not entity.has_arc and drafting_square(coordinates, GRID_STEP_NATIVE)
                and all(on_grid(value) for point in coordinates for value in point)):
            return dict(record, role="TECHNICAL_GRID", reason="SOURCE_CLOSED_250_NATIVE_GRID",
                        coordinates=coordinates)
        return record
    if entity.has_arc:
        return dict(record, role="REVIEW", reason="WIDE_SOURCE_LINE_HAS_CURVE")
    segments = [(start, end) for start, end in zip(coordinates, coordinates[1:]) if start != end]
    grid_segments = []
    for start, end in segments:
        vertical = abs(start[0] - end[0]) <= GRID_PRECISION_NATIVE and on_grid(start[0])
        horizontal = abs(start[1] - end[1]) <= GRID_PRECISION_NATIVE and on_grid(start[1])
        if vertical or horizontal:
            grid_segments.append((start, end))
    if len(grid_segments) == len(segments) and segments:
        return dict(record, role="TECHNICAL_GRID", reason="SOURCE_WIDTH_AND_250_NATIVE_GRID",
                    coordinates=coordinates)
    return dict(record, role="REVIEW", reason="WIDE_LINE_DOES_NOT_FOLLOW_SOURCE_GRID",
                coordinates=coordinates)


def boundary_role_index(modelspace, source, reviewed_context=()):
    roles = {}
    for entity in modelspace:
        layer = entity.dxf.layer.upper()
        if layer not in ("NOI", "RGP", "KHUNG", "LEDUONG"):
            continue
        if layer == "NOI" and entity.dxftype() not in ("LWPOLYLINE", "POLYLINE"):
            continue
        coordinates = straight_coordinates(entity)
        if coordinates is None:
            continue
        role = classify_boundary_line(entity, coordinates, source)
        if layer == "LEDUONG" and source == HA_AN_2014_SOURCE and entity.dxf.handle in reviewed_context:
            role.update(role="CONTEXT_GRID", reason="SOURCE_REVIEWED_CONTEXT_HANDLE")
        if role["role"] not in ("PARCEL_BOUNDARY", "OTHER"):
            role["coordinates"] = coordinates
            roles[entity.dxf.handle] = role
    return roles
