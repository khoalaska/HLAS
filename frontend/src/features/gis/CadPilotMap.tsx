import "ol/ol.css";
import { useEffect, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import GeoJSON from "ol/format/GeoJSON.js";
import type Geometry from "ol/geom/Geometry.js";
import { isExpiredSession, requestCore } from "../../coreApi";
import { readCadastralVectorFeatures, readCadastralVectorParcel, readSurveyViewport, readViewport,
  surveyOriginalPath, type CadastralSymbol, type CadastralVectorMap, type MapFeature, type SurveyIntersection } from "./mapApi";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import { containsCoordinate, containsExtent, createEmpty, extend, intersects } from "ol/extent.js";
import type { ViewOptions } from "ol/View.js";
import { defaults as defaultControls } from "ol/control/defaults.js";
import Zoom from "ol/control/Zoom.js";
import { defaults as defaultInteractions } from "ol/interaction/defaults.js";
import LineString from "ol/geom/LineString.js";
import MultiPoint from "ol/geom/MultiPoint.js";
import Polygon from "ol/geom/Polygon.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Point from "ol/geom/Point.js";
import ImageLayer from "ol/layer/Image.js";
import TileLayer from "ol/layer/Tile.js";
import VectorLayer from "ol/layer/Vector.js";
import Projection from "ol/proj/Projection.js";
import { getRenderPixel } from "ol/render.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import XYZ from "ol/source/XYZ.js";
import TileGrid from "ol/tilegrid/TileGrid.js";
import { Circle, Fill, Stroke, Style, Text } from "ol/style.js";
import { sameCadTarget, type CadGroup, type CadPilot, type CadPoint } from "./cadPilot";

interface Props {
  pilot: CadPilot;
  ring: CadPoint[] | null;
  previewRing: CadPoint[] | null;
  group: CadGroup;
  compareReference: boolean;
  showCandidate: boolean;
  surveyOverlap?: SurveyIntersection | "error" | null;
  focusedZoneIndex?: number;
  arrivalRequest: number;
  parcelVersionId?: string;
  vectorMap?: CadastralVectorMap;
  showReview?: boolean;
  hiddenContext?: string[];
  parcelFocus?: { extent: number[] };
  selectedParcelId?: string;
  onParcelSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}

const numberFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 });
function fmt(value: number | null | undefined) {
  return value == null ? "Chưa xác định" : numberFormat.format(value);
}

const TILE_SIZE = 512;
const MAX_START_SPAN = 24_000;
const DEMO_MIN_TILE_RESOLUTION = .18;
const SHEET_LABEL_RESOLUTION = .9;
const VIEWPORT_CACHE_FEATURES = 12_000;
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
const pointStyle = new Circle({ radius: 4, fill: new Fill({ color: "#1d4ed8" }) });
const parcelOutline = new Style({ stroke: new Stroke({ color: "#60a5fa", width: 1 }), fill: new Fill({ color: "#1d4ed810" }) });
const contextStyles = {
  ROAD: new Style({ stroke: new Stroke({ color: "#526678", width: 1.7 }) }),
  WATER: new Style({ stroke: new Stroke({ color: "#78aac7", width: 1.8 }) }),
  ADMIN: new Style({ stroke: new Stroke({ color: "#865a9d", width: 1.6, lineDash: [5, 3] }) }),
};
const styles = new Map<string, Style | Style[]>();
const referenceBoundary = new Style({ stroke: new Stroke({ color: "#778a91", width: .75 }) });
export const cadastralPaint = {
  residential: "#F3CC8C", agriculture: "#C3DE99", rice: "#D3E4B6", publicUse: "#DED4ED", water: "#83C9EE",
  road: "#FDFCF8", building: "#B1A497", unknown: "#E5E7EB", selected: "#1D4ED8",
};

const landGroupByCode: Record<string, keyof typeof cadastralPaint> = {
  ODT: "residential", ONT: "residential",
  LUA: "rice", LUC: "rice", LUK: "rice", LUN: "rice",
  BHK: "agriculture", NHK: "agriculture", CLN: "agriculture",
  DGD: "publicUse", DSH: "publicUse", DYT: "publicUse",
  SON: "water", MNC: "water", DGT: "road",
};
const engineeringFill: Record<string, string> = { ROAD: cadastralPaint.road, WATER: cadastralPaint.water, BUILDING: cadastralPaint.building };
const engineeringStroke: Record<string, string> = { ROAD: "#92979C", WATER: "#237BA9", BUILDING: "#786c5e" };
const cadastralLayerOrder: Record<string, number> = { ROAD: 3, WATER: 4, BUILDING: 5, SHEET_FRAME: 6, LABEL: 8 };

export function cadastralLandFill(code: unknown) {
  const group = typeof code === "string" && Object.hasOwn(landGroupByCode, code.trim().toUpperCase())
    ? landGroupByCode[code.trim().toUpperCase()] : "unknown";
  return cadastralPaint[group];
}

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
export function cadastralWorkExtent(map: CadastralVectorMap | undefined): [number, number, number, number] | undefined {
  const extents = Object.values(map?.report.deepReview ?? {}).map(sheet => sheet.cadExtent)
    .filter(extent => extent.length === 4 && extent.every(Number.isFinite) && extent[0] < extent[2] && extent[1] < extent[3]);
  if (!extents.length) return map?.extent;
  const result = createEmpty();
  for (const extent of extents) extend(result, extent);
  return [result[0], result[1], result[2], result[3]];
}

function cadastralStyle(feature: import("ol/Feature.js").FeatureLike, resolution: number,
  symbols?: Record<string, CadastralSymbol>) {
  const kind = String(feature.get("kind") ?? "");
  const symbol = symbols?.[kind === "SURVEY_PARCEL" ? feature.get("state") === "CANDIDATE" ? "CANDIDATE" : "PARCEL" : kind];
  if (kind !== "SURVEY_PARCEL") {
    if (kind === "BOUNDARY_REFERENCE") return referenceBoundary;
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
    const technicalFill = shape === "Polygon" || shape === "MultiPolygon" ? engineeringFill[kind] : undefined;
    const key = ["class", kind, symbol.stroke, symbol.dash?.join(), label, sheetLabel, technicalFill].join("|");
    const existing = styles.get(key);
    if (existing) return existing;
    const style = new Style({ zIndex: namedObject ? 9 : cadastralLayerOrder[kind] ?? 2,
      fill: technicalFill ? new Fill({ color: technicalFill }) : undefined,
      stroke: new Stroke({ color: engineeringStroke[kind] ?? symbol.stroke, width: kind === "WATER" ? 1.8 : 1.35, lineDash: symbol.dash }),
      text: label ? new Text({ text: label, font: sheetLabel ? "750 23px system-ui" : "12px system-ui",
        fill: new Fill({ color: sheetLabel ? "#982756" : engineeringStroke[kind] ?? symbol.stroke }),
        stroke: new Stroke({ color: "#fff", width: 3 }),
        backgroundFill: sheetLabel ? new Fill({ color: "#fff5fa" }) : undefined,
        backgroundStroke: sheetLabel ? new Stroke({ color: "#da91b3", width: 1 }) : undefined,
        padding: sheetLabel ? [3, 5, 3, 5] : undefined }) : undefined,
      image: kind === "MARK" ? new Circle({ radius: 3, stroke: new Stroke({ color: symbol.stroke, width: 2 }) }) : undefined });
    styles.set(key, style);
    return style;
  }
  const number = String(feature.get("parcelNumber") ?? "");
  const verified = feature.get("state") === "CORROBORATED";
  const canLabel = resolution < SHEET_LABEL_RESOLUTION || verified && resolution < 2;
  if (canLabel && feature instanceof Feature && feature.get("labelRadius") === undefined) setLabelRadius(feature);
  const fontSize = canLabel ? parcelLabelFont(number, Number(feature.get("labelRadius") ?? 0), resolution) : 0;
  const parcel = fontSize > 0 ? number : "";
  const color = cadastralLandFill(verified ? feature.get("landCode") : null);
  const stroke = verified ? "#3f464e" : "#838a92";
  const key = ["parcel", verified, color, parcel, fontSize].join("|");
  const existing = styles.get(key);
  if (existing) return existing;
  const outline = new Style({ zIndex: 1,
    fill: new Fill({ color }),
    stroke: new Stroke({ color: stroke, width: verified ? 1.23 : .82, lineDash: verified ? undefined : [3, 2] }),
  });
  const style = parcel ? [outline, new Style({ zIndex: 7,
    geometry: item => item.get("labelAnchor"),
    text: new Text({ text: parcel, font: fontSize + "px system-ui", overflow: false,
      fill: new Fill({ color: verified ? "#183b35" : "#3f5457" }), stroke: new Stroke({ color: "#fff", width: 2 }) }),
  })] : outline;
  if (styles.size >= 1800) styles.clear();
  styles.set(key, style);
  return style;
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

const parcelHover = new Style({ stroke: new Stroke({ color: "#0ea5e9", width: 3 }) });
const parcelHighlight = new Style({ stroke: new Stroke({ color: cadastralPaint.selected, width: 3 }) });

type CadRasterLayer = ImageLayer<ImageStatic> | TileLayer<XYZ>;

export function comparisonClip(width: number, split: number, side: "left" | "right") {
  const edge = width * split / 100;
  return side === "left" ? [0, edge] : [edge, width];
}

function clipReference(layer: CadRasterLayer | VectorLayer<VectorSource>, position: () => number | null, side: "left" | "right" = "right") {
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

export function MapSwipeHandle({ originalLabel, onChange }: {
  originalLabel: string;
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
    <div className="cad-swipe-labels" aria-hidden="true"><span>Vector</span><span>{originalLabel}</span></div>
    <button className="cad-swipe-grip" type="button" role="slider" aria-label="Thanh phân cách bản gốc"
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

export function LocalScanVectorMap({ sheet, onSelect, onSessionExpired, parcelFocus, selectedParcelId, compareReference }: {
  sheet: CadastralVectorMap;
  compareReference: boolean;
  parcelFocus?: { extent: number[] };
  selectedParcelId?: string;
  onSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const localMap = useRef<OlMap | null>(null);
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
    const layer = new VectorLayer({ source, zIndex: 5, declutter: true, style: cadastralStyle });
    const projection = new Projection({ code: "HLAS:SCAN:" + sheet.mapId, extent, units: "pixels" });
    const view = new View({ projection, extent: sheet.reviewPilot ? undefined : extent,
      maxResolution: sheet.reviewPilot ? 16 : undefined, constrainOnlyCenter: true, showFullExtent: true });
    const map = new OlMap({ target: element, view, layers: [layer],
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
    view.fit(extent, { padding: [55, 35, 55, 35] });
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
      if (hit instanceof Feature) selected.setGeometry(hit.getGeometry());
      if (record) current.current.onSelect(record);
    });
    const firstFrame = requestAnimationFrame(load);
    return () => {
      cancelAnimationFrame(firstFrame);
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
  }, [sheet]);
  useEffect(() => {
    if (parcelFocus) localMap.current?.getView().fit(parcelFocus.extent,
      { padding: [80, 50, 100, 50], duration: 420, maxZoom: 19 });
  }, [sheet, parcelFocus]);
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
  arrivalRequest, parcelVersionId, vectorMap, showReview = false, parcelFocus,
  selectedParcelId, onParcelSelect, onSessionExpired, hiddenContext }: Props) {
  const target = useRef<HTMLDivElement>(null);
  const mapRef = useRef<OlMap | null>(null);
  const rasters = useRef(new Map<CadGroup, CadRasterLayer>());
  const ensureRaster = useRef<((group: CadGroup) => void) | null>(null);
  const reportCoverage = useRef<(() => void) | null>(null);
  const activeGroup = useRef<CadGroup | null>(null);
  const fittedVector = useRef<CadastralVectorMap | undefined>(undefined);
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
  const selectedId = useRef(selectedParcelId);
  const parcelLayerRef = useRef<VectorLayer<VectorSource>>(null);
  const featureRecords = useRef(new Map<string, MapFeature>());
  const callbacks = useRef({ onParcelSelect, onSessionExpired });
  const [parcelStatus, setParcelStatus] = useState("");
  const cadSha256 = pilot.sources.find(source => source.group === "CADASTRAL_2014")?.tiles?.sha256;

  useEffect(() => {
    callbacks.current = { onParcelSelect, onSessionExpired };
  }, [onParcelSelect, onSessionExpired]);
  const mode = useRef({ compareReference: false, split: 50 });

  const [loaded, setLoaded] = useState<Partial<Record<CadGroup, boolean>>>({});
  const [baseReady, setBaseReady] = useState<Partial<Record<CadGroup, boolean>>>({});
  const [missingTiles, setMissingTiles] = useState<Partial<Record<CadGroup, boolean>>>({});
  const [tracing, setTracing] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [arriving, setArriving] = useState(false);
  const defaultExtent = (pilot.sources.find(source => source.group === "CADASTRAL_2014") ?? pilot.sources[0]).extent;
  const comparisonExtent = pilot.alignedGroups?.includes(group) ? pilot.alignedExtent : undefined;
  const matchingTarget = ring !== null && pilot.target.length > 0 && sameCadTarget(ring, pilot.target);
  const matchingOverlap = surveyOverlap && surveyOverlap !== "error" ? surveyOverlap : null;
  const [pickedZone, setPickedZone] = useState<{ overlap: SurveyIntersection; index: number } | null>(null);
  const area = matchingOverlap?.areaCad2 ?? null;
  const candidate = matchingOverlap?.geometry && area !== null
    ? { geometry: matchingOverlap.geometry, area, handle: matchingOverlap.handles.join(", ") } : null;
  const sharedRing = !pilot.sources[0].tiles || group === "CADASTRAL_2014" || Boolean(ring && comparisonExtent
    && ring.every(point => containsCoordinate(comparisonExtent, point)));

  useEffect(() => {
    const mapTarget = target.current;
    if (!mapTarget) return;
    const element: HTMLDivElement = mapTarget;
    const world = createEmpty();
    let minResolution = Infinity;
    for (const source of pilot.sources) {
      extend(world, source.extent);
      if (source.tiles) minResolution = Math.min(minResolution, source.tiles.span / TILE_SIZE / 2 ** source.tiles.maxZoom);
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
    const sourceLayers = new Map<CadGroup, CadRasterLayer>();
    function checkCoverage() {
      const group = activeGroup.current;
      const catalogue = pilot.sources.find(item => item.group === group)?.tiles?.availableTiles;
      const layer = group && sourceLayers.get(group);
      if (!group || !catalogue || !(layer instanceof TileLayer) || !layer.getVisible()) return;
      const size = map.getSize();
      const resolution = map.getView().getResolution();
      const grid = layer.getSource()?.getTileGrid();
      if (!size || !resolution || !grid) return;
      const bounds = map.getView().calculateExtent(size);
      if (group === "CADASTRAL_2014" && mode.current.compareReference) {
        const split = mode.current.split;
        if (split === 100) {
          setMissingTiles(previous => previous[group] ? { ...previous, [group]: false } : previous);
          return;
        }
        bounds[0] += (bounds[2] - bounds[0]) * split / 100;
      }
      const zoom = grid.getZForResolution(resolution);
      const range = grid.getTileRangeForExtentAndZ(bounds, zoom);
      const available = grid.getFullTileRange(zoom);
      let missing = !available || range.minX < available.minX || range.maxX > available.maxX
        || range.minY < available.minY || range.maxY > available.maxY;
      for (let x = range.minX; !missing && x <= range.maxX; x++) {
        for (let y = range.minY; y <= range.maxY; y++) {
          if (catalogue.has([zoom, x, y].join("/"))) continue;
          missing = true;
          break;
        }
      }
      setMissingTiles(previous => previous[group] === missing ? previous : { ...previous, [group]: missing });
    }
    reportCoverage.current = checkCoverage;
    const transition = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 220;
    ensureRaster.current = (requested: CadGroup) => {
      if (sourceLayers.has(requested)) return;
      const input = pilot.sources.find(item => item.group === requested);
      if (!input) return;
      const markLoaded = (ready: boolean) => setLoaded(previous => previous[input.group] === ready
        ? previous : { ...previous, [input.group]: ready });
      let layer: CadRasterLayer;
      if (input.tiles) {
        const { baseUrl, span, gridWest, gridNorth, maxZoom, availableTiles } = input.tiles;
        const demoZoom = Math.max(0, Math.ceil(Math.log2(span / (TILE_SIZE * DEMO_MIN_TILE_RESOLUTION))));
        const lastZoom = import.meta.env.PROD ? Math.min(maxZoom, demoZoom) : maxZoom;
        const fullGrid = [gridWest, gridNorth - span, gridWest + span, gridNorth];
        const tileGrid = new TileGrid({
          origin: [gridWest, gridNorth],
          extent: fullGrid,
          resolutions: Array.from({ length: lastZoom + 1 }, (_, zoom) => span / TILE_SIZE / 2 ** zoom),
          tileSize: TILE_SIZE,
        });
        const source = new XYZ({ projection, tileGrid, wrapX: false, transition,
          tileUrlFunction: coordinates => {
            if (!coordinates) return undefined;
            const key = coordinates.join("/");
            return !availableTiles || availableTiles.has(key) ? baseUrl + "/" + key : undefined;
          } });
        source.on("tileloadend", () => {
          markLoaded(true);
          setBaseReady(previous => previous[requested] ? previous : { ...previous, [requested]: true });
        });
        source.on("tileloaderror", () => setMissingTiles(previous => previous[requested]
          ? previous : { ...previous, [requested]: true }));
        layer = new TileLayer({ source, visible: false, cacheSize: 256 });
      } else {
        const source = new ImageStatic({ url: input.url, imageExtent: input.extent, projection });
        source.on("imageloadend", () => markLoaded(true));
        source.on("imageloaderror", () => markLoaded(false));
        layer = new ImageLayer({ source, visible: false });
      }
      if (input.group === "CADASTRAL_2014") clipReference(layer, () =>
        mode.current.compareReference ? mode.current.split : null);
      sourceLayers.set(input.group, layer);
      map.addLayer(layer);
    };
    const parcelLayer = new VectorLayer({ zIndex: 5, source: new VectorSource(), declutter: true, renderBuffer: 64,
      renderOrder: (left, right) => {
        const rank = (feature: typeof left) => {
          if (feature.getId() === selectedId.current) return 0;
          if (feature.get("kind") === "LABEL" && feature.get("sheetNumber")) return 1;
          return feature.get("state") === "CORROBORATED" ? 2 : 3;
        };
        return rank(left) - rank(right);
      },
      style: (feature, resolution) => {
        const kind = String(feature.get("kind"));
        const context = kind === "LABEL" && feature.get("sheetNumber") ? "SHEET_FRAME" : kind;
        if (hiddenContextRef.current?.includes(context) || hiddenContextRef.current?.includes(kind)) return undefined;
        if (feature.get("technicalDetail") === true && hiddenContextRef.current?.includes("TECHNICAL")) return undefined;
        return cadastralStyle(feature, resolution, vectorSymbols.current);
      },
    });
    clipReference(parcelLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
    parcels.current = parcelLayer.getSource();
    parcelLayerRef.current = parcelLayer;
    map.addLayer(parcelLayer);
    const hoveredOutline = new Feature<Geometry>();
    hoveredOutline.set("hover", true);
    const selectedOutline = new Feature<Geometry>();
    selectedHighlight.current = selectedOutline;
    const selectionLayer = new VectorLayer({ zIndex: 11, style: feature => feature.get("hover") ? parcelHover : parcelHighlight,
      source: new VectorSource({ features: [hoveredOutline, selectedOutline] }) });
    clipReference(selectionLayer, () => mode.current.compareReference ? mode.current.split : null, "left");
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
    const isVectorSide = (x: number) => !mode.current.compareReference
      || x < (map.getSize()?.[0] ?? 0) * mode.current.split / 100;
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
    map.on("singleclick", event => {
      if (!isVectorSide(event.pixel[0])) return;
      const hit = interactiveAtPixel(event.pixel);
      if (!hit) return;
      const record = featureRecords.current.get(String(hit.getId()));
      if (record && (record.properties.kind === "PARCEL" || record.properties.kind === "SURVEY_PARCEL")) {
        callbacks.current.onParcelSelect(record);
      }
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
    fittedVector.current = undefined;
    perSourceView.current.clear();
    mapRef.current = map;
    interacted.current = false;
    const viewport = map.getViewport();
    const recordInteraction = () => { interacted.current = true; };
    viewport?.addEventListener("wheel", recordInteraction, { passive: true });
    viewport?.addEventListener("pointerdown", recordInteraction, { passive: true });
    map.getView().fit(defaultExtent, { padding: [48, 42, 48, 42] });
    map.on("moveend", () => {
      checkCoverage();
      const view = map.getView();
      element.dataset.view = JSON.stringify([view.getCenter(), view.getResolution()]);
    });
    return () => {
      clearHover();
      selectedHighlight.current = null;
      element.removeEventListener("pointerleave", clearHover);
      viewport?.removeEventListener("wheel", recordInteraction);
      viewport?.removeEventListener("pointerdown", recordInteraction);
      map.dispose();
      parcels.current = null;
      parcelLayerRef.current = null;
      selected.current = null;
      mapRef.current = null;
      ensureRaster.current = null;
      reportCoverage.current = null;
      sourceLayers.clear();
      ringLayer.current = null;
      previewLayer.current = null;
      candidateLayer.current = null;
    };
  }, [pilot, defaultExtent]);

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
    if (group !== "CADASTRAL_2014") return;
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
  }, [pilot, group, parcelVersionId, vectorMap, cadSha256, showReview, showTechnical, defaultExtent]);

  useEffect(() => {
    hiddenContextRef.current = hiddenContext;
    parcels.current?.changed();
  }, [hiddenContext]);

  useEffect(() => {
    vectorSymbols.current = vectorMap?.symbols;
    const workExtent = cadastralWorkExtent(vectorMap);
    if (group === "CADASTRAL_2014" && workExtent && fittedVector.current !== vectorMap) {
      fittedVector.current = vectorMap;
      if (interacted.current) return;
      const view = mapRef.current?.getView();
      if (!view) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      setArriving(!reduced);
      view.fit(workExtent, { padding: [70, 80, 95, 80], duration: reduced ? 0 : 380,
        callback: () => setArriving(false) });
    }
  }, [pilot, group, vectorMap, defaultExtent]);

  useEffect(() => {
    if (!parcelFocus || group !== "CADASTRAL_2014") return;
    const view = mapRef.current?.getView();
    if (!view) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setArriving(!reduced);
    view.fit(parcelFocus.extent, { padding: [85, 48, 100, 48], duration: reduced ? 0 : 460,
      maxZoom: 19, callback: () => setArriving(false) });
  }, [group, parcelFocus]);

  useEffect(() => {
    const source = parcels.current;
    if (!source) return;
    if (selectedId.current !== selectedParcelId) {
      selectedId.current = selectedParcelId;
      parcelLayerRef.current?.changed();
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
    const size = map.getSize();
    const center = view.getCenter();
    const resolution = view.getResolution();
    const sharedView = Boolean(size && comparisonExtent && containsExtent(comparisonExtent, view.calculateExtent(size)));

    if (activeGroup.current !== group) {
      if (activeGroup.current && center && resolution) {
        perSourceView.current.set(activeGroup.current, { center, resolution });
      }
      if (selected.tiles && !sharedView) {
        const previous = perSourceView.current.get(group);
        if (previous) {
          view.setCenter(previous.center);
          view.setResolution(previous.resolution);
        } else {
          const [west, south, east, north] = selected.extent;
          const focus = comparisonExtent;
          // Mở ở khu vực khảo sát khi bản vẽ có bảng chú giải hoặc chi tiết rất xa.
          const fitExtent = focus && selected.tiles.span > MAX_START_SPAN ? [
            Math.max(west, focus[0] - MAX_START_SPAN / 2),
            Math.max(south, focus[1] - MAX_START_SPAN / 2),
            Math.min(east, focus[2] + MAX_START_SPAN / 2),
            Math.min(north, focus[3] + MAX_START_SPAN / 2),
          ] : selected.extent;
          view.fit(group === "CADASTRAL_2014" ? cadastralWorkExtent(vectorMap) ?? fitExtent : fitExtent,
            { padding: [45, 46, 58, 46] });
        }
      }
      activeGroup.current = group;
    }
    mode.current.compareReference = compareReference;
    const showRaster = group !== "CADASTRAL_2014" || compareReference;
    if (showRaster) ensureRaster.current?.(group);
    for (const [id, layer] of rasters.current) {
      layer.setVisible(id === group && showRaster);
      layer.setZIndex(id === "CADASTRAL_2014" ? 10 : 1);
    }
    reportCoverage.current?.();
    map.render();
  }, [pilot, group, compareReference, comparisonExtent, vectorMap]);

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
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setTracing(false);
      return;
    }
    setTracing(true);
    const start = performance.now();
    let frame = 0;
    const points = new MultiPoint([]);
    const line = new LineString([]);
    const traceStyle = [new Style({ geometry: points, image: pointStyle }),
      new Style({ geometry: line, stroke: outline })];
    let previousCount = 0;
    const trace = (time: number) => {
      const progress = Math.max(0, (time - start) / 650);
      if (progress >= 1) {
        feature.setStyle();
        setTracing(false);
        return;
      }
      const count = Math.max(1, Math.ceil(progress * ring.length));
      if (count !== previousCount) {
        const vertices = ring.slice(0, count);
        points.setCoordinates(vertices);
        line.setCoordinates(vertices);
        if (previousCount === 0) feature.setStyle(traceStyle);
        else feature.changed();
        previousCount = count;
      }
      frame = requestAnimationFrame(trace);
    };
    trace(start);
    return () => cancelAnimationFrame(frame);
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
    if (!map || ring === null) return;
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
      view.fit(new Polygon([ring]), {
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

  const focusIndex = pickedZone && pickedZone.overlap === matchingOverlap ? pickedZone.index : focusedZoneIndex;
  const focusedZone = focusIndex !== undefined ? matchingOverlap?.zones?.[focusIndex] : null;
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
      const progress = Math.min(1, Math.max(0, (time - start) / 400));
      layer.setOpacity(progress);
      if (progress < 1) frame = requestAnimationFrame(reveal);
      else setRevealing(false);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [pilot, overlapGeometry, showCandidate]);

  return <>
    <div ref={target} className="core-map-target cad-pilot-map" role="region"
      aria-label={group === "CADASTRAL_2014" ? "Bản đồ vector địa chính 2014" : "Bản đồ khảo sát CAD"}
      data-vector={group === "CADASTRAL_2014" && !compareReference}
      tabIndex={0} data-source={group} data-raster-ready={loaded[group] === true} data-base-ready={baseReady[group] === true}
      data-target={ring !== null && sharedRing} data-tracing={tracing} data-arriving={arriving} data-revealing={revealing}
      data-hatch={candidate && showCandidate ? candidate.handle : undefined} />
    {compareReference && <MapSwipeHandle originalLabel="CAD gốc" onChange={position => {
      mode.current.split = position;
      reportCoverage.current?.();
      mapRef.current?.render();
    }} />}
    <div className="atlas-canvas-status cad-pilot-status" aria-live="polite">
      {group !== "CADASTRAL_2014" && <p className="atlas-surface">
        Tọa độ gốc · CRS chưa xác minh
        {matchingTarget && <> · Thửa {pilot.parcel}, tờ {pilot.sheet}</>}
      </p>}
      {parcelStatus && <p className="atlas-surface">{parcelStatus}</p>}
      {(group !== "CADASTRAL_2014" || compareReference)
        && (missingTiles[group] || loaded[group] === false || baseReady[group] === false) && <p className="atlas-surface core-error">Một phần bản đồ gốc chưa có ảnh CAD.{" "}
          <button type="button" style={{ pointerEvents: "auto" }} onClick={() => {
            const focus = group === "CADASTRAL_2014" && vectorMap?.extent
              ? cadastralStartExtent(vectorMap.extent, defaultExtent) : comparisonExtent;
            if (!focus) return;
            setMissingTiles(previous => ({ ...previous, [group]: false }));
            mapRef.current?.getView().fit(focus, { padding: [80, 60, 100, 60], duration: 240 });
          }}>Về vùng dữ liệu</button>
        </p>}
      {matchingOverlap && showCandidate && matchingOverlap.parcelAreaCad2 != null &&
        <details className="atlas-surface atlas-planning-result">
          <summary>Giao cắt khảo sát · {fmt(area)} CAD²</summary>
          <p>Diện tích thửa {fmt(matchingOverlap.parcelAreaCad2)} CAD²</p>
          {area !== null && <p>Phần giao hợp nhất {fmt(area)} CAD² ·
            {" "}{fmt(area / matchingOverlap.parcelAreaCad2 * 100)}%</p>}
          {area !== null && matchingOverlap.classifiedAreaCad2 != null
            && <p>Phần giao chưa phân loại {fmt(Math.max(0, area - matchingOverlap.classifiedAreaCad2))} CAD²</p>}
          <p>Phần chưa có vùng nguồn tại đây {fmt(matchingOverlap.outsideObservedCad2)} CAD². Vùng phủ chưa xác minh.</p>
          {matchingOverlap.overlap && <p role="status">Các HATCH có phần chồng lấn. Tổng đã hợp nhất, tỷ lệ từng HATCH có thể chồng nhau.</p>}
          {!!matchingOverlap.zones?.length && <table className="core-table">
            <thead><tr><th scope="col">Vùng giao</th><th scope="col">Mã đất</th><th scope="col">CAD²</th><th scope="col">%</th></tr></thead>
            <tbody>{matchingOverlap.zones.map((zone, index) => <tr key={zone.handle + ":" + index}>
              <td><button type="button" aria-pressed={focusedZone === zone}
                onClick={() => setPickedZone(focusedZone === zone ? null : { overlap: matchingOverlap, index })}>Vùng {index + 1}</button></td>
              <td>{[zone.code, zone.name].filter(Boolean).join(" · ") || "Chưa xác minh"}</td>
              <td>{fmt(zone.areaCad2)}</td><td>{fmt(zone.ratioPercent)}</td>
            </tr>)}</tbody>
          </table>}
          {matchingOverlap.sourceId && <a href={surveyOriginalPath(matchingOverlap.sourceId)}>Mở bản vẽ nguồn</a>}
        </details>}
      {ring && !candidate && showCandidate && group !== "CADASTRAL_2014"
        && (!sharedRing || surveyOverlap === "error" || matchingOverlap?.status === "INSUFFICIENT_DATA") && <p className="atlas-surface">
        Chưa có kết quả giao cắt đủ căn cứ cho ranh này.
      </p>}
    </div>
  </>;
}
