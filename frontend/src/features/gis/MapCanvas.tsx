import "ol/ol.css";
import { useEffect, useRef, useState } from "react";
import type { Geometry } from "geojson";
import Collection from "ol/Collection.js";
import Feature from "ol/Feature.js";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import { createEmpty, extend, isEmpty } from "ol/extent.js";
import GeoJSON from "ol/format/GeoJSON.js";
import LayerGroup from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import VectorLayer from "ol/layer/Vector.js";
import { transformExtent } from "ol/proj.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import { Fill, Stroke, Style } from "ol/style.js";
import { isExpiredSession, requestError } from "../../coreApi";
import { readViewport, versionPath, type MapFeature, type MapVersion } from "./mapApi";

interface Props {
  version: MapVersion | null;
  targetGeometry: Geometry | null;
  evidenceFocus?: Geometry | null;
  panelLayout: string;
  showAnalysis: boolean;
  opacity: number;
  onFeatureSelect: (feature: MapFeature) => void;
  onSessionExpired: () => void;
}

const displayProjection = "EPSG:3857";
const displayOptions = { dataProjection: "EPSG:4326", featureProjection: displayProjection };
const geojson = new GeoJSON();

export function MapCanvas({ version, targetGeometry, evidenceFocus, panelLayout, showAnalysis, opacity, onFeatureSelect, onSessionExpired }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<OlMap | null>(null);
  const sourceLayers = useRef<LayerGroup | null>(null);
  const analysisSource = useRef<VectorSource | null>(null);
  const targetSource = useRef<VectorSource | null>(null);
  const evidenceSource = useRef<VectorSource | null>(null);
  const onSelect = useRef(onFeatureSelect);
  const [bbox, setBbox] = useState<[number, number, number, number] | null>(null);
  const [sourceError, setSourceError] = useState("");
  const [analysisStatus, setAnalysisStatus] = useState("");

  useEffect(() => {
    onSelect.current = onFeatureSelect;
  }, [onFeatureSelect]);

  useEffect(() => {
    if (!container.current) return;
    const originals = new LayerGroup();
    const analysis = new VectorSource();
    const target = new VectorSource();
    const evidence = new VectorSource();
    const analysisLayer = new VectorLayer({
      source: analysis,
      style: new Style({
        fill: new Fill({ color: "#277baf26" }),
        stroke: new Stroke({ color: "#14608d", width: 1.75 }),
      }),
    });
    const map = new OlMap({
      target: container.current,
      layers: [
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
          source: target,
          style: new Style({
            fill: new Fill({ color: "#f09c282e" }),
            stroke: new Stroke({ color: "#9b4000", width: 3 }),
          }),
        }),
      ],
      view: new View({ projection: displayProjection, center: [0, 0], zoom: 2, maxZoom: 24 }),
    });

    mapRef.current = map;
    sourceLayers.current = originals;
    analysisSource.current = analysis;
    targetSource.current = target;
    evidenceSource.current = evidence;
    // Chỉ lấy hình học theo vùng đang xem, sau khi thao tác bản đồ kết thúc.
    map.on("moveend", () => {
      const size = map.getSize();
      if (!size || size.some(value => value <= 0)) return;
      const [west, south, east, north] = transformExtent(map.getView().calculateExtent(size), displayProjection, "EPSG:4326");
      const next: [number, number, number, number] = [
        Math.max(-180, west), Math.max(-85, south), Math.min(180, east), Math.min(85, north),
      ];
      if (next[0] < next[2] && next[1] < next[3]) setBbox(next);
    });
    map.on("singleclick", event => {
      map.forEachFeatureAtPixel(event.pixel, feature => {
        if (!(feature instanceof Feature)) return;
        const result = feature.get("lookupFeature") as MapFeature | undefined;
        if (result?.properties.kind !== "PARCEL") return;
        onSelect.current(result);
        return true;
      }, { layerFilter: layer => layer === analysisLayer, hitTolerance: 4 });
    });
    return () => {
      map.dispose();
      mapRef.current = null;
      sourceLayers.current = null;
      analysisSource.current = null;
      targetSource.current = null;
      evidenceSource.current = null;
    };
  }, []);

  useEffect(() => {
    const originals = sourceLayers.current;
    if (!originals) return;
    setSourceError("");
    let active = true;
    const prepared = (version?.sourceRasters ?? []).filter(raster =>
      version && raster.contentUrl.startsWith(versionPath(version.id) + "/") &&
      raster.projection === displayProjection && raster.extent.every(Number.isFinite) &&
      raster.extent[0] < raster.extent[2] && raster.extent[1] < raster.extent[3]);
    const layers = prepared.map(raster => {
      const source = new ImageStatic({
        url: raster.contentUrl,
        imageExtent: raster.extent,
        projection: raster.projection,
      });
      source.on("imageloaderror", () => {
        if (active) setSourceError("Không tải được ảnh bản đồ nguồn.");
      });
      return new ImageLayer({ source });
    });
    // Thay ảnh nguồn trong cùng bản đồ, giữ nguyên View và lớp thửa đang xét.
    originals.setLayers(new Collection(layers));
    return () => { active = false; };
  }, [version]);

  useEffect(() => {
    sourceLayers.current?.setOpacity(opacity);
  }, [opacity]);

  useEffect(() => {
    const overlay = targetSource.current;
    overlay?.clear();
    if (overlay && targetGeometry) {
      const geometry = geojson.readGeometry(targetGeometry, displayOptions);
      if (geometry) overlay.addFeature(new Feature(geometry));
    }
  }, [targetGeometry]);

  useEffect(() => {
    const source = evidenceSource.current;
    const map = mapRef.current;
    source?.clear();
    if (!evidenceFocus || !source || !map) return;
    // Định vị vùng chứng cứ dẫn xuất trên lớp riêng, giữ nguyên polygon mục tiêu.
    const geometry = geojson.readGeometry(evidenceFocus, displayOptions);
    if (!geometry) return;
    source.addFeature(new Feature(geometry));
    map.getView().fit(geometry.getExtent(), { padding: [30, 30, 30, 30], maxZoom: 21 });
  }, [evidenceFocus]);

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
    void readViewport(version.id, bbox, abort.signal).then(result => {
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
    });
    return () => abort.abort();
  }, [bbox, version, showAnalysis, onSessionExpired]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => mapRef.current?.updateSize());
    return () => window.cancelAnimationFrame(frame);
  }, [panelLayout]);

  function fit(which: "source" | "target") {
    const map = mapRef.current;
    if (!map) return;
    const extent = createEmpty();
    if (which === "source") {
      for (const raster of version?.sourceRasters ?? []) extend(extent, raster.extent);
    } else {
      const targetExtent = targetSource.current?.getExtent();
      if (targetExtent) extend(extent, targetExtent);
    }

    if (!isEmpty(extent)) map.getView().fit(extent, { padding: [30, 30, 30, 30], maxZoom: 21 });
  }

  return (
    <>
      <div className="core-map-frame">
        <div ref={container} className="core-map-target" role="region" aria-label="Bản đồ thẩm định" tabIndex={0} />
        <div className="core-map-position">
          {version?.sourceRasters.length ? <button type="button" onClick={() => fit("source")}>Đến bản đồ nguồn</button> : null}
          {targetGeometry && <button type="button" onClick={() => fit("target")}>Đến thửa đang xét</button>}
        </div>
      </div>
      {sourceError && <p role="status" className="core-error">{sourceError}</p>}
      {analysisStatus && <p role="status" className="core-muted">{analysisStatus}</p>}
    </>
  );
}
