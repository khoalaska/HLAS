import "ol/ol.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Feature from "ol/Feature.js";
import GeoJSON from "ol/format/GeoJSON.js";
import type Geometry from "ol/geom/Geometry.js";
import { isExpiredSession, requestCore } from "../../coreApi";
import { readCadastralVectorFeatures, readCadastralVectorParcel, readSurveyViewport, readViewport,
  type CadastralSymbol, type CadastralVectorMap, type MapFeature, type SurveyIntersection } from "./mapApi";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import { containsCoordinate, containsExtent, createEmpty, extend, intersects } from "ol/extent.js";
import type { ViewOptions } from "ol/View.js";
import { defaults as defaultControls } from "ol/control/defaults.js";
import Zoom from "ol/control/Zoom.js";
import { defaults as defaultInteractions } from "ol/interaction/defaults.js";
import LineString from "ol/geom/LineString.js";
import MultiLineString from "ol/geom/MultiLineString.js";
import Polygon from "ol/geom/Polygon.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Point from "ol/geom/Point.js";
import ImageLayer from "ol/layer/Image.js";
import TileLayer from "ol/layer/Tile.js";
import VectorLayer from "ol/layer/Vector.js";
import LayerGroup from "ol/layer/Group.js";
import Projection from "ol/proj/Projection.js";
import { getRenderPixel } from "ol/render.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import XYZ from "ol/source/XYZ.js";
import ImageTile from "ol/ImageTile.js";
import TileState from "ol/TileState.js";
import TileGrid from "ol/tilegrid/TileGrid.js";
import { Circle, Fill, Stroke, Style, Text } from "ol/style.js";
import { cadRasterAssets, cadSourceExtent, cadSources, sameCadTarget, type CadGroup, type CadPilot, type CadPoint, type CadRasterAsset, type CadScan, type HistoricCadOverlay, type HistoricCadView, type HistoricSheet } from "./cadPilot";
import { animateMapDisplay, pulseWorkspaceSelection, reduceMapMotion, restoreWorkspaceCamera,
  saveWorkspaceCamera, traceWorkspaceRing, workspaceEaseOut, workspaceFragmentStyle, workspaceTiming,
  workspaceHover, workspaceSelected, workspaceMapPadding,
  type WorkspaceCamera, type WorkspaceFragment, type WorkspaceParcelFocus } from "./mapWorkspaceMotion";

interface Props {
  pilot: CadPilot;
  ring: CadPoint[] | null;
  previewRing: CadPoint[] | null;
  group: CadGroup;
  compareReference: boolean;
  historicView?: HistoricCadView;
  historicScans?: CadScan[];
  onOpenHistoricScan?: (scanId: string) => void;
  showCandidate: boolean;
  surveyOverlap?: SurveyIntersection | "error" | null;
  focusedZoneIndex?: number;
  arrivalRequest: number;
  overviewRequest?: number;
  parcelVersionId?: string;
  vectorMap?: CadastralVectorMap;
  showReview?: boolean;
  hiddenContext?: string[];
  parcelFocus?: WorkspaceParcelFocus;
  selectedParcelId?: string;
  cameras?: Map<string, WorkspaceCamera>;
  fragments?: WorkspaceFragment[];
  activeFragment?: string | null;
  onFragmentHover?: (id: string | null) => void;
  onFragmentSelect?: (id: string) => void;
  onParcelSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}

const numberFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 });
const TILE_SIZE = 512;
const HISTORIC_ENTRY_RESOLUTION = 1.25;
const historicScanOrder = new Intl.Collator("vi", { numeric: true });

function historicSheetLayer(sheet: HistoricSheet) {
  return sheet.scale === 1000 ? "detail" : "base";
}

function historicSheetReadable(scale: HistoricSheet["scale"], resolution: number) {
  if (scale === 1000) return resolution <= 1.2;
  if (scale === 2000) return resolution <= 3;
  return true;
}

export function historicSheetsAt(overlay: HistoricCadOverlay, view: HistoricCadView, center: number[], resolution: number) {
  const matching = (overlay.sheets ?? []).filter(sheet => {
    const layer = historicSheetLayer(sheet);
    const enabled = layer === "detail" ? view.detail : view.backdrop === "base";
    return enabled && view.opacity > 0 && historicSheetReadable(sheet.scale, resolution)
      && containsCoordinate(overlay[layer].extent, center) && containsCoordinate(sheet.extent, center);
  });
  const scale = Math.min(...matching.map(sheet => sheet.scale));
  return matching.filter(sheet => sheet.scale === scale).sort((left, right) => historicScanOrder.compare(left.code, right.code));
}

// Only move an overview camera. Keep a detailed view or a selected case in place.
export function historicEntryCamera(center: number[] | undefined, resolution: number | undefined,
  extent: number[], preferredExtent: number[], hasTarget: boolean) {
  if (hasTarget) return null;
  const inside = center && center.length >= 2 && center.every(Number.isFinite)
    && containsCoordinate(extent, center);
  if (inside && resolution !== undefined && Number.isFinite(resolution)
      && resolution > 0 && resolution <= HISTORIC_ENTRY_RESOLUTION) return null;
  const near = inside && containsCoordinate(preferredExtent, center!);
  const nextCenter = near ? center! : [(preferredExtent[0] + preferredExtent[2]) / 2,
    (preferredExtent[1] + preferredExtent[3]) / 2];
  return { center: nextCenter.slice(), resolution: resolution !== undefined && Number.isFinite(resolution)
    && resolution > 0 ? Math.min(resolution, HISTORIC_ENTRY_RESOLUTION) : HISTORIC_ENTRY_RESOLUTION };
}
const MAX_START_SPAN = 24_000;
const MAX_TRACKED_RASTER_TILES = 512;
const SHEET_LABEL_RESOLUTION = .9;
const DETAIL_LABEL_RESOLUTION = .55;
const VIEWPORT_CACHE_FEATURES = 18_000;
const VISIBLE_FEATURE_BATCH = 440;
// Danh mục mới tạo đối tượng mới, tự loại cache của phiên hoặc phiên bản trước.
const cadastralCache = new WeakMap<CadastralVectorMap, Map<string, MapFeature[]>>();
const scanCache = new WeakMap<CadastralVectorMap, { blob: Blob; extent: number[] }>();

function mapCache(source: CadastralVectorMap | undefined) {
  if (!source) return new Map<string, MapFeature[]>();
  const cached = cadastralCache.get(source);
  if (cached) return cached;
  const records = new Map<string, MapFeature[]>();
  cadastralCache.set(source, records);
  return records;
}

const outline = new Stroke({ color: "#1d4ed8", width: 3 });
const parcelOutline = new Style({ stroke: new Stroke({ color: "#60a5fa", width: 1 }), fill: new Fill({ color: "#1d4ed810" }) });
const contextStyles = {
  ROAD: new Style({ stroke: new Stroke({ color: "#526678", width: 1.7 }) }),
  WATER: new Style({ stroke: new Stroke({ color: "#78aac7", width: 1.8 }) }),
  ADMIN: new Style({ stroke: new Stroke({ color: "#865a9d", width: 1.6, lineDash: [5, 3] }) }),
};
const styles = new Map<string, Style | Style[]>();
const referenceStroke = new Stroke({ color: "#778a91", width: .75 });
const referenceBoundary = new Style({ stroke: referenceStroke });
const cadastral2014ReferenceBoundary = new Style({
  stroke: referenceStroke,
  geometry: feature => feature.get("referenceDisplayGeometry"),
});
const legacyPaint = {
  residential: "#F3CC8C", agriculture: "#C3DE99", rice: "#D3E4B6", publicUse: "#DED4ED", water: "#83C9EE",
  road: "#FDFCF8", building: "#B1A497", unknown: "#E5E7EB", selected: "#1D4ED8", forest: "#C3DE99",
};

export const cadastralPaint = {
  residential: "#F1A5CF", agriculture: "#E4C89C", rice: "#F6E57B", publicUse: "#DBC4E5", water: "#80DCE1",
  road: "#F1AC57", building: "#AA9281", unknown: "#E4E6EB", selected: "#09675F", forest: "#A5D58C",
};

export const cadastralLegend = [
  ["Đất ở", cadastralPaint.residential], ["Đất lúa", cadastralPaint.rice],
  ["Mặt nước và thủy sản", cadastralPaint.water], ["Giao thông", cadastralPaint.road],
  ["Đất rừng", cadastralPaint.forest], ["Đất nông nghiệp khác", cadastralPaint.agriculture],
  ["Đất công cộng", cadastralPaint.publicUse], ["Nhà và công trình", cadastralPaint.building],
  ["Chưa phân loại", cadastralPaint.unknown],
] as const;

export const cadastralContextPaint: Record<string, { label: string; stroke: string; fill: string; width: number }> = {
  ROAD: { label: "Giao thông", stroke: "#BC783B", fill: cadastralPaint.road, width: 1.35 },
  WATER: { label: "Ao, hồ và thủy hệ", stroke: "#3599A5", fill: cadastralPaint.water, width: 1.8 },
  BUILDING: { label: "Nhà và công trình", stroke: "#745F53", fill: cadastralPaint.building, width: 1.35 },
};

const cadastralDefaultSymbols: Record<string, CadastralSymbol> = {
  ROAD: cadastralContextPaint.ROAD, WATER: cadastralContextPaint.WATER, BUILDING: cadastralContextPaint.BUILDING,
  ADMIN: { label: "Địa giới", stroke: "#383B42", dash: [9, 3, 2, 3] },
  MARK: { label: "Mốc", stroke: "#263642" },
  LABEL: { label: "Nhãn bản đồ", stroke: "#263642" },
  OTHER: { label: "Chưa phân loại", stroke: "#7D8794", dash: [2, 4] },
};


const landGroupByCode: Record<string, keyof typeof cadastralPaint> = {
  ODT: "residential", ONT: "residential",
  LUA: "rice", LUC: "rice", LUK: "rice", LUN: "rice",
  BHK: "agriculture", NHK: "agriculture", HNK: "agriculture", LNK: "agriculture", CLN: "agriculture",
  RSX: "forest", RPH: "forest", RDD: "forest",
  DGD: "publicUse", DSH: "publicUse", DYT: "publicUse", DVH: "publicUse", TSC: "publicUse",
  SON: "water", MNC: "water", NTS: "water", TSN: "water", DTL: "water", DGT: "road",
};
const engineeringStroke: Record<string, string> = { ROAD: "#92979C", WATER: "#237BA9", BUILDING: "#786c5e" };
const cadastralLayerOrder: Record<string, number> = { ROAD: 3, WATER: 4, BUILDING: 5, SHEET_FRAME: 6, LABEL: 8 };

export function cadastralLandFill(code: unknown, historicalScan = false) {
  const groups = typeof code === "string" ? code.toUpperCase().split("+")
    .map(part => landGroupByCode[part.trim()]) : [];
  const group = groups.includes("residential") ? "residential" : groups[0] ?? "unknown";
  const palette = historicalScan ? legacyPaint : cadastralPaint;
  return Object.hasOwn(palette, group) ? palette[group] : palette.unknown;
}

export function parcelLabelText(number: string, radius: number, resolution: number,
  landCode: unknown, recordedAreaM2: unknown) {
  const cadastralNumber = parcelLabelFont(number, radius, resolution);
  if (!cadastralNumber) return "";
  if (resolution > DETAIL_LABEL_RESOLUTION) return number;
  const code = typeof landCode === "string" && /^[A-Z]{3}(?:\s*\+\s*[A-Z]{3})*$/.test(landCode) ? landCode : "";
  const area = typeof recordedAreaM2 === "number" && Number.isFinite(recordedAreaM2) && recordedAreaM2 > 0
    ? cadastralAreaFormat.format(recordedAreaM2) + " m²" : "";
  if (!code && !area) return number;

  const detailFontSize = Math.min(cadastralNumber, 10);
  const availablePixels = radius / resolution;
  const stackedLines = code && area ? [number, code, area] : [number, code || area];
  const lines = [number, [code, area].filter(Boolean).join(" · ")];
  for (const layout of [lines, stackedLines]) {
    const halfWidth = Math.max(...layout.map(text => text.length)) * detailFontSize * .36 + 3;
    const halfHeight = layout.length * detailFontSize * .675 + 2;
    if (availablePixels >= Math.hypot(halfWidth, halfHeight)) return layout.join("\n");
  }
  return number;
}

const cadastralAreaFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 6 });

export function parcelLabelFont(number: string, radius: number, resolution: number) {
  if (!/^\d{1,10}$/.test(number) || !Number.isFinite(radius)
      || !Number.isFinite(resolution) || resolution <= 0) return 0;
  const pixels = radius / resolution;
  for (const fontSize of [12, 10, 9]) {
    // Chừa khoảng đệm và viền chữ trong ranh thửa.
    if (pixels >= Math.hypot(number.length * fontSize * .37 + 2, fontSize * .65 + 2)) return fontSize;
  }
  return 0;
}

export function cadastralStartExtent(confirmed: readonly number[], source: readonly number[]) {
  const span = Math.max(confirmed[2] - confirmed[0], confirmed[3] - confirmed[1]);
  const padding = Math.max(240, Math.min(650, span * .65));
  return [Math.max(source[0], confirmed[0] - padding), Math.max(source[1], confirmed[1] - padding),
    Math.min(source[2], confirmed[2] + padding), Math.min(source[3], confirmed[3] + padding)];
}
export function fitCadArrival(view: View, extent: number[], size: number[] | undefined) {
  if (!size || size.length !== 2 || size.some(value => !Number.isFinite(value) || value <= 0)
    || extent.length !== 4 || !extent.every(Number.isFinite) || extent[0] >= extent[2] || extent[1] >= extent[3]) return false;
  const padding = [Math.min(32, size[1] * .08), Math.min(32, size[0] * .05),
    Math.min(72, size[1] * .12), Math.min(88, size[0] * .1)];
  view.fit(extent, { size, padding });
  return true;
}

export function canDisplayCadRing(pilot: CadPilot, group: CadGroup) {
  const source = pilot.sources.find(item => item.group === group);
  if (!source) return false;
  if (group === "CADASTRAL_2014") return true;
  const cadastral = pilot.sources.find(item => item.group === "CADASTRAL_2014");
  if (cadastral && !cadastral.tiles && !source.tiles) return true;
  return Boolean(pilot.alignedGroups?.includes("CADASTRAL_2014") && pilot.alignedGroups.includes(group));
}

export function cadInitialExtent(pilot: CadPilot, group: CadGroup, vectorMap?: CadastralVectorMap) {
  const selected = pilot.sources.find(source => source.group === group);
  const selectedExtent = selected && cadSourceExtent(selected);
  if (!canDisplayCadRing(pilot, group)) return selectedExtent;
  return cadastralWorkExtent(vectorMap)
    ?? pilot.sources.find(source => source.group === "CADASTRAL_2014")?.extent ?? selectedExtent;
}

export function cadastralWorkExtent(map: CadastralVectorMap | undefined): [number, number, number, number] | undefined {
  const validExtent = (extent: number[]) =>
    extent.length === 4 && extent.every(Number.isFinite) && extent[0] < extent[2] && extent[1] < extent[3];
  if (map?.overviewExtent && validExtent(map.overviewExtent)) return map.overviewExtent;
  const extents = Object.values(map?.report.deepReview ?? {}).map(sheet => sheet.cadExtent).filter(validExtent);
  if (!extents.length) return map?.extent;
  const result = createEmpty();
  for (const extent of extents) extend(result, extent);
  return [result[0], result[1], result[2], result[3]];
}

const cadastral2014FrameLayers = new Set(["RGP", "MANH", "KHUNG", "KHUNGDC", "PHANMANH", "PHAN-MANH"]);
const cadastral2014CadSha256 = "a0730175b9e570905323a68182829c93811c46569156f207e348b0fdfd89d60e";
// Audited grid entities in HaAn_2014_2015.dxf, including copies drawn on parcel and road layers.
const cadastral2014RoadGridHandles = new Set(["99346", "F0438", "F0616", "F0619", "F062F"]);
const cadastral2014ReferenceGridHandles = new Set([
  "99345", "99347", "DB7AF", "DDD46", "E216B", "E241F", "E2EC0", "E38E2", "E38E3", "E429E",
  "E6399", "E63A0", "E9A7F", "ED4D7", "ED74F", "EDAF8", "EE88E", "EF898",
  "F0432", "F0434", "F0436", "F043A", "F0479", "F047A", "F6B0F", "F6B10", "F6B11", "F6B12",
]);
type CadFeatureSource = MapFeature["properties"]["cadSource"];

export function isCadSheetGridLine(layer: unknown, geometry: unknown) {
  if (layer !== "LEDUONG" || !(geometry instanceof LineString)) return false;
  const corners = geometry.getCoordinates();
  if (corners.length !== 5) return false;
  // The source layer also contains closed, axis-aligned 1,000-unit grid squares.
  const size = 1_000;
  const precision = .01;
  const [minX, minY, maxX, maxY] = geometry.getExtent();
  if (Math.abs(maxX - minX - size) > precision || Math.abs(maxY - minY - size) > precision
      || Math.hypot(corners[0][0] - corners[4][0], corners[0][1] - corners[4][1]) > precision) return false;
  const gridCorners = corners.slice(0, 4).map(([x, y]) =>
    2 * Math.round((x - minX) / size) + Math.round((y - minY) / size));
  if (new Set(gridCorners).size !== 4) return false;
  return corners.slice(1).every(([x, y], index) => {
    const dx = Math.abs(x - corners[index][0]);
    const dy = Math.abs(y - corners[index][1]);
    return (dx < precision && Math.abs(dy - size) < precision)
      || (dy < precision && Math.abs(dx - size) < precision);
  });
}

export function hideCadastral2014Grid(kind: string, source: CadFeatureSource, geometry: unknown, sheetLabel: boolean) {
  if (kind === "PARCEL" || kind === "SURVEY_PARCEL") return false;
  if (kind === "SHEET_FRAME" || kind === "LABEL" && sheetLabel) return true;
  const layer = source?.layer;
  if (layer && cadastral2014FrameLayers.has(layer)) return true;
  if (layer !== "LEDUONG") return false;
  return isCadSheetGridLine(layer, geometry)
    || (source?.source === cadastral2014CadSha256 && cadastral2014RoadGridHandles.has(source.handle ?? ""));
}

export function cadastral2014ReferenceGeometry(geometry: Geometry, source: CadFeatureSource): Geometry | undefined {
  if (source?.source !== cadastral2014CadSha256 || source.layer !== "NOI") return geometry;
  if (geometry instanceof LineString && cadastral2014ReferenceGridHandles.has(source.handle ?? "")) return undefined;
  const handles = source.handles;
  if (!(geometry instanceof MultiLineString) || !handles?.some(handle => cadastral2014ReferenceGridHandles.has(handle))) {
    return geometry;
  }
  const lines = geometry.getLineStrings();
  if (lines.length !== handles.length) return geometry;
  const visible = lines.filter((_, index) => !cadastral2014ReferenceGridHandles.has(handles[index]));
  return visible.length ? new MultiLineString(visible) : undefined;
}

export function cadastralContextKind(feature: import("ol/Feature.js").FeatureLike) {
  const kind = String(feature.get("kind") ?? "");
  if (kind === "PARCEL" || kind === "SURVEY_PARCEL" || kind === "BOUNDARY_REFERENCE") return kind;
  if (feature.get("semanticStatus") === "REVIEW") return "OTHER";
  if (kind !== "LABEL" || feature.getGeometry()?.getType() !== "Point") return kind;

  const semantic = feature.get("semanticClass");
  if (feature.get("semanticStatus") === "SOURCE_CHECKED") {
    if (semantic === "WATER_NAME") return "WATER";
    if (semantic === "ROAD_NAME" || semantic === "ROAD_SURFACE_NOTE") return "ROAD";
  }
  const source: CadFeatureSource = feature.get("cadSource");
  if (!source?.handle || !/^[a-f0-9]{64}$/.test(source.source)) return kind;
  const label = String(feature.get("label") ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").toLowerCase().trim();
  if (source.layer === "THUYHE" && /^(?:ao|ho|song|suoi|kenh|muong|lach)(?:\s|$)/.test(label)) return "WATER";
  return kind;
}

export function cadastralStyle(feature: import("ol/Feature.js").FeatureLike, resolution: number,
  symbols?: Record<string, CadastralSymbol>, map2014 = false) {
  const kind = map2014 ? cadastralContextKind(feature) : String(feature.get("kind") ?? "");
  if (map2014 && hideCadastral2014Grid(kind, feature.get("cadSource"), feature.getGeometry(), Boolean(feature.get("sheetNumber")))) {
    return undefined;
  }
  const symbol = symbols?.[kind === "SURVEY_PARCEL" ? feature.get("state") === "CANDIDATE" ? "CANDIDATE" : "PARCEL" : kind]
    ?? (map2014 ? cadastralDefaultSymbols[kind] : undefined);
  if (kind !== "SURVEY_PARCEL") {
    if (kind === "BOUNDARY_REFERENCE") {
      if (!map2014) return referenceBoundary;
      return feature.get("referenceDisplayGeometry") ? cadastral2014ReferenceBoundary : undefined;
    }
    if (resolution > 1.9 && kind === "BUILDING" || resolution > 6 && kind === "OTHER") return undefined;
    if (!symbol) {
      if (kind === "ROAD" || kind === "WATER" || kind === "ADMIN") return contextStyles[kind];
      return parcelOutline;
    }
    const shape = feature.getGeometry()?.getType();
    const technical = feature.get("technicalDetail") === true;
    const namedObject = shape === "Point" && (kind === "WATER" || kind === "ROAD" || technical);
    if ((namedObject && resolution > 0.85) || (technical && resolution > 1.25)) return undefined;
    const label = kind === "LABEL" || namedObject ? String(feature.get("label") ?? "") : "";
    if ((kind === "LABEL" || namedObject) && !label) return undefined;
    const sheetLabel = kind === "LABEL" && Boolean(feature.get("sheetNumber"));
    if (sheetLabel && resolution < SHEET_LABEL_RESOLUTION) return undefined;
    if (kind === "MARK" && resolution > .65) return undefined;
    const palette = map2014 ? cadastralPaint : legacyPaint;
    const engineeringFill: Record<string, string> = { ROAD: palette.road, WATER: palette.water, BUILDING: palette.building };
    const role = feature.get("geometryRole");
    const area = (shape === "Polygon" || shape === "MultiPolygon") && role !== "EDGE" && role !== "ANNOTATION" && role !== "ANCHOR";
    const technicalFill = area ? engineeringFill[kind] : undefined;
    const paint = map2014 ? cadastralContextPaint[kind] : undefined;
    const stroke = paint?.stroke ?? engineeringStroke[kind] ?? symbol.stroke;
    const key = ["class", kind, map2014, stroke, symbol.dash?.join(), label, sheetLabel, technicalFill].join("|");
    const existing = styles.get(key);
    if (existing) return existing;
    const style = new Style({ zIndex: namedObject ? 9 : cadastralLayerOrder[kind] ?? 2,
      fill: technicalFill ? new Fill({ color: technicalFill }) : undefined,
      stroke: new Stroke({ color: stroke, width: paint?.width ?? (kind === "WATER" ? 1.8 : 1.35), lineDash: symbol.dash }),
      text: label ? new Text({ text: label,
        font: sheetLabel ? (map2014 ? "700 14px system-ui" : "750 23px system-ui") : "12px system-ui",
        fill: new Fill({ color: sheetLabel ? (map2014 ? "#254B53" : "#982756") : stroke }),
        stroke: new Stroke({ color: "#fff", width: 3 }),
        backgroundFill: sheetLabel && !map2014 ? new Fill({ color: "#fff5fa" }) : undefined,
        backgroundStroke: sheetLabel && !map2014 ? new Stroke({ color: "#da91b3", width: 1 }) : undefined,
        padding: sheetLabel ? [3, 5, 3, 5] : undefined }) : undefined,
      image: kind === "MARK" ? new Circle({ radius: 3, stroke: new Stroke({ color: symbol.stroke, width: 2 }) }) : undefined });
    styles.set(key, style);
    return style;
  }
  const number = String(feature.get("parcelNumber") ?? "");
  const verified = feature.get("state") === "CORROBORATED";
  const canLabel = resolution < SHEET_LABEL_RESOLUTION || verified && resolution < 2;
  if (canLabel && feature instanceof Feature && feature.get("labelRadius") === undefined) setLabelRadius(feature);
  const radius = Number(feature.get("labelRadius") ?? 0);
  const fontSize = canLabel ? parcelLabelFont(number, radius, resolution) : 0;
  const registerCode = verified ? feature.get("landCode") : undefined;
  const cadCode = map2014 ? feature.get("cadLandCode") : undefined;
  const landCode = registerCode ?? cadCode;
  const parcel = map2014 && fontSize
    ? parcelLabelText(number, radius, resolution, landCode, verified ? feature.get("recordedAreaM2") : undefined)
    : fontSize ? number : "";
  const color = cadastralLandFill(landCode, !map2014);
  const stroke = verified ? "#3f464e" : "#747B84";
  const key = ["parcel", verified, color, parcel, fontSize].join("|");
  const existing = styles.get(key);
  if (existing) return existing;
  const outline = new Style({ zIndex: 1,
    fill: new Fill({ color }),
    stroke: new Stroke({ color: stroke, width: verified ? (map2014 ? 1.15 : 1.23) : .82, lineDash: verified ? undefined : [3, 2] }),
  });
  const style = parcel ? [outline, new Style({ zIndex: 7,
    geometry: item => item.get("labelAnchor"),
    text: new Text({ text: parcel, font: (parcel.includes("\n") ? Math.min(10, fontSize) : fontSize) + "px system-ui",
      overflow: false, fill: new Fill({ color: verified ? "#183b35" : "#3f5457" }),
      stroke: new Stroke({ color: "#fff", width: map2014 ? 1.4 : 2 }) }),
  })] : outline;
  if (styles.size >= 1800) styles.clear();
  styles.set(key, style);
  return style;
}
function cadastralStylePass(style: Style | Style[] | undefined, labels: boolean) {
  if (!style) return undefined;
  if (Array.isArray(style)) return labels ? style.slice(1) : style[0];
  return Boolean(style.getText()) === labels ? style : undefined;
}

function watchCadastralLabels(view: View, labels: VectorLayer<VectorSource>) {
  const band = () => {
    const resolution = view.getResolution() ?? Infinity;
    return resolution >= SHEET_LABEL_RESOLUTION ? 0 : resolution > DETAIL_LABEL_RESOLUTION ? 1 : 2;
  };
  let current = band();
  let stop: (() => void) | undefined;
  const update = () => {
    const next = band();
    if (next === current) return;
    current = next;
    stop?.();
    stop = animateMapDisplay(140, progress => labels.setOpacity(.25 + .75 * progress));
  };
  view.on("change:resolution", update);
  return () => { view.un("change:resolution", update); stop?.(); };
}

function setLabelRadius(feature: Feature<Geometry>) {
  const shape = feature.getGeometry();
  let geometry: Polygon | undefined;
  if (shape instanceof Polygon) geometry = shape;
  if (shape instanceof MultiPolygon) {
    for (const part of shape.getPolygons()) {
      if (!geometry || part.getArea() > geometry.getArea()) geometry = part;
    }
  }
  if (!geometry) return;
  const [x, y] = geometry.getInteriorPoint().getCoordinates();
  const anchor = [x, y];
  if (!geometry.intersectsCoordinate(anchor)) return;
  let radius = Infinity;
  // Giữ cả hộp nhãn bên trong ranh, kể cả gần lỗ trong thửa.
  for (const ring of geometry.getLinearRings()) {
    const edge = ring.getClosestPoint(anchor);
    radius = Math.min(radius, Math.hypot(x - edge[0], y - edge[1]));
  }
  feature.set("labelRadius", radius, true);
  feature.set("labelAnchor", new Point(anchor), true);
}

const parcelHover = workspaceHover;
const parcelHighlight = workspaceSelected;

type CadRasterLayer = ImageLayer<ImageStatic> | TileLayer<XYZ>;

export function cadTileWindows(coordinates: readonly number[], available?: ReadonlySet<string>) {
  const [zoom, column, row] = coordinates;
  if (coordinates.length !== 3 || !coordinates.every(Number.isSafeInteger) || zoom < 0 || zoom > 16
    || column < 0 || row < 0 || column >= 2 ** zoom || row >= 2 ** zoom) return [];
  const windows: { key: string; scale: number; column: number; row: number }[] = [];
  for (let parentZoom = zoom; parentZoom >= 0; parentZoom--) {
    const scale = 2 ** (zoom - parentZoom);
    const parentColumn = Math.floor(column / scale);
    const parentRow = Math.floor(row / scale);
    const key = [parentZoom, parentColumn, parentRow].join("/");
    if (!available || available.has(key)) windows.push({
      key, scale, column: column - parentColumn * scale, row: row - parentRow * scale,
    });
  }
  return windows;
}

export function cadRasterGrid(span: number, gridWest: number, gridNorth: number, maxZoom: number) {
  return new TileGrid({
    origin: [gridWest, gridNorth],
    extent: [gridWest, gridNorth - span, gridWest + span, gridNorth],
    resolutions: Array.from({ length: maxZoom + 1 }, (_, zoom) => span / TILE_SIZE / 2 ** zoom),
    tileSize: TILE_SIZE,
  });
}

interface CadRasterCoverage {
  missing: boolean;
  outside: boolean;
  scale: number;
  blank?: boolean;
}

export function cadRasterCoverage(grid: TileGrid, viewport: number[], resolution: number,
  available?: ReadonlySet<string>, rendered?: ReadonlyMap<string, number | null>, sourceExtent = grid.getExtent(),
  content?: ReadonlyMap<string, boolean>, footprint?: Polygon, obscuredBy: Polygon[] = []) {
  const gridExtent = grid.getExtent();
  if (!sourceExtent || !gridExtent || viewport.length !== 4 || !viewport.every(Number.isFinite)
    || !Number.isFinite(resolution) || resolution <= 0) return null;
  const bounds = [Math.max(viewport[0], sourceExtent[0], gridExtent[0]),
    Math.max(viewport[1], sourceExtent[1], gridExtent[1]),
    Math.min(viewport[2], sourceExtent[2], gridExtent[2]), Math.min(viewport[3], sourceExtent[3], gridExtent[3])];
  if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return { missing: false, outside: true, scale: 1 };
  const zoom = grid.getZForResolution(resolution);
  const range = grid.getTileRangeForExtentAndZ(bounds, zoom);
  const full = grid.getFullTileRange(zoom);
  if (!full) return null;
  let missing = false;
  let scale = 1;
  let blank = content !== undefined;
  let visibleTiles = 0;
  for (let x = Math.max(range.minX, full.minX); x <= Math.min(range.maxX, full.maxX); x++) {
    for (let y = Math.max(range.minY, full.minY); y <= Math.min(range.maxY, full.maxY); y++) {
      const tileBounds = grid.getTileCoordExtent([zoom, x, y]);
      const cell = [Math.max(bounds[0], tileBounds[0]), Math.max(bounds[1], tileBounds[1]),
        Math.min(bounds[2], tileBounds[2]), Math.min(bounds[3], tileBounds[3])];
      if (footprint && !footprint.intersectsExtent(cell)
        || obscuredBy.some(mask => cadFootprintCoversExtent(mask, cell))) continue;
      visibleTiles++;
      const key = [zoom, x, y].join("/");
      const factor = rendered?.has(key) ? rendered.get(key) : cadTileWindows([zoom, x, y], available)[0]?.scale;
      if (content?.get(key) !== false) blank = false;
      if (factor == null) missing = true;
      else scale = Math.max(scale, factor * grid.getResolution(zoom) / resolution);
    }
  }
  if (!visibleTiles) return { missing: false, outside: true, scale: 1 };
  return { missing, outside: false, scale, ...(blank && { blank: true }) };
}

export function cadFootprintCoversExtent(footprint: Polygon, bounds: number[]) {
  const corners = [[bounds[0], bounds[1]], [bounds[2], bounds[1]],
    [bounds[2], bounds[3]], [bounds[0], bounds[3]]];
  if (!corners.every(point => footprint.intersectsCoordinate(point))) return false;
  return !footprint.getCoordinates().some(ring => new LineString(ring).intersectsExtent(bounds));
}

export function combineCadRasterCoverage(parts: (CadRasterCoverage | null)[]): CadRasterCoverage {
  const visible = parts.filter((part): part is CadRasterCoverage => part !== null && !part.outside);
  if (!visible.length) return { missing: false, outside: true, scale: 1 };
  return { missing: visible.some(part => part.missing), outside: false,
    scale: Math.max(...visible.map(part => part.scale)),
    ...(visible.every(part => part.blank) && { blank: true }) };
}

export function cadRasterHasInk(pixels: Uint8ClampedArray) {
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] > 0 && (pixels[index] > 0 || pixels[index + 1] > 0 || pixels[index + 2] > 0)) return true;
  }
  return false;
}

function cadImageHasContent(image: HTMLImageElement | HTMLCanvasElement) {
  const canvas = image instanceof HTMLCanvasElement ? image : document.createElement("canvas");
  if (image instanceof HTMLImageElement) {
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
  }
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return undefined;
  try {
    if (image !== canvas) context.drawImage(image, 0, 0);
    return cadRasterHasInk(context.getImageData(0, 0, canvas.width, canvas.height).data);
  } catch (error) {
    // A cross-origin image can be displayed without inspecting its pixels.
    if (error instanceof DOMException && error.name === "SecurityError") return undefined;
    throw error;
  }
}

function cadReferenceTiles(baseUrl: string, available: ReadonlySet<string> | undefined,
  recordTile: (key: string, scale: number | null, hasContent?: boolean) => void) {
  const parentImages = new Map<string, Promise<HTMLImageElement>>();
  function imageAt(key: string, cache: boolean) {
    const cached = cache && parentImages.get(key);
    if (cached) return cached;
    const image = new Image();
    image.src = baseUrl + "/" + key;
    const decoded = image.decode().then(() => image);
    if (cache) {
      if (parentImages.size >= 24) {
        const first = parentImages.keys().next().value;
        if (first !== undefined) parentImages.delete(first);
      }
      parentImages.set(key, decoded);
      void decoded.catch(() => { if (parentImages.get(key) === decoded) parentImages.delete(key); });
    }
    return decoded;
  }

  return async (tile: ImageTile) => {
    const coordinates = tile.getTileCoord();
    const requested = coordinates.join("/");
    for (const window of cadTileWindows(coordinates, available)) {
      try {
        const image = await imageAt(window.key, window.scale > 1);
        if (tile.getState() !== TileState.LOADING) return;
        if (window.scale === 1) {
          recordTile(requested, 1, cadImageHasContent(image));
          tile.setImage(image);
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = TILE_SIZE;
        canvas.height = TILE_SIZE;
        const context = canvas.getContext("2d");
        if (!context) break;
        const width = image.naturalWidth / window.scale;
        const height = image.naturalHeight / window.scale;
        context.imageSmoothingEnabled = false;
        context.drawImage(image, window.column * width, window.row * height, width, height, 0, 0, TILE_SIZE, TILE_SIZE);
        recordTile(requested, window.scale, cadImageHasContent(canvas));
        tile.setImage(canvas);
        return;
      } catch {
        // Try the prepared parent image when the detailed image cannot be loaded.
      }
    }
    if (tile.getState() === TileState.LOADING) {
      recordTile(requested, null);
      tile.setState(TileState.ERROR);
    }
  };
}

export function comparisonClip(width: number, split: number, side: "left" | "right") {
  const edge = width * split / 100;
  return side === "left" ? [0, edge] : [edge, width];
}

export function clipReference(layer: CadRasterLayer | VectorLayer<VectorSource>, position: () => number | null, side: "left" | "right" = "right") {
  let clipped = false;
  layer.on("prerender", event => {
    const ctx = event.context;
    if (!(ctx instanceof CanvasRenderingContext2D) || !event.frameState) return;
    const [width, height] = event.frameState.size;
    const split = position();
    if (split === null) return;
    const [left, right] = comparisonClip(width, split, side);
    ctx.save();
    ctx.beginPath();
    for (const corner of [[left, 0], [right, 0], [right, height], [left, height]]) {
      ctx.lineTo(...getRenderPixel(event, corner) as [number, number]);
    }
    ctx.closePath();
    ctx.clip();
    clipped = true;
  });
  layer.on("postrender", event => {
    if (clipped && event.context instanceof CanvasRenderingContext2D) event.context.restore();
    clipped = false;
  });
}


function clipCadFootprint(layer: CadRasterLayer, map: OlMap, footprint: Polygon) {
  let clipped = false;
  layer.on("prerender", event => {
    const context = event.context;
    if (!(context instanceof CanvasRenderingContext2D) || !event.frameState) return;
    context.save();
    context.beginPath();
    for (const ring of footprint.getCoordinates()) {
      ring.forEach((coordinate, index) => {
        const pixel = getRenderPixel(event, map.getPixelFromCoordinate(coordinate));
        if (index === 0) context.moveTo(pixel[0], pixel[1]);
        else context.lineTo(pixel[0], pixel[1]);
      });
      context.closePath();
    }
    context.clip("evenodd");
    clipped = true;
  });
  layer.on("postrender", event => {
    if (clipped && event.context instanceof CanvasRenderingContext2D) event.context.restore();
    clipped = false;
  });
}

export interface MapStatusMessage {
  text: string;
  error?: boolean;
  action?: { label: string; onClick: () => void };
}

export function MapStatus({ messages, details, detailsLabel = "Thông tin bản đồ", className = "" }: {
  messages: MapStatusMessage[];
  details?: ReactNode;
  detailsLabel?: string;
  className?: string;
}) {
  const [primary, ...additional] = messages;
  return <div className={"atlas-canvas-status " + className}>
    {primary && <p className={"atlas-surface" + (primary.error ? " core-error" : "")} role="status">
      {primary.text}{primary.action && <> <button type="button" onClick={primary.action.onClick}>
        {primary.action.label}
      </button></>}
    </p>}
    {(details || additional.length > 0) && <details className="atlas-surface map-status-details">
      <summary>{detailsLabel}</summary>
      {additional.map(message => <p key={message.text}>{message.text}</p>)}
      {details}
    </details>}
  </div>;
}

export function MapSwipeHandle({ originalLabel, leftLabel = "Vector", label = "Thanh phân cách bản gốc", onChange }: {
  originalLabel: string;
  leftLabel?: string;
  label?: string;
  onChange: (value: number) => void;
}) {
  const [position, setPosition] = useState(50);
  const queued = useRef<number | null>(null);
  useEffect(() => () => {
    if (queued.current !== null) cancelAnimationFrame(queued.current);
  }, []);

  function moveTo(value: number) {
    const next = Math.min(100, Math.max(0, value));
    if (queued.current !== null) cancelAnimationFrame(queued.current);
    queued.current = requestAnimationFrame(() => {
      queued.current = null;
      setPosition(next);
      onChange(next);
    });
  }

  return <div className="cad-pilot-swipe" style={{ left: position + "%" }}>
    <div className="cad-swipe-labels" aria-hidden="true"><span>{leftLabel}</span><span>{originalLabel}</span></div>
    <button className="cad-swipe-grip" type="button" role="slider" aria-label={label}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position)}
      aria-orientation="horizontal" title="Kéo hoặc dùng phím mũi tên"
      onPointerDown={event => {
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const viewport = event.currentTarget.closest(".atlas-map")?.getBoundingClientRect();
        if (viewport?.width) moveTo(100 * (event.clientX - viewport.left) / viewport.width);
      }}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const values: Record<string, number> = { ArrowLeft: position - 2, ArrowRight: position + 2, Home: 0, End: 100 };
        moveTo(values[event.key]);
      }}>
      <span aria-hidden="true">‹ ›</span>
    </button>
  </div>;
}

export function LocalScanVectorMap({ sheet, onSelect, onSessionExpired, parcelFocus,
  selectedParcelId, compareReference, cameras, overviewRequest = 0 }: {
  overviewRequest?: number;
  sheet: CadastralVectorMap;
  compareReference: boolean;
  cameras?: Map<string, WorkspaceCamera>;
  parcelFocus?: WorkspaceParcelFocus;
  selectedParcelId?: string;
  onSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const localMap = useRef<OlMap | null>(null);
  const lastOverview = useRef(overviewRequest);
  const scanImage = useRef<{ url: string; extent: number[] } | undefined>(undefined);
  const scanLayer = useRef<ImageLayer<ImageStatic> | undefined>(undefined);
  const selectedFeature = useRef<Feature<Geometry> | undefined>(undefined);
  const splitRef = useRef({ value: 50, enabled: compareReference });
  const [firstFeature, setFirstFeature] = useState<MapFeature>();
  const current = useRef({ onSelect, onSessionExpired, selectedParcelId });
  const [error, setError] = useState("");
  const [scanReady, setScanReady] = useState(false);
  useEffect(() => {
    current.current = { onSelect, onSessionExpired, selectedParcelId };
  }, [onSelect, onSessionExpired, selectedParcelId]);
  useEffect(() => {
    const element = target.current;
    const extent = sheet.extent;
    if (!element || !extent) return;
    const source = new VectorSource();
    const layer = new VectorLayer({ source, zIndex: 5,
      style: (feature, resolution) => cadastralStylePass(cadastralStyle(feature, resolution), false) });
    const labels = new VectorLayer({ source, zIndex: 6, declutter: true,
      style: (feature, resolution) => cadastralStylePass(cadastralStyle(feature, resolution), true) });
    const projection = new Projection({ code: "HLAS:SCAN:" + sheet.mapId, extent, units: "pixels" });
    const view = new View({ projection, extent: sheet.reviewPilot ? undefined : extent,
      maxResolution: sheet.reviewPilot ? 16 : undefined, constrainOnlyCenter: true, showFullExtent: true });
    const stopLabels = watchCadastralLabels(view, labels);
    const map = new OlMap({ target: element, view, layers: [layer, labels],
      interactions: defaultInteractions({ onFocusOnly: false }),
      controls: defaultControls({ zoom: false, attribution: false, rotate: false }) });
    const zoomTarget = element.closest(".atlas-stage")?.querySelector<HTMLElement>("[data-atlas-zoom]");
    if (zoomTarget) map.addControl(new Zoom({
      target: zoomTarget, className: "atlas-zoom", zoomInTipLabel: "Phóng to", zoomOutTipLabel: "Thu nhỏ",
    }));
    localMap.current = map;
    const hovered = new Feature<Geometry>();
    hovered.set("hover", true);
    const selected = new Feature<Geometry>();
    selectedFeature.current = selected;
    map.addLayer(new VectorLayer({ style: feature => feature.get("hover") ? parcelHover : parcelHighlight, zIndex: 9,
      source: new VectorSource({ features: [hovered, selected] }) }));
    const cameraKey = "scan:" + sheet.mapId;
    if (!restoreWorkspaceCamera(view, cameras, cameraKey)) view.fit(extent, { padding: [55, 35, 55, 35] });
    const cancelSearchCamera = () => view.cancelAnimations();
    element.addEventListener("pointerdown", cancelSearchCamera);
    element.addEventListener("wheel", cancelSearchCamera, { passive: true });
    let stopPulse: (() => void) | undefined;
    const format = new GeoJSON();
    const records = new Map<string, MapFeature>();
    let hover: Feature<Geometry> | null = null;
    const request = new AbortController();
    const load = () => {
      const cache = mapCache(sheet);
      const key = "1997/" + sheet.mapId + "/" + extent.join(",");
      const cached = cache.get(key);
      const pending = cached ? Promise.resolve(cached) :
        readCadastralVectorFeatures(1997, sheet.mapId, extent, false, request.signal).then(result => result.features);
      void pending.then(features => {
        if (request.signal.aborted) return;
        if (!cached) cache.set(key, features);
        setFirstFeature(features[0]);
        source.addFeatures(features.flatMap(record => {
          const geometry = format.readGeometry(record.geometry);
          if (!geometry) return [];
          records.set(record.id, record);
          const feature = new Feature(geometry);
          feature.setId(record.id);
          feature.setProperties(record.properties, true);
          setLabelRadius(feature);
          if (record.id === current.current.selectedParcelId) selected.setGeometry(geometry);
          return [feature];
        }));
        setError("");
      }).catch((failure: unknown) => {
        if (request.signal.aborted) return;
        if (isExpiredSession(failure)) current.current.onSessionExpired();
        else setError("Chưa tải được ranh của tờ này.");
      });
    };
    map.on("pointermove", event => {
      const hit = event.dragging ? null : map.forEachFeatureAtPixel(event.pixel, feature => feature,
        { layerFilter: candidate => candidate === layer });
      if (hit === hover) return;
      hover = hit instanceof Feature ? hit : null;
      hovered.setGeometry(hover?.getGeometry());
      element.style.cursor = hover ? "pointer" : "";
    });
    map.on("singleclick", event => {
      const hit = map.forEachFeatureAtPixel(event.pixel, feature => feature,
        { layerFilter: candidate => candidate === layer });
      const record = hit ? records.get(String(hit.getId())) : undefined;
      if (hit instanceof Feature) {
        selected.setGeometry(hit.getGeometry());
        stopPulse?.();
        stopPulse = pulseWorkspaceSelection(selected, () => map.render());
      }
      if (record) current.current.onSelect(record);
    });
    const firstFrame = requestAnimationFrame(load);
    return () => {
      cancelAnimationFrame(firstFrame);
      stopPulse?.();
      stopLabels();
      saveWorkspaceCamera(view, cameras, cameraKey);
      view.cancelAnimations();
      element.removeEventListener("pointerdown", cancelSearchCamera);
      element.removeEventListener("wheel", cancelSearchCamera);
      request.abort();
      setFirstFeature(undefined);
      setScanReady(false);
      if (scanImage.current) URL.revokeObjectURL(scanImage.current.url);
      scanImage.current = undefined;
      scanLayer.current = undefined;
      localMap.current = null;
      map.setTarget(undefined);
      map.dispose();
    };
  }, [sheet, cameras]);
  useEffect(() => {
    const view = localMap.current?.getView();
    if (!parcelFocus || !view) return;
    view.cancelAnimations();
    view.fit(parcelFocus.extent, { padding: workspaceMapPadding(target.current),
      duration: reduceMapMotion() ? 0 : workspaceTiming.search, easing: workspaceEaseOut,
      maxZoom: 19, callback: parcelFocus.onArrival });
  }, [sheet, parcelFocus]);
  useEffect(() => {
    if (overviewRequest === lastOverview.current) return;
    lastOverview.current = overviewRequest;
    if (sheet.extent) localMap.current?.getView().fit(sheet.extent, {
      padding: workspaceMapPadding(target.current), duration: reduceMapMotion() ? 0 : workspaceTiming.source,
    });
  }, [overviewRequest, sheet]);
  useEffect(() => {
    splitRef.current = { value: 50, enabled: compareReference };
    scanLayer.current?.setZIndex(compareReference ? 10 : 0);
    scanLayer.current?.setOpacity(compareReference ? 1 : .46);
    localMap.current?.render();
  }, [compareReference]);
  useEffect(() => {
    const map = localMap.current;
    if (!map || !firstFeature || !sheet.source || !compareReference) return;
    const abort = new AbortController();
    async function attach() {
      if (!map) return;
      if (!scanImage.current) {
        let cached = scanCache.get(sheet);
        if (!cached) {
          const info = await readCadastralVectorParcel(1997, sheet.mapId, firstFeature!.id, abort.signal);
          if (!info.scan || info.scan.id !== sheet.source || !Number.isFinite(info.scan.width)
              || !Number.isFinite(info.scan.height) || info.scan.width <= 0 || info.scan.height <= 0
              || info.scan.width > 4000 || info.scan.height > 4000) throw Error("Thiếu kích thước ảnh nguồn.");
          // Ảnh P3 dùng đúng extent pixel đã dùng khi số hóa.
          const response = await requestCore("/api/map-library/scans/" + encodeURIComponent(info.scan.id) + "?preview=true",
            { signal: abort.signal });
          cached = { blob: await response.blob(), extent: [0, -info.scan.height, info.scan.width, 0] };
          if (abort.signal.aborted) return;
          scanCache.set(sheet, cached);
        }
        scanImage.current = { url: URL.createObjectURL(cached.blob), extent: cached.extent };
      }
      if (abort.signal.aborted) return;
      const image = scanImage.current;
      if (!scanLayer.current) {
        scanLayer.current = new ImageLayer({ zIndex: splitRef.current.enabled ? 10 : 0,
          opacity: splitRef.current.enabled ? 1 : .46, source: new ImageStatic({
          url: image.url, imageExtent: image.extent, projection: map.getView().getProjection(),
        }) });
        clipReference(scanLayer.current, () => splitRef.current.enabled ? splitRef.current.value : 0);
        scanLayer.current.getSource()?.on("imageloadend", () => setScanReady(true));
        scanLayer.current.getSource()?.on("imageloaderror", () => setError("Không mở được nền scan P3."));
        map.addLayer(scanLayer.current);
      }
      map.getView().getProjection().setExtent(image.extent);
      scanLayer.current.setVisible(true);
      setError("");
    }
    void attach().catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) current.current.onSessionExpired();
      else setError("Chưa mở được bản quét làm nền. Vẫn có thể chọn ranh và xem sổ.");
    });
    return () => {
      abort.abort();
      scanLayer.current?.setVisible(false);
    };
  }, [sheet, compareReference, firstFeature]);
  return <>
    <div ref={target} className="core-map-target cad-pilot-map" data-vector="true"
      role="region" aria-label={"Vector tờ " + sheet.label + " năm 1997"} tabIndex={0} data-scan-ready={scanReady} />
    {compareReference && <MapSwipeHandle originalLabel="Bản quét" onChange={position => {
      splitRef.current.value = position;
      localMap.current?.render();
    }} />}
    {error && <p className="atlas-vector-message" role="status">{error}</p>}
  </>;
}

export function CadPilotMap({ pilot, ring, previewRing, group, compareReference, showCandidate,
  surveyOverlap, focusedZoneIndex,
  arrivalRequest, overviewRequest = 0, parcelVersionId, vectorMap, showReview = false, parcelFocus,
  selectedParcelId, cameras, fragments, activeFragment, onFragmentHover, onFragmentSelect,
  onParcelSelect, onSessionExpired, hiddenContext, historicView, historicScans, onOpenHistoricScan }: Props) {
  const target = useRef<HTMLDivElement>(null);
  const lastOverview = useRef(overviewRequest);
  const sourceFade = useRef<(() => void) | undefined>(undefined);
  const labelsRef = useRef<VectorLayer<VectorSource> | null>(null);
  const mapRef = useRef<OlMap | null>(null);
  const rasters = useRef(new Map<CadGroup, LayerGroup>());
  const historicLayers = useRef<Partial<Record<"p21" | "base" | "detail", TileLayer<XYZ>>>>({});
  const [historicOutside, setHistoricOutside] = useState(false);
  const [sheetsAtCenter, setSheetsAtCenter] = useState<HistoricSheet[]>([]);
  const [selectedHistoricScanId, setSelectedHistoricScanId] = useState("");
  const historicEntryMap = useRef<OlMap | null>(null);
  const historicSheetLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const ensureRaster = useRef<((group: CadGroup) => void) | null>(null);
  const reportCoverage = useRef<(() => void) | null>(null);
  const activeGroup = useRef<CadGroup | null>(null);
  const requestInitialFit = useRef<(() => void) | null>(null);
  const vectorSymbols = useRef(vectorMap?.symbols);
  const hiddenContextRef = useRef(hiddenContext);
  const showTechnical = hiddenContext?.includes("TECHNICAL") === false;
  const interacted = useRef(false);
  const perSourceView = useRef(new Map<CadGroup, { center: number[]; resolution: number }>());
  const ringLayer = useRef<VectorLayer<VectorSource>>(null);
  const previewLayer = useRef<VectorLayer<VectorSource>>(null);
  const candidateLayer = useRef<VectorLayer<VectorSource>>(null);
  const parcels = useRef<VectorSource>(null);
  const selected = useRef<Feature<Geometry> | null>(null);
  const selectedHighlight = useRef<Feature<Geometry> | null>(null);
  const fragmentLayer = useRef<VectorLayer<VectorSource> | null>(null);
  const fragmentSelection = useRef(activeFragment);
  const fragmentHandlers = useRef({ onFragmentHover, onFragmentSelect });
  const selectedId = useRef(selectedParcelId);
  const parcelLayerRef = useRef<VectorLayer<VectorSource>>(null);
  const selectionLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const featureRecords = useRef(new Map<string, MapFeature>());
  const callbacks = useRef({ onParcelSelect, onSessionExpired });
  const [parcelStatus, setParcelStatus] = useState("");
  const cadSha256 = pilot.sources.find(source => source.group === "CADASTRAL_2014")?.tiles?.sha256;

  useEffect(() => {
    callbacks.current = { onParcelSelect, onSessionExpired };
  }, [onParcelSelect, onSessionExpired]);
  const showHistoric = group === "CADASTRAL_2014" && !compareReference && historicView !== undefined;
  const mode = useRef({ compareReference: false, split: 50, historic: false });

  const [loaded, setLoaded] = useState<Partial<Record<CadGroup, boolean>>>({});
  const [baseReady, setBaseReady] = useState<Partial<Record<CadGroup, boolean>>>({});
  const [rasterCoverage, setRasterCoverage] = useState<Partial<Record<CadGroup, CadRasterCoverage>>>({});
  const [referenceLabels, setReferenceLabels] = useState<Partial<Record<CadGroup, string[]>>>({});
  const [tracing, setTracing] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [arriving, setArriving] = useState(false);
  const activeRasterSource = pilot.sources.find(source => source.group === group);
  const defaultExtent = (pilot.sources.find(source => source.group === "CADASTRAL_2014") ?? pilot.sources[0]).extent;
  const initialExtent = cadInitialExtent(pilot, group, vectorMap) ?? defaultExtent;
  const initialViewState = useRef({ group, extent: initialExtent, hasTarget: Boolean(ring || parcelFocus) });
  initialViewState.current = { group, extent: initialExtent, hasTarget: Boolean(ring || parcelFocus) };
  const comparisonExtent = pilot.alignedGroups?.includes(group) ? pilot.alignedExtent : undefined;
  const matchingTarget = ring !== null && pilot.target.length > 0 && sameCadTarget(ring, pilot.target);
  const matchingOverlap = surveyOverlap && surveyOverlap !== "error" ? surveyOverlap : null;
  const area = matchingOverlap?.areaCad2 ?? null;
  const candidate = matchingOverlap?.geometry && area !== null
    ? { geometry: matchingOverlap.geometry, area, handle: matchingOverlap.handles.join(", ") } : null;
  const sharedRing = canDisplayCadRing(pilot, group);
  const ringNeedsAlignmentReview = Boolean(ring && group !== "CADASTRAL_2014" && sharedRing
    && (!comparisonExtent || !ring.every(point => containsCoordinate(comparisonExtent, point))));

  useEffect(() => {
    const mapTarget = target.current;
    if (!mapTarget) return;
    const element: HTMLDivElement = mapTarget;
    const world = createEmpty();
    let minResolution = Infinity;
    for (const source of pilot.sources) {
      extend(world, cadSourceExtent(source));
      for (const asset of cadRasterAssets(source)) {
        if (asset.tiles) minResolution = Math.min(minResolution, asset.tiles.span / TILE_SIZE / 2 ** asset.tiles.maxZoom);
      }
    }
    if (pilot.historicOverlay) {
      for (const key of ["p21", "base", "detail"] as const) {
        const asset = pilot.historicOverlay[key];
        extend(world, asset.extent);
        if (asset.tiles) minResolution = Math.min(minResolution, asset.tiles.span / TILE_SIZE / 2 ** asset.tiles.maxZoom);
      }
    }
    const projection = new Projection({ code: "HLAS:CAD-NATIVE", extent: world });
    const viewOptions: ViewOptions = { projection, extent: world, constrainOnlyCenter: true, showFullExtent: true };
    if (Number.isFinite(minResolution)) viewOptions.minResolution = minResolution;
    const map = new OlMap({
      target: element,
      maxTilesLoading: 3,
      // Atlas chiếm toàn màn hình, cho phép kéo và zoom trực tiếp trên bản đồ.
      interactions: defaultInteractions({ onFocusOnly: false }),
      controls: defaultControls({ zoom: false, attribution: false, rotate: false }),
      view: new View(viewOptions),
    });
    const zoomTarget = element.closest(".atlas-stage")?.querySelector<HTMLElement>("[data-atlas-zoom]");
    if (zoomTarget) map.addControl(new Zoom({
      target: zoomTarget, className: "atlas-zoom", zoomInTipLabel: "Phóng to", zoomOutTipLabel: "Thu nhỏ",
    }));
    const sourceLayers = new Map<CadGroup, LayerGroup>();
    const rasterParts = new Map<CadGroup, { input: CadRasterAsset; layer: CadRasterLayer; footprint?: Polygon }[]>();
    const renderedTiles = new Map<string, Map<string, number | null>>();
    const tileContent = new Map<string, Map<string, boolean>>();
    function checkCoverage() {
      const group = activeGroup.current;
      const layer = group && sourceLayers.get(group);
      const parts = group && rasterParts.get(group);
      if (!group || !parts || !layer?.getVisible()) return;
      const size = map.getSize();
      const resolution = map.getView().getResolution();
      if (!size || !resolution) return;
      const bounds = map.getView().calculateExtent(size);
      if (group === "CADASTRAL_2014" && mode.current.compareReference) {
        const split = mode.current.split;
        if (split === 100) {
          setRasterCoverage(previous => previous[group]?.missing || previous[group]?.outside || previous[group]?.blank || previous[group]?.scale !== 1
            ? { ...previous, [group]: { missing: false, outside: false, scale: 1 } } : previous);
          return;
        }
        bounds[0] += (bounds[2] - bounds[0]) * split / 100;
      }
      const labels: string[] = [];
      const coverage = combineCadRasterCoverage(parts.map((part, index) => {
        const { input, layer, footprint } = part;
        if (!(layer instanceof TileLayer) || !input.tiles) return null;
        const grid = layer.getSource()?.getTileGrid();
        if (!grid) return null;
        const masks = parts.slice(index + 1).flatMap(next => next.footprint ? [next.footprint] : []);
        const key = input.tiles.baseUrl;
        const result = cadRasterCoverage(grid, bounds, resolution, input.tiles.availableTiles,
          renderedTiles.get(key), input.extent, tileContent.get(key), footprint, masks);
        if (result && !result.outside && input.referenceOnly && input.label) labels.push(input.label);
        return result;
      }));
      setReferenceLabels(previous => previous[group]?.join("/") === labels.join("/")
        ? previous : { ...previous, [group]: labels });
      setRasterCoverage(previous => {
        const current = previous[group];
        if (current?.missing === coverage.missing && current.outside === coverage.outside
          && current.scale === coverage.scale && current.blank === coverage.blank) return previous;
        return { ...previous, [group]: coverage };
      });
    }
    reportCoverage.current = checkCoverage;
    const transition = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 220;
    ensureRaster.current = (requested: CadGroup) => {
      if (sourceLayers.has(requested)) return;
      const input = pilot.sources.find(item => item.group === requested);
      if (!input) return;
      const markLoaded = (ready: boolean) => setLoaded(previous => previous[requested] === ready
        ? previous : { ...previous, [requested]: ready });
      const parts = cadRasterAssets(input).map(asset => {
        const footprint = asset.displayFootprint ? new Polygon(asset.displayFootprint.coordinates) : undefined;
        let layer: CadRasterLayer;
        if (asset.tiles) {
          const { baseUrl, span, gridWest, gridNorth, maxZoom, availableTiles } = asset.tiles;
          const tileGrid = cadRasterGrid(span, gridWest, gridNorth, maxZoom);
          const rendered = new Map<string, number | null>();
          const content = new Map<string, boolean>();
          renderedTiles.set(baseUrl, rendered);
          tileContent.set(baseUrl, content);
          const loadReference = cadReferenceTiles(baseUrl, availableTiles, (key, scale, hasContent) => {
            if (mapRef.current !== map) return;
            if (rendered.size >= MAX_TRACKED_RASTER_TILES && !rendered.has(key)) {
              const oldest = rendered.keys().next().value;
              if (oldest !== undefined) {
                rendered.delete(oldest);
                content.delete(oldest);
              }
            }
            rendered.set(key, scale);
            if (hasContent === undefined) content.delete(key);
            else content.set(key, hasContent);
          });
          const source = new XYZ({ projection, tileGrid, wrapX: false, transition, interpolate: false,
            tileUrlFunction: coordinates => {
              if (!coordinates || (footprint && !footprint.intersectsExtent(tileGrid.getTileCoordExtent(coordinates)))) {
                return undefined;
              }
              return cadTileWindows(coordinates, availableTiles).length
                ? baseUrl + "/" + coordinates.join("/") : undefined;
            },
            tileLoadFunction: tile => { if (tile instanceof ImageTile) void loadReference(tile); },
          });
          source.on("tileloadend", () => {
            markLoaded(true);
            setBaseReady(previous => previous[requested] ? previous : { ...previous, [requested]: true });
            checkCoverage();
          });
          source.on("tileloaderror", checkCoverage);
          layer = new TileLayer({ source, extent: footprint?.getExtent() ?? asset.extent, cacheSize: 256 });
        } else {
          const source = new ImageStatic({ url: asset.url, imageExtent: asset.extent, projection });
          source.on("imageloadend", () => markLoaded(true));
          source.on("imageloaderror", () => markLoaded(false));
          layer = new ImageLayer({ source });
        }
        if (footprint) clipCadFootprint(layer, map, footprint);
        if (requested === "CADASTRAL_2014") clipReference(layer, () =>
          mode.current.compareReference ? mode.current.split : null);
        return { input: asset, layer, footprint };
      });
      const layer = new LayerGroup({ layers: parts.map(part => part.layer), visible: false });
      rasterParts.set(requested, parts);
      sourceLayers.set(requested, layer);
      map.addLayer(layer);
    };

    if (pilot.historicOverlay) {
      for (const key of ["p21", "base", "detail"] as const) {
        const asset = pilot.historicOverlay[key];
        const tiles = asset.tiles;
        if (!tiles) continue;
        const tileGrid = cadRasterGrid(tiles.span, tiles.gridWest, tiles.gridNorth, tiles.maxZoom);
        const source = new XYZ({ projection, tileGrid, wrapX: false, interpolate: false,
          tileUrlFunction: coordinates => coordinates && intersects(asset.extent, tileGrid.getTileCoordExtent(coordinates))
            ? tiles.baseUrl + "/" + coordinates.join("/") : undefined,
        });
        const layer = new TileLayer({ source, extent: asset.extent, visible: false, zIndex: key === "detail" ? 8 : 7 });
        historicLayers.current[key] = layer;
        map.addLayer(layer);
      }
    }

    // Approximate source labels belong to the raster, independently of cadastral parcel features.
    const sheetCodes = new VectorLayer({
      zIndex: 9, visible: false, declutter: true, source: new VectorSource(),
      style: (feature, resolution) => {
        const scale = feature.get("sourceScale") as HistoricSheet["scale"];
        if (!historicSheetReadable(scale, resolution)) return undefined;
        return new Style({ text: new Text({ text: String(feature.get("sourceCode")),
          font: "600 12px system-ui", fill: new Fill({ color: "#075f62" }),
          stroke: new Stroke({ color: "#ffffff", width: 3 }),
          backgroundFill: new Fill({ color: "#ffffffdd" }), padding: [3, 5, 3, 5] }) });
      },
    });
    historicSheetLayerRef.current = sheetCodes;
    map.addLayer(sheetCodes);

    const parcelSource = new VectorSource();
    const parcelStyle = (feature: import("ol/Feature.js").FeatureLike, resolution: number) => {
      const kind = cadastralContextKind(feature);
      const context = kind === "LABEL" && feature.get("sheetNumber") ? "SHEET_FRAME" : kind;
      if (hiddenContextRef.current?.includes(context) || hiddenContextRef.current?.includes(kind)) return undefined;
      if (feature.get("technicalDetail") === true && hiddenContextRef.current?.includes("TECHNICAL")) return undefined;
      return cadastralStyle(feature, resolution, vectorSymbols.current, true);
    };
    const parcelLayer = new VectorLayer({ zIndex: 5, source: parcelSource, renderBuffer: 64,
      style: (feature, resolution) => cadastralStylePass(parcelStyle(feature, resolution), false),
    });
    const labelLayer = new VectorLayer({ zIndex: 6, source: parcelSource, declutter: true, renderBuffer: 64,
      renderOrder: (left, right) => {
        const rank = (feature: typeof left) => {
          if (feature.getId() === selectedId.current) return 0;
          if (feature.get("kind") === "LABEL" && feature.get("sheetNumber")) return 1;
          return feature.get("state") === "CORROBORATED" ? 2 : 3;
        };
        return rank(left) - rank(right);
      },
      style: (feature, resolution) => cadastralStylePass(parcelStyle(feature, resolution), true),
    });
    labelsRef.current = labelLayer;
    const stopLabels = watchCadastralLabels(map.getView(), labelLayer);
    clipReference(labelLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
    clipReference(parcelLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
    parcels.current = parcelLayer.getSource();
    parcelLayerRef.current = parcelLayer;
    map.addLayer(parcelLayer);
    map.addLayer(labelLayer);
    const hoveredOutline = new Feature<Geometry>();
    hoveredOutline.set("hover", true);
    const selectedOutline = new Feature<Geometry>();
    selectedHighlight.current = selectedOutline;
    const selectionLayer = new VectorLayer({ zIndex: 11, style: feature => feature.get("hover") ? parcelHover : parcelHighlight,
      source: new VectorSource({ features: [hoveredOutline, selectedOutline] }) });
    clipReference(selectionLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
    selectionLayerRef.current = selectionLayer;
    map.addLayer(selectionLayer);
    let hover: Feature<Geometry> | null = null;
    let hoverFrame = 0;
    function highlight(feature: Feature<Geometry> | null) {
      if (feature === hover) return;
      hover = feature;
      hoveredOutline.setGeometry(feature?.getGeometry());
      element.style.cursor = hover ? "pointer" : "";
    }
    const clearHover = () => {
      cancelAnimationFrame(hoverFrame);
      highlight(null);
    };
    const isVectorSide = (x: number) => !mode.current.historic && (!mode.current.compareReference
      || x < (map.getSize()?.[0] ?? 0) * mode.current.split / 100);
    const interactiveAtPixel = (pixel: number[]) => map.forEachFeatureAtPixel(pixel, feature => {
      if (!(feature instanceof Feature)) return undefined;
      const record = featureRecords.current.get(String(feature.getId()));
      return record?.properties.kind === "PARCEL" || record?.properties.kind === "SURVEY_PARCEL" ? feature : undefined;
    }, { layerFilter: layer => layer === parcelLayer, hitTolerance: 2 });
    element.addEventListener("pointerleave", clearHover);
    map.on("pointermove", event => {
      cancelAnimationFrame(hoverFrame);
      if (event.dragging || !isVectorSide(event.pixel[0])) {
        highlight(null);
        return;
      }
      hoverFrame = requestAnimationFrame(() => {
        let candidate: Feature<Geometry> | null = null;
        for (const feature of parcelLayer.getSource()?.getFeaturesAtCoordinate(event.coordinate) ?? []) {
          if (feature.get("kind") !== "SURVEY_PARCEL" && feature.get("kind") !== "PARCEL") continue;
          candidate = feature;
          if (feature.get("state") === "CORROBORATED") break;
        }
        highlight(candidate);
      });
    });
    let stopPulse: (() => void) | undefined;
    map.on("singleclick", event => {
      if (!isVectorSide(event.pixel[0])) return;
      if (fragmentAt(event.pixel)) return;
      const hit = interactiveAtPixel(event.pixel);
      if (!hit) return;
      selectedOutline.setGeometry(hit.getGeometry());
      stopPulse?.();
      stopPulse = pulseWorkspaceSelection(selectedOutline, () => map.render());
      const record = featureRecords.current.get(String(hit.getId()));
      if (record && (record.properties.kind === "PARCEL" || record.properties.kind === "SURVEY_PARCEL")) {
        callbacks.current.onParcelSelect(record);
      }
    });
    const fragmentsLayer = new VectorLayer({
      zIndex: 10,
      source: new VectorSource(),
      style: feature => workspaceFragmentStyle(String(feature.getId()), fragmentSelection.current),
    });
    fragmentLayer.current = fragmentsLayer;
    map.addLayer(fragmentsLayer);
    clipReference(fragmentsLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
    const fragmentAt = (pixel: number[]) => map.forEachFeatureAtPixel(pixel, feature => String(feature.getId()),
      { layerFilter: layer => layer === fragmentsLayer });
    let previousFragment: string | null = null;
    map.on("pointermove", event => {
      const id = event.dragging || !isVectorSide(event.pixel[0]) ? null : fragmentAt(event.pixel) ?? null;
      if (id !== previousFragment) {
        previousFragment = id;
        fragmentHandlers.current.onFragmentHover?.(id);
      }
    });
    element.addEventListener("pointerleave", clearFragmentHover);
    function clearFragmentHover() {
      previousFragment = null;
      fragmentHandlers.current.onFragmentHover?.(null);
    }
    map.on("singleclick", event => {
      if (!isVectorSide(event.pixel[0])) return;
      const id = fragmentAt(event.pixel);
      if (id) fragmentHandlers.current.onFragmentSelect?.(id);
    });

    const intersection = new VectorLayer({
      zIndex: 10,
      source: new VectorSource(),
      style: new Style({ fill: new Fill({ color: "#f4a11972" }), stroke: new Stroke({ color: "#a24508", width: 2 }) }),
    });
    const border = new VectorLayer({
      zIndex: 11,
      source: new VectorSource(),
      style: new Style({ stroke: outline, fill: new Fill({ color: "#2563eb18" }) }),
    });
    map.addLayer(intersection);
    const preview = new VectorLayer({
      zIndex: 12,
      source: new VectorSource(),
      style: new Style({ fill: new Fill({ color: "#f4a11937" }),
        stroke: new Stroke({ color: "#b45309", width: 3, lineDash: [8, 5] }) }),
    });
    map.addLayer(border);
    map.addLayer(preview);
    candidateLayer.current = intersection;
    ringLayer.current = border;
    previewLayer.current = preview;
    rasters.current = sourceLayers;
    activeGroup.current = null;
    perSourceView.current.clear();
    mapRef.current = map;
    const initialGroup = initialViewState.current.group;
    interacted.current = restoreWorkspaceCamera(map.getView(), cameras, "cad:" + initialGroup);
    let fittedExtent = "";
    let fitFrame = 0;
    function fitInitialView() {
      const state = initialViewState.current;
      if (interacted.current || state.hasTarget || state.group !== initialGroup) return;
      map.updateSize();
      const size = map.getSize();
      const key = state.extent.join(",") + "/" + size?.join(",");
      if (key === fittedExtent) return;
      if (fitCadArrival(map.getView(), state.extent, size)) fittedExtent = key;
    }
    const scheduleInitialFit = () => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(fitInitialView);
    };
    requestInitialFit.current = scheduleInitialFit;
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      map.updateSize();
      scheduleInitialFit();
    });
    resizeObserver?.observe(element);
    scheduleInitialFit();
    const viewport = map.getViewport();
    const recordInteraction = () => {
      interacted.current = true;
      map.getView().cancelAnimations();
    };
    viewport?.addEventListener("wheel", recordInteraction, { passive: true });
    viewport?.addEventListener("pointerdown", recordInteraction, { passive: true });
    viewport?.addEventListener("keydown", recordInteraction);
    zoomTarget?.addEventListener("pointerdown", recordInteraction, { passive: true });
    zoomTarget?.addEventListener("keydown", recordInteraction);
    map.on("moveend", () => {
      checkCoverage();
      const view = map.getView();
      element.dataset.view = JSON.stringify([view.getCenter(), view.getResolution()]);
    });
    return () => {
      clearHover();
      stopPulse?.();
      stopLabels();
      sourceFade.current?.();
      cancelAnimationFrame(fitFrame);
      resizeObserver?.disconnect();
      requestInitialFit.current = null;
      labelsRef.current = null;
      if (activeGroup.current) saveWorkspaceCamera(map.getView(), cameras, "cad:" + activeGroup.current);
      map.getView().cancelAnimations();
      element.removeEventListener("pointerleave", clearFragmentHover);
      fragmentLayer.current = null;
      selectedHighlight.current = null;
      element.removeEventListener("pointerleave", clearHover);
      viewport?.removeEventListener("wheel", recordInteraction);
      viewport?.removeEventListener("pointerdown", recordInteraction);
      viewport?.removeEventListener("keydown", recordInteraction);
      zoomTarget?.removeEventListener("pointerdown", recordInteraction);
      zoomTarget?.removeEventListener("keydown", recordInteraction);
      map.dispose();
      parcels.current = null;
      parcelLayerRef.current = null;
      selectionLayerRef.current = null;
      selected.current = null;
      mapRef.current = null;
      ensureRaster.current = null;
      reportCoverage.current = null;
      sourceLayers.clear();
      historicLayers.current = {};
      historicSheetLayerRef.current = null;
      historicEntryMap.current = null;
      ringLayer.current = null;
      previewLayer.current = null;
      candidateLayer.current = null;
    };
  }, [pilot, defaultExtent, cameras]);

  useEffect(() => {
    const map = mapRef.current;
    const source = parcels.current;
    if (!map || !source) return;
    const cadMap = map;
    const layerSource = source;
    source.clear(true);
    selectedHighlight.current?.setGeometry(undefined);
    featureRecords.current.clear();
    setParcelStatus("");
    if (group !== "CADASTRAL_2014" || showHistoric) return;
    if (!cadSha256 && !vectorMap) {
      setParcelStatus("Nguồn CAD chưa có lớp thửa đã xác minh.");
      return;
    }
    const versionId = parcelVersionId;
    const format = new GeoJSON();
    let request: AbortController | null = null;
    let timer: number | undefined;
    const cache = mapCache(vectorMap);
    const retained = new Map<string, Feature<Geometry>>();
    const renderedData = new Map<string, MapFeature>();
    let active = true;
    let displayedKey: string | null = null;
    let pendingKey: string | null = null;
    let loadedWindow: [number, number, number, number] | null = null;
    let loadedOverview: boolean | null = null;
    let displayFrame = 0;

    function load() {
      const size = cadMap.getSize();
      if (!size) return;
      const bounds = cadMap.getView().calculateExtent(size);
      const span = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
      if (loadedWindow && containsExtent(loadedWindow, bounds) && loadedOverview === (span > 1500)) return;
      const overview = span > 1500;
      if ((!vectorMap && span > 1500) || !intersects(bounds, defaultExtent)) {
        request?.abort();
        pendingKey = null;
        loadedWindow = null;
        layerSource.clear(true);
        selected.current = null;
        selectedHighlight.current?.setGeometry(undefined);
        displayedKey = null;
        featureRecords.current.clear();
        setParcelStatus("Di chuyển về phạm vi địa chính để chọn thửa.");
        return;
      }
      const horizontalPadding = (bounds[2] - bounds[0]) * .18;
      const verticalPadding = (bounds[3] - bounds[1]) * .18;
      const snapped: [number, number, number, number] = [
        Math.max(defaultExtent[0], Math.floor((bounds[0] - horizontalPadding) / 50) * 50),
        Math.max(defaultExtent[1], Math.floor((bounds[1] - verticalPadding) / 50) * 50),
        Math.min(defaultExtent[2], Math.ceil((bounds[2] + horizontalPadding) / 50) * 50),
        Math.min(defaultExtent[3], Math.ceil((bounds[3] + verticalPadding) / 50) * 50),
      ];
      const includeTechnical = showTechnical && !overview;
      const key = "2014/" + snapped.join(",") + "/" + String(overview) + "/" + String(showReview) + "/" + String(includeTechnical);
      if (key === displayedKey || key === pendingKey || snapped[0] >= snapped[2] || snapped[1] >= snapped[3]) return;
      request?.abort();
      cancelAnimationFrame(displayFrame);
      window.clearTimeout(timer);
      pendingKey = key;
      const abort = new AbortController();
      request = abort;
      function display(records: MapFeature[]) {
        if (!active || abort.signal.aborted) return;
        const incoming = new Set(records.map(record => record.id));
        for (const feature of layerSource.getFeatures()) {
          const id = String(feature.getId());
          if (incoming.has(id)) continue;
          layerSource.removeFeature(feature);
          featureRecords.current.delete(id);
        }
        loadedWindow = null;
        displayedKey = null;
        const ordered = records.slice().sort((left, right) =>
          Number(left.properties.kind === "SURVEY_PARCEL") - Number(right.properties.kind === "SURVEY_PARCEL"));
        let nextStart = 0;
        function drawBatch() {
          if (!active || abort.signal.aborted) return;
          const additions: Feature<Geometry>[] = [];
          for (const record of ordered.slice(nextStart, nextStart + VISIBLE_FEATURE_BATCH)) {
            let feature = retained.get(record.id);
            const oldRecord = renderedData.get(record.id);
            const reusableParcel = Boolean(feature && record.properties.kind === "SURVEY_PARCEL" &&
              oldRecord?.properties.kind === "SURVEY_PARCEL");
            if (!feature || (!reusableParcel && oldRecord !== record)) {
              const geometry = format.readGeometry(record.geometry);
              if (!geometry) continue;
              if (feature) feature.setGeometry(geometry);
              else {
                feature = new Feature(geometry);
                feature.setId(record.id);
                retained.set(record.id, feature);
              }
            }
            if (!feature) continue;
            if (oldRecord !== record && record.properties.kind === "BOUNDARY_REFERENCE") {
              const geometry = feature.getGeometry();
              feature.set("referenceDisplayGeometry",
                geometry && cadastral2014ReferenceGeometry(geometry, record.properties.cadSource), true);
            }
            feature.setProperties(record.properties, true);
            renderedData.set(record.id, record);
            featureRecords.current.set(record.id, record);
            if (!layerSource.hasFeature(feature)) additions.push(feature);
          }
          layerSource.addFeatures(additions);
          nextStart += VISIBLE_FEATURE_BATCH;
          const selection = selectedId.current ? layerSource.getFeatureById(selectedId.current) : null;
          selected.current = selection instanceof Feature ? selection : null;
          selectedHighlight.current?.setGeometry(selected.current?.getGeometry());
          if (nextStart < ordered.length) {
            displayFrame = requestAnimationFrame(drawBatch);
            return;
          }
          displayedKey = key;
          pendingKey = null;
          loadedWindow = snapped;
          loadedOverview = overview;
          for (const id of retained.keys()) {
            if (retained.size <= Math.max(4000, incoming.size)) break;
            if (incoming.has(id)) continue;
            retained.delete(id);
            renderedData.delete(id);
          }
          setParcelStatus(records.length ? "" : "Chưa có đối tượng địa chính trong vùng này.");
        }
        drawBatch();
      }
      timer = window.setTimeout(() => {
        const cached = cache.get(key);
        if (cached) {
          display(cached);
          return;
        }
        async function featuresForSource() {
          if (vectorMap) {
            return readCadastralVectorFeatures(2014, vectorMap.mapId, snapped, overview, abort.signal, showReview, includeTechnical);
          }
          if (versionId) {
            const official = await readViewport(versionId, snapped, abort.signal, { cadSha256 });
            if (official.features.length || official.nextCursor) return official;
          }
          return readSurveyViewport(cadSha256!, snapped, abort.signal);
        }
        void featuresForSource().then(page => {
          if (abort.signal.aborted) return;
          if (page.nextCursor) {
            display(vectorMap ? page.features : []);
            setParcelStatus("Phóng to để chọn thửa trong vùng dày.");
            return;
          }
          const budget = () => Array.from(cache.values()).reduce((count, list) => count + list.length, page.features.length);
          while (cache.size && (cache.size >= 4 || budget() > VIEWPORT_CACHE_FEATURES)) {
            const oldest = cache.keys().next().value;
            if (!oldest) break;
            cache.delete(oldest);
          }
          cache.set(key, page.features);
          display(page.features);
        }).catch((error: unknown) => {
          if (abort.signal.aborted) return;
          pendingKey = null;
          if (isExpiredSession(error)) callbacks.current.onSessionExpired();
          else setParcelStatus("Chưa tải được lớp ranh thửa.");
        });
      }, 120);
    }

    map.on("moveend", load);
    const start = requestAnimationFrame(load);
    return () => {
      active = false;
      cancelAnimationFrame(start);
      cancelAnimationFrame(displayFrame);
      window.clearTimeout(timer);
      request?.abort();
      map.un("moveend", load);
    };
  }, [pilot, group, parcelVersionId, vectorMap, cadSha256, showReview, showTechnical, defaultExtent, showHistoric]);

  useEffect(() => {
    hiddenContextRef.current = hiddenContext;
    parcels.current?.changed();
    labelsRef.current?.changed();
  }, [hiddenContext]);

  useEffect(() => {
    vectorSymbols.current = vectorMap?.symbols;
    requestInitialFit.current?.();
  }, [pilot, group, vectorMap, defaultExtent]);

  useEffect(() => {
    if (!parcelFocus || group !== "CADASTRAL_2014") return;
    const view = mapRef.current?.getView();
    if (!view) return;
    interacted.current = true;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setArriving(!reduced);
    view.cancelAnimations();
    view.fit(parcelFocus.extent, { padding: workspaceMapPadding(target.current),
      duration: reduced ? 0 : workspaceTiming.search, easing: workspaceEaseOut, maxZoom: 19,
      callback: completed => { setArriving(false); parcelFocus.onArrival?.(completed); } });
  }, [group, parcelFocus]);

  useEffect(() => {
    const source = parcels.current;
    if (!source) return;
    if (selectedId.current !== selectedParcelId) {
      selectedId.current = selectedParcelId;
      labelsRef.current?.changed();
    }
    const feature = selectedParcelId ? source.getFeatureById(selectedParcelId) : null;
    selected.current = feature instanceof Feature ? feature : null;
    selectedHighlight.current?.setGeometry(selected.current?.getGeometry());
  }, [pilot, selectedParcelId]);

  useEffect(() => {
    const map = mapRef.current;
    const selected = pilot.sources.find(source => source.group === group);
    if (!map || !selected) return;
    const view = map.getView();
    const center = view.getCenter();
    const resolution = view.getResolution();
    const previousGroup = activeGroup.current;
    const sharedView = Boolean(previousGroup && canDisplayCadRing(pilot, previousGroup) && sharedRing);

    const changedSource = previousGroup !== null && previousGroup !== group;
    if (activeGroup.current !== group) {
      if (activeGroup.current && center && resolution) {
        perSourceView.current.set(activeGroup.current, { center, resolution });
        saveWorkspaceCamera(view, cameras, "cad:" + activeGroup.current);
      }
      if (changedSource && selected.tiles && !sharedView && !restoreWorkspaceCamera(view, cameras, "cad:" + group)) {
        const previous = perSourceView.current.get(group);
        if (previous) {
          view.setCenter(previous.center);
          view.setResolution(previous.resolution);
        } else {
          const [west, south, east, north] = cadSourceExtent(selected);
          const focus = comparisonExtent;
          // Mở ở khu vực khảo sát khi bản vẽ có bảng chú giải hoặc chi tiết rất xa.
          const fitExtent = focus && selected.tiles.span > MAX_START_SPAN ? [
            Math.max(west, focus[0] - MAX_START_SPAN / 2),
            Math.max(south, focus[1] - MAX_START_SPAN / 2),
            Math.min(east, focus[2] + MAX_START_SPAN / 2),
            Math.min(north, focus[3] + MAX_START_SPAN / 2),
          ] : cadSourceExtent(selected);
          view.fit(group === "CADASTRAL_2014" ? cadastralWorkExtent(vectorMap) ?? fitExtent : fitExtent,
            { padding: [45, 46, 58, 46] });
        }
      }
      activeGroup.current = group;
    }
    mode.current.compareReference = compareReference;
    mode.current.historic = showHistoric;
    if (showHistoric) {
      interacted.current = true;
      sourceFade.current?.();
      parcelLayerRef.current?.setOpacity(1);
    }
    const showRaster = !showHistoric && (group !== "CADASTRAL_2014" || compareReference);
    if (showRaster) ensureRaster.current?.(group);
    for (const [id, layer] of rasters.current) {
      layer.setVisible(id === group && showRaster);
      layer.setZIndex(id === "CADASTRAL_2014" ? 10 : 1);
    }
    const showVector = group === "CADASTRAL_2014" && !showHistoric;
    parcelLayerRef.current?.setVisible(showVector);
    labelsRef.current?.setVisible(showVector);
    selectionLayerRef.current?.setVisible(showVector);
    if (changedSource && !compareReference && !showHistoric) {
      const canvasLayer = group === "CADASTRAL_2014" ? parcelLayerRef.current : rasters.current.get(group);
      sourceFade.current?.();
      sourceFade.current = animateMapDisplay(workspaceTiming.source, value => {
        canvasLayer?.setOpacity(workspaceEaseOut(value));
      });
    }
    reportCoverage.current?.();
    map.render();
  }, [pilot, group, compareReference, comparisonExtent, vectorMap, cameras, sharedRing, showHistoric]);

  useEffect(() => {
    if (overviewRequest === lastOverview.current) return;
    lastOverview.current = overviewRequest;
    const bounds = group === "CADASTRAL_2014"
      ? cadastralWorkExtent(vectorMap) ?? defaultExtent
      : activeRasterSource && cadSourceExtent(activeRasterSource);
    if (bounds) mapRef.current?.getView().fit(bounds, { padding: workspaceMapPadding(target.current),
      duration: reduceMapMotion() ? 0 : workspaceTiming.source });
  }, [overviewRequest, group, vectorMap, defaultExtent, pilot, activeRasterSource]);

  useEffect(() => {
    mode.current.split = 50;
    if (compareReference) mapRef.current?.render();
  }, [compareReference]);

  useEffect(() => {
    const source = ringLayer.current?.getSource();
    if (!source) return;
    source.clear();
    if (ring === null) {
      setTracing(false);
      return;
    }
    const feature = new Feature(new Polygon([ring]));
    source.addFeature(feature);
    setTracing(!reduceMapMotion());
    return traceWorkspaceRing(feature, ring, () => setTracing(false));
  }, [pilot, ring]);

  useEffect(() => {
    ringLayer.current?.setVisible(sharedRing);
    const source = previewLayer.current?.getSource();
    if (!source) return;
    source.clear();
    if (previewRing && group === "CADASTRAL_2014") {
      source.addFeature(new Feature(new Polygon([previewRing])));
    }
  }, [pilot, sharedRing, previewRing, group]);

  useEffect(() => {
    const map = mapRef.current;
    const selected = selectedId.current;
    const selectedGeometry = selected ? parcelLayerRef.current?.getSource()?.getFeatureById(selected)?.getGeometry() : undefined;
    const geometry = ring ? new Polygon([ring]) : selectedGeometry;
    if (!map || !geometry) return;
    interacted.current = true;
    const view = map.getView();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const frame = requestAnimationFrame(() => {
      map.updateSize();
      const size = map.getSize();
      if (!size) return;
      const space = target.current?.closest(".atlas-stage")
        ?.querySelector(".atlas-inspector[data-open='true']")?.getBoundingClientRect().width ?? 0;
      const padding: number[] = [90, Math.min(size[0] * .45, space + 56), 100, Math.min(size[0] * .22, 245)];
      setArriving(!reduced);
      view.cancelAnimations();
      view.fit(geometry.getExtent(), {
        padding, maxZoom: 20, duration: reduced ? 0 : 750,
        callback: completed => {
          if (completed && target.current) target.current.dataset.view = JSON.stringify([view.getCenter(), view.getResolution()]);
          setArriving(false);
        },
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      view.cancelAnimations();
    };
  }, [pilot, ring, arrivalRequest]);

  useEffect(() => {
    fragmentHandlers.current = { onFragmentHover, onFragmentSelect };
  }, [onFragmentHover, onFragmentSelect]);

  useEffect(() => {
    fragmentSelection.current = activeFragment;
    fragmentLayer.current?.changed();
  }, [activeFragment]);

  useEffect(() => {
    const layer = fragmentLayer.current;
    const source = layer?.getSource();
    if (!layer || !source) return;
    source.clear();
    const format = new GeoJSON();
    source.addFeatures((fragments ?? []).flatMap(item => {
      if (item.geometry.type !== "Polygon" && item.geometry.type !== "MultiPolygon") return [];
      const shape = format.readGeometry(item.geometry);
      if (!shape) return [];
      const feature = new Feature(shape);
      feature.setId(item.id);
      return [feature];
    }));
    if (!source.isEmpty()) return animateMapDisplay(workspaceTiming.intersection, progress => layer.setOpacity(progress));
  }, [pilot, fragments]);

  const focusedZone = focusedZoneIndex !== undefined ? matchingOverlap?.zones?.[focusedZoneIndex] : null;
  const overlapGeometry = focusedZone?.geometry ?? candidate?.geometry;
  useEffect(() => {
    const layer = candidateLayer.current;
    const source = layer?.getSource();
    if (!layer || !source) return;
    source.clear();
    if (!overlapGeometry || !showCandidate) {
      setRevealing(false);
      return;
    }
    const shape = new GeoJSON().readGeometry(overlapGeometry);
    if (!shape) return;
    source.addFeature(new Feature(shape));
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      layer.setOpacity(1);
      setRevealing(false);
      return;
    }
    setRevealing(true);
    layer.setOpacity(0);
    const start = performance.now();
    let frame = 0;
    const reveal = (time: number) => {
      const progress = Math.min(1, Math.max(0, (time - start) / workspaceTiming.intersection));
      layer.setOpacity(progress);
      if (progress < 1) frame = requestAnimationFrame(reveal);
      else setRevealing(false);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [pilot, overlapGeometry, showCandidate]);

  useEffect(() => {
    const map = mapRef.current;
    const overlay = pilot.historicOverlay;
    if (!showHistoric) historicEntryMap.current = null;
    if (!map || !overlay) return;
    // Entering 1997 is the only automatic zoom; layer toggles and panning never retrigger it.
    if (showHistoric && historicEntryMap.current !== map) {
      historicEntryMap.current = map;
      const view = map.getView();
      const camera = historicEntryCamera(view.getCenter(), view.getResolution(), overlay.base.extent,
        overlay.p21.extent, Boolean(ring || parcelFocus || selectedParcelId));
      if (camera) {
        interacted.current = true;
        view.cancelAnimations();
        if (reduceMapMotion() || !view.getCenter() || !view.getResolution()) {
          view.setCenter(camera.center);
          view.setResolution(camera.resolution);
        } else {
          view.animate({ ...camera, duration: 260, easing: workspaceEaseOut });
        }
      }
    }
    const visible: CadRasterAsset[] = [];
    for (const key of ["p21", "base", "detail"] as const) {
      const layer = historicLayers.current[key];
      const enabled = showHistoric && historicView !== undefined
        && (key === "detail" ? historicView.detail : historicView.backdrop === key);
      layer?.setVisible(enabled);
      layer?.setOpacity(historicView?.opacity ?? 1);
      if (enabled && (historicView?.opacity ?? 0) > 0) visible.push(overlay[key]);
    }
    function updateCoverage() {
      const size = map?.getSize();
      const center = map?.getView().getCenter();
      const resolution = map?.getView().getResolution();
      if (!size || !map || !center || resolution === undefined) return;
      const viewport = map.getView().calculateExtent(size);
      setHistoricOutside(visible.length > 0 && !visible.some(asset => intersects(asset.extent, viewport)));
      setSheetsAtCenter(showHistoric && historicView && overlay
        ? historicSheetsAt(overlay, historicView, center, resolution) : []);
    }
    updateCoverage();
    map.on("moveend", updateCoverage);
    map.on("change:size", updateCoverage);
    return () => {
      map.un("moveend", updateCoverage);
      map.un("change:size", updateCoverage);
    };
  }, [pilot, showHistoric, historicView, ring, parcelFocus, selectedParcelId]);

  useEffect(() => {
    const layer = historicSheetLayerRef.current;
    const source = layer?.getSource();
    if (!layer || !source) return;
    source.clear();
    if (showHistoric && historicView && historicView.opacity > 0) {
      for (const sheet of pilot.historicOverlay?.sheets ?? []) {
        const enabled = historicSheetLayer(sheet) === "detail"
          ? historicView.detail : historicView.backdrop === "base";
        if (!enabled) continue;
        source.addFeature(new Feature({ geometry: new Point(sheet.center), sourceCode: sheet.code, sourceScale: sheet.scale }));
      }
    }
    layer.setVisible(!source.isEmpty());
  }, [pilot, showHistoric, historicView]);

  function focusHistoric(overview: boolean) {
    const map = mapRef.current;
    const overlay = pilot.historicOverlay;
    if (!map || !overlay) return;
    const view = map.getView();
    interacted.current = true;
    view.cancelAnimations();
    const extent = overview ? overlay.base.extent : overlay.p21.extent;
    view.fit(extent, { padding: workspaceMapPadding(target.current), duration: reduceMapMotion() ? 0 : 260 });
  }

  const mapMessages: MapStatusMessage[] = [];
  const sheetAtCenter = sheetsAtCenter.length === 1 ? sheetsAtCenter[0] : undefined;
  const selectedHistoricScan = historicScans?.find(scan => scan.id === selectedHistoricScanId);
  const otherHistoricScans = historicScans?.filter(scan => !sheetsAtCenter.some(sheet => sheet.scanId === scan.id))
    .sort((left, right) => historicScanOrder.compare(left.label, right.label));
  if (showHistoric) {
    if (sheetsAtCenter.length > 0) {
      const codes = sheetsAtCenter.map(sheet => sheet.code).join(", ");
      mapMessages.push({
        text: "Tờ tham khảo " + codes + " · 1:" + sheetsAtCenter[0].scale,
        action: sheetAtCenter && onOpenHistoricScan ? { label: "Bản quét gốc",
          onClick: () => onOpenHistoricScan(sheetAtCenter.scanId) } : undefined,
      });
    }
    mapMessages.push({ text: "Bản đồ lịch sử được căn chỉnh tương đối, chỉ dùng tham khảo",
      action: historicOutside ? { label: "Về vùng P21", onClick: () => focusHistoric(false) } : undefined });
    if (historicOutside) mapMessages.push({ text: "Vùng đang xem nằm ngoài phạm vi ảnh 1997." });
  }
  const coverage = rasterCoverage[group];
  const showRasterStatus = group !== "CADASTRAL_2014" || compareReference;
  if (showRasterStatus && (coverage?.missing || coverage?.outside || loaded[group] === false)) {
    mapMessages.push({
      text: coverage?.outside ? "Vùng đang xem nằm ngoài phạm vi ảnh bản gốc." : "Ảnh bản gốc chưa tải đủ tại vùng đang xem.",
      error: true,
      action: { label: "Về vùng dữ liệu", onClick: () => {
        const focus = group === "CADASTRAL_2014" && vectorMap?.extent
          ? cadastralStartExtent(vectorMap.extent, defaultExtent)
          : comparisonExtent ?? (activeRasterSource && cadSourceExtent(activeRasterSource));
        if (focus) mapRef.current?.getView().fit(focus, { padding: [80, 60, 100, 60], duration: 240 });
      } },
    });
  }
  if (ring && group !== "CADASTRAL_2014" && !sharedRing) {
    mapMessages.push({ text: "Chưa có căn chỉnh để hiển thị ranh trên bản đồ này." });
  } else if (ringNeedsAlignmentReview) {
    mapMessages.push({ text: "Ranh hiển thị tham chiếu. Khu vực này chưa được kiểm định căn chỉnh." });
  }
  if (!showHistoric && group === "CADASTRAL_2014" && parcelStatus) mapMessages.push({ text: parcelStatus });
  if (showRasterStatus && !coverage?.missing && !coverage?.outside && loaded[group] !== false) {
    if (coverage?.blank) mapMessages.push({ text: "Ảnh bản gốc đã tải. Vùng đang xem không có nét hiển thị." });
    else if ((coverage?.scale ?? 1) > 2) {
      mapMessages.push({ text: "Ảnh đang được phóng quá độ nét hiện có. Thu nhỏ để xem rõ hơn." });
    }
  }
  if (ring && !candidate && showCandidate && group !== "CADASTRAL_2014"
    && (!sharedRing || surveyOverlap === "error" || matchingOverlap?.status === "INSUFFICIENT_DATA")) {
    mapMessages.push({ text: "Chưa có kết quả giao cắt đủ căn cứ cho ranh này." });
  }

  return <>
    <div ref={target} className="core-map-target cad-pilot-map" role="region"
      aria-label={showHistoric ? "Bản đồ địa chính 1997 tham khảo"
        : group === "CADASTRAL_2014" ? "Bản đồ vector địa chính 2014" : "Bản đồ khảo sát CAD"}
      data-historic={showHistoric}
      data-vector={group === "CADASTRAL_2014" && !compareReference && !showHistoric}
      tabIndex={0} data-source={group} data-raster-ready={loaded[group] === true} data-base-ready={baseReady[group] === true}
      data-target={ring !== null && sharedRing} data-tracing={tracing} data-arriving={arriving} data-revealing={revealing}
      data-raster-assets={activeRasterSource ? cadRasterAssets(activeRasterSource).length : 0}
      data-hatch={candidate && showCandidate ? candidate.handle : undefined} />
    {compareReference && <MapSwipeHandle originalLabel="CAD gốc" onChange={position => {
      mode.current.split = position;
      reportCoverage.current?.();
      mapRef.current?.render();
    }} />}
    {group === "CADASTRAL_2014" && !compareReference && !showHistoric && <details className="atlas-surface cadastral-legend">
      <summary>Chú giải địa chính</summary>
      <ul>{cadastralLegend.map(([label, color]) => <li key={label}>
        <span className="cadastral-legend-swatch" style={{ backgroundColor: color }} aria-hidden="true" />{label}
      </li>)}</ul>
      <p>Nét đứt thể hiện ranh tham chiếu.</p>
    </details>}
    <MapStatus className="cad-pilot-status" messages={mapMessages}
      detailsLabel={showHistoric ? "Bản quét gốc 1997" : group !== "CADASTRAL_2014" ? "Bản đồ tham chiếu" : "Thông tin bản đồ"}
      details={showHistoric ? <>
        <p><button type="button" onClick={() => focusHistoric(false)}>Về vùng 21 tờ P</button>{" "}
          <button type="button" onClick={() => focusHistoric(true)}>Xem toàn bộ 1997</button></p>
        {!!historicScans?.length && onOpenHistoricScan && <form onSubmit={event => {
          event.preventDefault();
          if (selectedHistoricScan) onOpenHistoricScan(selectedHistoricScan.id);
        }}>
          <label>Chọn tờ 1997 <select value={selectedHistoricScan?.id ?? ""}
            onChange={event => setSelectedHistoricScanId(event.currentTarget.value)}>
            <option value="">Chọn số hiệu tờ</option>
            {sheetsAtCenter.length > 0 && <optgroup label="Tờ tham khảo tại tâm bản đồ">
              {sheetsAtCenter.map(sheet => <option key={sheet.scanId} value={sheet.scanId}>{sheet.code}</option>)}
            </optgroup>}
            <optgroup label="Danh mục bản quét">
              {otherHistoricScans?.map(scan => <option key={scan.id} value={scan.id}>{scan.label}</option>)}
            </optgroup>
          </select></label>{" "}
          <button type="submit" disabled={!selectedHistoricScan}>Mở bản quét</button>
        </form>}
        {historicView?.backdrop === "p21" && <p>Chọn tờ P từ danh mục bản quét.</p>}
      </> : group !== "CADASTRAL_2014" ? <>
        <p>Tọa độ gốc · Hệ tọa độ chưa xác minh.</p>
        {!!referenceLabels[group]?.length && <p>{referenceLabels[group]?.join(", ")} · Chỉ dùng tham chiếu.</p>}
        {matchingTarget && <p>Thửa {pilot.parcel}, tờ {pilot.sheet} trong vùng khảo sát.</p>}
      </> : undefined} />
  </>;
}
