import type { Geometry as GeoJsonGeometry } from "geojson";
import type { Coordinate } from "ol/coordinate.js";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import LineString from "ol/geom/LineString.js";
import Point from "ol/geom/Point.js";
import type View from "ol/View.js";
import type { CoordinateInput, MapVersion } from "./mapApi";
import { Circle, Fill, Stroke, Style, Text } from "ol/style.js";

export const workspaceTiming = { search: 680, source: 280, intersection: 360, traceDelay: 150, trace: 850, pulse: 500 };

export interface WorkspaceParcelFocus {
  extent: number[];
  onArrival?: (completed: boolean) => void;
}

export function compatibleWorkspaceVersions(primary?: MapVersion | null, alternate?: MapVersion | null) {
  if (!primary || !alternate || primary.id === alternate.id) return false;
  const eligible = (version: MapVersion) => version.availability === "READY" && Boolean(version.sourceCrs)
    && Boolean(version.srid && version.srid > 0)
    && (version.crsKind === "PROJECTED" || version.crsKind === "GEOGRAPHIC");
  if (!eligible(primary) || !eligible(alternate)) return false;
  return primary.sourceRasters.some(left => left.projection === "EPSG:3857"
    && alternate.sourceRasters.some(right => right.projection === left.projection
      && left.extent.every(Number.isFinite) && right.extent.every(Number.isFinite)
      && left.extent[0] < right.extent[2] && left.extent[2] > right.extent[0]
      && left.extent[1] < right.extent[3] && left.extent[3] > right.extent[1]));
}

export interface WorkspaceFragment {
  id: string;
  geometry: GeoJsonGeometry;
}

export interface WorkspaceCamera {
  center: Coordinate;
  resolution: number;
  rotation: number;
}

export function reduceMapMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

export function saveWorkspaceCamera(view: View, cameras: Map<string, WorkspaceCamera> | undefined, key: string) {
  const center = view.getCenter();
  const resolution = view.getResolution();
  if (cameras && center && resolution !== undefined) {
    cameras.set(key, { center: [...center], resolution, rotation: view.getRotation() });
  }
}

export function restoreWorkspaceCamera(view: View, cameras: Map<string, WorkspaceCamera> | undefined, key: string) {
  const saved = cameras?.get(key);
  if (!saved) return false;
  view.setCenter(saved.center);
  view.setResolution(saved.resolution);
  view.setRotation(saved.rotation);
  return true;
}

export function formatIntersectionPercent(percent: number) {
  return percent > 0 && percent < .1 ? "<0,1%" : areaFormat.format(percent) + "%";
}

const areaFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 });

export function workspaceMapPadding(element: HTMLElement | null) {
  const stage = element?.closest(".atlas-stage");
  const width = element?.clientWidth ?? 0;
  const left = stage?.querySelector(".workspace-results-panel[data-visible='true']")?.getBoundingClientRect().width ?? 0;
  const right = stage?.querySelector(".workspace-v2-panel.workspace-parcel-panel[data-visible='true'],"
    + ".atlas-inspector[data-open='true'][data-layout='panel']")?.getBoundingClientRect().width ?? 0;
  const sideLimit = Math.max(25, width * .27);
  return [96, Math.min(sideLimit, right + 44), 84, Math.min(sideLimit, left + 44)];
}

export function workspaceEaseOut(progress: number) {
  return 1 - (1 - progress) ** 3;
}

export function animateMapDisplay(duration: number, draw: (progress: number) => void, delay = 0) {
  if (reduceMapMotion()) {
    draw(1);
    return () => {};
  }
  const start = performance.now() + delay;
  let frame = 0;
  function render(now: number) {
    const progress = Math.min(1, Math.max(0, (now - start) / duration));
    draw(progress);
    if (progress < 1) frame = requestAnimationFrame(render);
  }
  draw(0);
  frame = requestAnimationFrame(render);
  return () => cancelAnimationFrame(frame);
}

const green = "#075b42";
const ringStroke = new Stroke({ color: green, width: 3.2, lineJoin: "round", lineCap: "round" });
export const workspaceSelected = new Style({
  fill: new Fill({ color: "rgba(21,155,103,.13)" }),
  stroke: new Stroke({ color: "#00894e", width: 2.6 }),
});
export const workspaceHover = new Style({
  fill: new Fill({ color: "rgba(23,108,87,.08)" }),
  stroke: new Stroke({ color: "#1b785d", width: 1.5 }),
});

const fragment = new Style({
  fill: new Fill({ color: "rgba(195,147,56,.38)" }), stroke: new Stroke({ color: "#a87226", width: 1.1 }),
});
const fragmentDim = new Style({
  fill: new Fill({ color: "rgba(195,147,56,.12)" }), stroke: new Stroke({ color: "rgba(168,114,38,.4)", width: 1 }),
});
const fragmentActive = new Style({
  fill: new Fill({ color: "rgba(204,141,42,.58)" }), stroke: new Stroke({ color: "#8a4709", width: 2.3 }),
  zIndex: 1,
});

export function workspaceFragmentStyle(id: string, active?: string | null) {
  if (!active) return fragment;
  return id === active ? fragmentActive : fragmentDim;
}

export function pulseWorkspaceSelection(feature: Feature<Geometry>, redraw: () => void) {
  const stroke = new Stroke({ color: "rgba(7,148,95,.65)", width: 6 });
  const pulse = new Style({ stroke });
  feature.setStyle([workspaceSelected, pulse]);
  const stop = animateMapDisplay(workspaceTiming.pulse, progress => {
    if (progress >= 1) feature.setStyle(workspaceSelected);
    else {
      stroke.setColor("rgba(7,148,95," + .65 * (1 - progress) + ")");
      stroke.setWidth(6 + 7 * progress);
      feature.changed();
    }
    redraw();
  });
  return () => {
    stop();
    feature.setStyle(workspaceSelected);
  };
}

function ringDirection(points: readonly Coordinate[]) {
  const first = points[0];
  if (!first) return 0;
  let twiceArea = 0;
  for (let index = 1; index + 1 < points.length; index++) {
    const previous = points[index];
    const next = points[index + 1];
    twiceArea += (previous[0] - first[0]) * (next[1] - first[1])
      - (next[0] - first[0]) * (previous[1] - first[1]);
  }
  return Math.sign(twiceArea);
}

export function coordinateTraceOrder(ring: Coordinate[], input?: CoordinateInput | null) {
  if (!input || (input.points.length !== ring.length && input.points.length !== ring.length - 1)) return ring;
  const inputDirection = ringDirection(input.points) * (input.axisOrder === "NORTH_EAST" ? -1 : 1);
  const outputDirection = ringDirection(ring);
  // PostGIS may reverse the closed ring for GeoJSON, retaining its first vertex.
  return inputDirection && outputDirection && inputDirection !== outputDirection ? ring.slice().reverse() : ring;
}

export function ringDistances(ring: readonly Coordinate[]) {
  const distances = [0];
  for (let index = 1; index < ring.length; index++) {
    const previous = ring[index - 1];
    const current = ring[index];
    distances.push(distances[index - 1] + Math.hypot(current[0] - previous[0], current[1] - previous[1]));
  }
  return distances;
}

export function traceWorkspaceRing(feature: Feature<Geometry>, ring: Coordinate[], done?: () => void) {
  const distances = ringDistances(ring);
  const total = distances[distances.length - 1];
  if (ring.length < 4 || total <= 0) {
    done?.();
    return () => {};
  }
  const completed = new Style({ fill: new Fill({ color: "rgba(24,123,89,.10)" }), stroke: ringStroke });
  const line = new LineString([]);
  const tracing = new Style({ geometry: line, stroke: ringStroke });
  const vertices = ring.slice(0, -1).map((position, index) => new Style({
    geometry: new Point(position),
    image: new Circle({ radius: 4, fill: new Fill({ color: "#fff" }), stroke: new Stroke({ color: green, width: 1.8 }) }),
    text: new Text({ text: String(index + 1), offsetX: 10, offsetY: -9, font: "700 12px system-ui",
      fill: new Fill({ color: green }), stroke: new Stroke({ color: "#fff", width: 3 }) }),
  }));
  let index = 0;
  return animateMapDisplay(workspaceTiming.trace, progress => {
    if (progress === 1) {
      feature.setStyle([completed, ...vertices]);
      done?.();
      return;
    }
    const distance = total * progress;
    while (index < ring.length - 2 && distances[index + 1] <= distance) index++;
    const segmentLength = distances[index + 1] - distances[index];
    const fraction = segmentLength ? (distance - distances[index]) / segmentLength : 0;
    const current = ring[index];
    const next = ring[index + 1];
    line.setCoordinates([...ring.slice(0, index + 1), [
      current[0] + fraction * (next[0] - current[0]), current[1] + fraction * (next[1] - current[1]),
    ]]);
    feature.setStyle([tracing, ...vertices.slice(0, index + 1)]);
  }, workspaceTiming.traceDelay);
}
