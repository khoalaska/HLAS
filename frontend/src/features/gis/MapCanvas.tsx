import "ol/ol.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Geometry } from "geojson";
import Collection from "ol/Collection.js";
import Feature from "ol/Feature.js";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import Zoom from "ol/control/Zoom.js";
import { defaults as defaultControls } from "ol/control/defaults.js";
import ImageTile from "ol/ImageTile.js";
import { createEmpty, extend, isEmpty, scaleFromCenter, type Extent } from "ol/extent.js";
import { unByKey } from "ol/Observable.js";
import GeoJSON from "ol/format/GeoJSON.js";
import LayerGroup from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import TileLayer from "ol/layer/Tile.js";
import VectorLayer from "ol/layer/Vector.js";
import { transformExtent } from "ol/proj.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import XYZ from "ol/source/XYZ.js";
import OSM from "ol/source/OSM.js";
import { Fill, Stroke, Style } from "ol/style.js";
import Polygon from "ol/geom/Polygon.js";
import { isExpiredSession, requestError } from "../../coreApi";
import { readViewport, versionPath, type CoordinateInput, type MapFeature, type MapVersion } from "./mapApi";
import { clipReference, MapStatus, MapSwipeHandle, type MapStatusMessage } from "./CadPilotMap";
import { animateMapDisplay, compatibleWorkspaceVersions, pulseWorkspaceSelection, reduceMapMotion,
  restoreWorkspaceCamera, saveWorkspaceCamera, traceWorkspaceRing, workspaceEaseOut, workspaceFragmentStyle,
  workspaceMapPadding, workspaceSelected, workspaceTiming, coordinateTraceOrder,
  type WorkspaceCamera, type WorkspaceFragment } from "./mapWorkspaceMotion";

interface Props {
  version: MapVersion | null;
  targetGeometry: Geometry | null;
  targetInput?: CoordinateInput | null;
  searchFocus?: { geometry: Geometry; onArrival: (completed: boolean) => void };
  selectedGeometry?: Geometry | null;
  arrivalRequest?: number;
  overviewRequest?: number;
  allowPublicBasemap?: boolean;
  evidenceFocus?: Geometry | null;
  intersections?: Geometry[];
  compareVersion?: MapVersion;
  compareLabels?: readonly [string, string];
  cameras?: Map<string, WorkspaceCamera>;
  fragments?: WorkspaceFragment[];
  activeFragment?: string | null;
  onFragmentHover?: (id: string | null) => void;
  onFragmentSelect?: (id: string) => void;
  panelLayout: string;
  showAnalysis: boolean;
  opacity: number;
  onFeatureSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}

const displayProjection = "EPSG:3857";
const displayOptions = { dataProjection: "EPSG:4326", featureProjection: displayProjection };
const geojson = new GeoJSON();
// Điểm địa danh Hà An cũ (GeoNames 8596014), chỉ dùng để mở vùng xem tổng quan.
const referenceLongitude = 106.8624;
const referenceLatitude = 20.906;
const haAnOverview = transformExtent(
  [referenceLongitude - .025, referenceLatitude - .02, referenceLongitude + .025, referenceLatitude + .02],
  "EPSG:4326", displayProjection,
);
const osmEnabled = import.meta.env.VITE_HLAS_OSM_ENABLED !== "false";

function configuredBasemap() {
  const url = (import.meta.env.VITE_HLAS_BASEMAP_URL as string | undefined)?.trim();
  const attribution = (import.meta.env.VITE_HLAS_BASEMAP_ATTRIBUTION as string | undefined)?.trim();
  const bounds = (import.meta.env.VITE_HLAS_BASEMAP_BOUNDS as string | undefined)?.split(",").map(value => value.trim());
  // Nguồn nền phải theo cùng origin và có phạm vi WGS84 do người quản trị cung cấp.
  if (!url || !/^\/(?:[a-z0-9_-]+\/)+\{z\}\/\{x\}\/\{y\}\.(?:png|jpg|webp)$/i.test(url)
      || !attribution || !bounds || bounds.length !== 4 || bounds.some(value => !value)) return null;
  const [west, south, east, north] = bounds.map(Number);
  if (![west, south, east, north].every(Number.isFinite) || west < -180 || east > 180 || south < -85
      || north > 85 || west >= east || south >= north) return null;
  return { url, attribution, extent: transformExtent([west, south, east, north], "EPSG:4326", displayProjection) };
}

export function hasConfiguredBasemap(allowPublic = false) {
  return (allowPublic && osmEnabled) || configuredBasemap() !== null;
}

function sourceRasters(version: MapVersion | null) {
  if (version?.availability !== "READY") return [];
  return version.sourceRasters.filter(raster => raster.contentUrl.startsWith(versionPath(version.id) + "/rasters/")
    && raster.projection === displayProjection && raster.extent.every(Number.isFinite)
    && raster.extent[0] < raster.extent[2] && raster.extent[1] < raster.extent[3]);
}

export function MapCanvas({
  version, targetGeometry, targetInput, searchFocus, selectedGeometry, arrivalRequest = 0, overviewRequest = 0, evidenceFocus,
  intersections, compareVersion, compareLabels, cameras, fragments, activeFragment, onFragmentHover, onFragmentSelect,
  panelLayout, showAnalysis, opacity, onFeatureSelect, onSessionExpired,
  allowPublicBasemap = false,
}: Props) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<OlMap | null>(null);
  const sourceLayers = useRef<LayerGroup | null>(null);
  const comparisonLayers = useRef<LayerGroup | null>(null);
  const comparing = compatibleWorkspaceVersions(version, compareVersion);
  const swipe = useRef({ comparing, position: 50 });
  const fragmentState = useRef({ activeFragment, onFragmentHover, onFragmentSelect });
  const targetViewKey = "published";
  const publicLayer = useRef<TileLayer<OSM> | null>(null);
  const analysisSource = useRef<VectorSource | null>(null);
  const targetSource = useRef<VectorSource | null>(null);
  const evidenceSource = useRef<VectorSource | null>(null);
  const intersectionSource = useRef<VectorSource | null>(null);
  const intersectionLayer = useRef<VectorLayer<VectorSource> | null>(null);
  const selectedSource = useRef<VectorSource | null>(null);
  const initialArrival = useRef(false);
  const lastManualArrival = useRef(0);
  const lastOverview = useRef(overviewRequest);
  const onSelect = useRef(onFeatureSelect);
  const [bbox, setBbox] = useState<[number, number, number, number] | null>(null);
  const [sourceError, setSourceError] = useState("");
  const [comparisonError, setComparisonError] = useState("");
  const [analysisStatus, setAnalysisStatus] = useState("");
  const [located, setLocated] = useState(false);
  const [basemap] = useState(configuredBasemap);
  const [basemapError, setBasemapError] = useState(false);
  const focusGeometry = targetGeometry ?? selectedGeometry;
  const publicOverview = Boolean(osmEnabled && allowPublicBasemap && !basemap && !focusGeometry
    && !evidenceFocus && !intersections?.length);
  const [osmError, setOsmError] = useState(false);

  const arrive = useCallback((extent: Extent) => {
    const map = mapRef.current;
    const size = map?.getSize();
    if (!map || !size || size.some(value => value <= 0) || isEmpty(extent)) return false;
    const view = map.getView();
    const padding = workspaceMapPadding(container.current);
    if (size[1] < 300) padding.splice(0, 4, 12, 12, 12, 12);
    const reduced = reduceMapMotion();
    view.cancelAnimations();
    if (!reduced && !view.getCenter()) {
      const overview = extent.slice();
      scaleFromCenter(overview, 2.2);
      view.fit(overview, { size, padding, maxZoom: 18 });
    }
    view.fit(extent, { size, padding, maxZoom: 21, duration: reduced ? 0 : workspaceTiming.search, easing: workspaceEaseOut });
    setLocated(true);
    return true;
  }, []);

  useEffect(() => {
    onSelect.current = onFeatureSelect;
  }, [onFeatureSelect]);

  useEffect(() => {
    if (!container.current) return;
    const originals = new LayerGroup();
    const alternate = new LayerGroup({ zIndex: 2 });
    const analysis = new VectorSource();
    const target = new VectorSource();
    const background = basemap ? new XYZ({ url: basemap.url, wrapX: false }) : null;
    const tileError = background?.on("tileloaderror", () => setBasemapError(true));
    const tileLoaded = background?.on("tileloadend", () => setBasemapError(false));
    const evidence = new VectorSource();
    const intersection = new VectorSource();
    const selected = new VectorSource();
    const revealed = new VectorLayer({
      source: intersection,
      zIndex: 3,
      style: feature => workspaceFragmentStyle(String(feature.getId()), fragmentState.current.activeFragment),
    });
    const analysisLayer = new VectorLayer({
      source: analysis,
      style: new Style({
        fill: new Fill({ color: "#277baf26" }),
        stroke: new Stroke({ color: "#14608d", width: 1.75 }),
      }),
    });
    const zoomTarget = container.current.closest(".atlas-stage")?.querySelector<HTMLElement>("[data-atlas-zoom]");
    const controls = zoomTarget ? defaultControls({ zoom: false }).extend([
      new Zoom({
        target: zoomTarget, className: "atlas-zoom", zoomInTipLabel: "Phóng to", zoomOutTipLabel: "Thu nhỏ",
      }),
    ]) : undefined;
    const map = new OlMap({
      target: container.current,
      controls,
      layers: [
        ...(background && basemap ? [new TileLayer({ source: background, extent: basemap.extent })] : []),
        originals,
        analysisLayer,
        new VectorLayer({
          source: evidence,
          style: new Style({
            fill: new Fill({ color: "#712cb833" }),
            stroke: new Stroke({ color: "#712cb8", width: 4 }),
          }),
        }),
        new VectorLayer({
          source: selected,
          zIndex: 4,
          style: workspaceSelected,
        }),
        new VectorLayer({
          source: target,
          zIndex: 5,
          style: new Style({
            fill: new Fill({ color: "rgba(24,123,89,.10)" }),
            stroke: new Stroke({ color: "#075b42", width: 3.2 }),
          }),
        }),
        revealed,
        alternate,
      ],
      view: new View({ projection: displayProjection, maxZoom: 24 }),
    });

    mapRef.current = map;
    sourceLayers.current = originals;
    comparisonLayers.current = alternate;
    clipReference(analysisLayer, () => swipe.current.comparing ? swipe.current.position : null, "left");
    analysisSource.current = analysis;
    targetSource.current = target;
    evidenceSource.current = evidence;
    intersectionSource.current = intersection;
    intersectionLayer.current = revealed;
    selectedSource.current = selected;
    initialArrival.current = restoreWorkspaceCamera(map.getView(), cameras, targetViewKey);
    lastManualArrival.current = 0;
    const mapTarget = container.current;
    const cancelArrival = () => map.getView().cancelAnimations();
    const gestures = ["pointerdown", "wheel", "keydown"] as const;
    for (const event of gestures) mapTarget.addEventListener(event, cancelArrival, { passive: true });
    // Chỉ lấy hình học theo vùng đang xem, sau khi thao tác bản đồ kết thúc.
    map.on("moveend", () => {
      const size = map.getSize();
      if (!size || size.some(value => value <= 0)) return;
      const [west, south, east, north] = transformExtent(map.getView().calculateExtent(size), displayProjection, "EPSG:4326");
      const next: [number, number, number, number] = [
        Math.max(-180, west), Math.max(-85, south), Math.min(180, east), Math.min(85, north),
      ];
      if (next[0] < next[2] && next[1] < next[3]) {
        setBbox(previous => previous?.every((value, index) => value === next[index]) ? previous : next);
      }
    });
    const fragmentAt = (pixel: number[]) => map.forEachFeatureAtPixel(pixel,
      feature => feature.getId() as string | undefined, { layerFilter: layer => layer === revealed });
    let hovered: string | null = null;
    map.on("pointermove", event => {
      const id = event.dragging || swipe.current.comparing ? null : fragmentAt(event.pixel) ?? null;
      if (id !== hovered) {
        hovered = id;
        fragmentState.current.onFragmentHover?.(id);
      }
    });
    const clearHover = () => {
      hovered = null;
      fragmentState.current.onFragmentHover?.(null);
    };
    mapTarget.addEventListener("pointerleave", clearHover);
    map.on("singleclick", event => {
      if (swipe.current.comparing && event.pixel[0] >= (map.getSize()?.[0] ?? 0) * swipe.current.position / 100) return;
      const fragmentId = fragmentAt(event.pixel);
      if (fragmentId) {
        fragmentState.current.onFragmentSelect?.(fragmentId);
        return;
      }
      map.forEachFeatureAtPixel(event.pixel, feature => {
        if (!(feature instanceof Feature)) return;
        const result = feature.get("lookupFeature") as MapFeature | undefined;
        if (result?.properties.kind !== "PARCEL") return;
        onSelect.current(result);
        return true;
      }, { layerFilter: layer => layer === analysisLayer, hitTolerance: 4 });
    });
    return () => {
      for (const event of gestures) mapTarget.removeEventListener(event, cancelArrival);
      mapTarget.removeEventListener("pointerleave", clearHover);
      saveWorkspaceCamera(map.getView(), cameras, targetViewKey);
      map.getView().cancelAnimations();
      if (tileError) unByKey(tileError);
      if (tileLoaded) unByKey(tileLoaded);
      map.dispose();
      mapRef.current = null;
      sourceLayers.current = null;
      comparisonLayers.current = null;
      publicLayer.current = null;
      analysisSource.current = null;
      targetSource.current = null;
      evidenceSource.current = null;
      intersectionSource.current = null;
      intersectionLayer.current = null;
      selectedSource.current = null;
    };
  }, [basemap, cameras]);

  useLayoutEffect(() => {
    // Dừng tải ô công cộng trước khi camera định vị chứng cứ hoặc thửa.
    publicLayer.current?.setVisible(publicOverview);
  }, [publicOverview]);

  useEffect(() => {
    if (!publicOverview || publicLayer.current || !mapRef.current) return;
    const map = mapRef.current;
    const source = new OSM({
      wrapX: false,
      tileLoadFunction: (tile, url) => {
        if (!(tile instanceof ImageTile)) return;
        const image = tile.getImage();
        if (!(image instanceof HTMLImageElement)) return;
        image.referrerPolicy = "origin";
        image.src = url;
      },
    });
    const errored = source.on("tileloaderror", () => setOsmError(true));
    const loaded = source.on("tileloadend", () => setOsmError(false));
    const layer = new TileLayer({ source, zIndex: -1, preload: 0 });
    publicLayer.current = layer;
    map.addLayer(layer);
    return () => {
      unByKey(errored);
      unByKey(loaded);
      map.removeLayer(layer);
      publicLayer.current = null;
    };
  }, [publicOverview]);

  useEffect(() => {
    const originals = sourceLayers.current;
    if (!originals) return;
    setSourceError("");
    let active = true;
    let stopFade: (() => void) | undefined;
    const failed = new Set<ImageStatic>();
    const layers = sourceRasters(version).map(raster => {
      const source = new ImageStatic({
        url: raster.contentUrl, imageExtent: raster.extent, projection: raster.projection,
      });
      const layer = new ImageLayer({ source });
      source.on("imageloaderror", () => {
        if (!active) return;
        failed.add(source);
        setSourceError("Không tải được ảnh bản đồ nguồn.");
      });
      source.on("imageloadend", () => {
        if (!active) return;
        failed.delete(source);
        setSourceError(failed.size ? "Không tải được ảnh bản đồ nguồn." : "");
        if (!stopFade) stopFade = animateMapDisplay(workspaceTiming.source, progress => {
          originals.getLayers().forEach(image => image.setOpacity(workspaceEaseOut(progress)));
        });
      });
      clipReference(layer, () => swipe.current.comparing ? swipe.current.position : null, "left");
      return layer;
    });
    // Thay ảnh nguồn trong cùng bản đồ, giữ nguyên View và lớp thửa đang xét.
    originals.setLayers(new Collection(layers));
    return () => { active = false; stopFade?.(); };
  }, [version]);

  useEffect(() => {
    swipe.current = { comparing, position: 50 };
    const alternate = comparisonLayers.current;
    if (!alternate) return;
    setComparisonError("");
    let active = true;
    const failed = new Set<ImageStatic>();
    const layers = !comparing ? [] : sourceRasters(compareVersion ?? null).map(raster => {
      const source = new ImageStatic({ url: raster.contentUrl, imageExtent: raster.extent, projection: raster.projection });
      source.on("imageloaderror", () => {
        if (!active) return;
        failed.add(source);
        setComparisonError("Không tải được ảnh của thời kỳ đối chiếu.");
      });
      source.on("imageloadend", () => {
        if (!active) return;
        failed.delete(source);
        setComparisonError(failed.size ? "Không tải được ảnh của thời kỳ đối chiếu." : "");
      });
      const layer = new ImageLayer({ source });
      clipReference(layer, () => swipe.current.comparing ? swipe.current.position : null);
      return layer;
    });
    alternate.setLayers(new Collection(layers));
    mapRef.current?.render();
    return () => { active = false; };
  }, [compareVersion, comparing]);

  useEffect(() => {
    fragmentState.current = { activeFragment, onFragmentHover, onFragmentSelect };
    intersectionLayer.current?.changed();
  }, [activeFragment, onFragmentHover, onFragmentSelect]);

  useEffect(() => {
    sourceLayers.current?.setOpacity(opacity);
  }, [opacity]);

  useEffect(() => {
    const overlay = targetSource.current;
    overlay?.clear();
    if (!overlay || !targetGeometry) return;
    const geometry = geojson.readGeometry(targetGeometry, displayOptions);
    if (!geometry) return;
    const feature = new Feature(geometry);
    overlay.addFeature(feature);
    if (geometry instanceof Polygon) {
      const ring = coordinateTraceOrder(geometry.getCoordinates()[0], targetInput);
      return traceWorkspaceRing(feature, ring);
    }
  }, [targetGeometry, targetInput]);

  useEffect(() => {
    const source = intersectionSource.current;
    const layer = intersectionLayer.current;
    source?.clear();
    if (!source || !layer || comparing) return;
    const records = fragments ?? (intersections ?? []).map(geometry => ({ id: undefined, geometry }));
    source.addFeatures(records.flatMap(record => {
      if (record.geometry.type !== "Polygon" && record.geometry.type !== "MultiPolygon") return [];
      const geometry = geojson.readGeometry(record.geometry, displayOptions);
      if (!geometry) return [];
      const feature = new Feature(geometry);
      if (record.id) feature.setId(record.id);
      return [feature];
    }));
    if (!source.isEmpty()) return animateMapDisplay(workspaceTiming.intersection, progress => layer.setOpacity(progress));
  }, [fragments, intersections, comparing]);

  useEffect(() => {
    const overlay = selectedSource.current;
    overlay?.clear();
    if (overlay && selectedGeometry) {
      const geometry = geojson.readGeometry(selectedGeometry, displayOptions);
      if (geometry) {
        const feature = new Feature(geometry);
        overlay.addFeature(feature);
        return pulseWorkspaceSelection(feature, () => mapRef.current?.render());
      }
    }
  }, [selectedGeometry]);

  useEffect(() => {
    const view = mapRef.current?.getView();
    if (!view || !searchFocus) return;
    const extent = geojson.readGeometry(searchFocus.geometry, displayOptions)?.getExtent();
    if (!extent || isEmpty(extent)) return;
    view.cancelAnimations();
    view.fit(extent, { padding: workspaceMapPadding(container.current), maxZoom: 21,
      duration: reduceMapMotion() ? 0 : workspaceTiming.search, easing: workspaceEaseOut,
      callback: searchFocus.onArrival });
    return () => view.cancelAnimations();
  }, [searchFocus]);

  useEffect(() => {
    if (!focusGeometry) return;
    const frame = window.requestAnimationFrame(() => {
      mapRef.current?.updateSize();
      const extent = geojson.readGeometry(focusGeometry, displayOptions)?.getExtent();
      if (extent && arrive(extent)) initialArrival.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusGeometry, arrive]);

  useEffect(() => {
    if (initialArrival.current || targetGeometry || selectedGeometry) return;
    const extent = createEmpty();
    for (const raster of sourceRasters(version)) extend(extent, raster.extent);
    if (isEmpty(extent) && basemap) extend(extent, basemap.extent);
    if (isEmpty(extent) && publicOverview) extend(extent, haAnOverview);
    const frame = window.requestAnimationFrame(() => {
      mapRef.current?.updateSize();
      if (!initialArrival.current && arrive(extent)) initialArrival.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [version, targetGeometry, selectedGeometry, basemap, publicOverview, arrive]);

  useEffect(() => {
    if (arrivalRequest === lastManualArrival.current) return;
    lastManualArrival.current = arrivalRequest;
    const extent = createEmpty();
    const shape = focusGeometry ? geojson.readGeometry(focusGeometry, displayOptions)?.getExtent() : null;
    if (shape && !isEmpty(shape)) extend(extent, shape);
    else for (const raster of sourceRasters(version)) extend(extent, raster.extent);
    if (isEmpty(extent) && basemap) extend(extent, basemap.extent);
    if (isEmpty(extent) && publicOverview) extend(extent, haAnOverview);
    if (arrive(extent)) initialArrival.current = true;
  }, [arrivalRequest, version, focusGeometry, basemap, publicOverview, arrive]);

  useEffect(() => {
    const source = evidenceSource.current;
    const map = mapRef.current;
    source?.clear();
    if (!evidenceFocus || !source || !map) return;
    // Định vị vùng chứng cứ dẫn xuất trên lớp riêng, giữ nguyên polygon mục tiêu.
    const geometry = geojson.readGeometry(evidenceFocus, displayOptions);
    if (!geometry) return;
    source.addFeature(new Feature(geometry));
    arrive(geometry.getExtent());
  }, [evidenceFocus, arrive]);

  useEffect(() => {
    const overlay = analysisSource.current;
    overlay?.clear();
    setAnalysisStatus("");
    if (!overlay || !bbox || !version?.hasAnalysisGeometry || !showAnalysis) return;
    if (bbox[2] - bbox[0] > 5 || bbox[3] - bbox[1] > 5) {
      setAnalysisStatus("Phóng to bản đồ để tra cứu trong vùng nhìn.");
      return;
    }
    const abort = new AbortController();
    setAnalysisStatus("Đang tải ranh giới trong vùng nhìn…");
    const timer = window.setTimeout(() => void readViewport(version.id, bbox, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      const records: Feature[] = [];
      for (const record of result.features) {
        const geometry = geojson.readGeometry(record.geometry, displayOptions);
        if (!geometry) continue;
        const feature = new Feature(geometry);
        feature.set("lookupFeature", record);
        records.push(feature);
      }
      overlay.addFeatures(records);
      if (result.nextCursor) {
        setAnalysisStatus("Vùng này có nhiều đối tượng. Phóng to để xem thêm.");
      } else {
        setAnalysisStatus(records.length ? "" : "Chưa có hình học tra cứu trong vùng nhìn.");
      }
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setAnalysisStatus(requestError(error));
    }), 120);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [bbox, version, showAnalysis, onSessionExpired]);

  useEffect(() => {
    if (overviewRequest === lastOverview.current) return;
    lastOverview.current = overviewRequest;
    const extent = createEmpty();
    for (const raster of sourceRasters(version)) extend(extent, raster.extent);
    arrive(isEmpty(extent) ? basemap?.extent ?? haAnOverview : extent);
  }, [overviewRequest, version, basemap, arrive]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => mapRef.current?.updateSize());
    return () => window.cancelAnimationFrame(frame);
  }, [panelLayout]);

  const mapMessages: MapStatusMessage[] = [];
  if (sourceError) mapMessages.push({ text: sourceError, error: true });
  if (comparing && comparisonError) mapMessages.push({ text: comparisonError, error: true });
  if (basemapError) mapMessages.push({ text: "Không tải được ô bản đồ nền.", error: true });
  if (publicOverview && osmError) mapMessages.push({ text: "Không tải được ô nền OpenStreetMap.", error: true });
  if (!located && !basemap && !publicOverview && !sourceRasters(version).length && !targetGeometry && !selectedGeometry) {
    mapMessages.push({ text: "Chưa có phạm vi bản đồ Hà An đã định vị." });
  }
  if (analysisStatus) mapMessages.push({ text: analysisStatus });

  return (
    <>
      <div className="core-map-frame">
        <div ref={container} className="core-map-target" role="region" aria-label="Bản đồ thẩm định" tabIndex={0} />
      </div>
      {comparing && <MapSwipeHandle leftLabel={compareLabels?.[0] ?? "Nguồn đang xem"}
        originalLabel={compareLabels?.[1] ?? "Thời kỳ đối chiếu"}
        label="Thanh phân cách hai thời kỳ" onChange={position => {
          swipe.current.position = position;
          mapRef.current?.render();
        }} />}
      <MapStatus messages={mapMessages} details={basemap ? <p>{basemap.attribution} · Bản đồ nền tham chiếu</p>
        : publicOverview ? <p>Hà An · <a href="https://www.geonames.org/8596014" target="_blank" rel="noreferrer">Điểm tham chiếu GeoNames</a></p>
          : undefined} />
    </>
  );
}
