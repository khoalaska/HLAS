// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Polygon } from "geojson";
import type LayerGroup from "ol/layer/Group.js";
import type ImageLayer from "ol/layer/Image.js";
import type ImageStatic from "ol/source/ImageStatic.js";
import type VectorLayer from "ol/layer/Vector.js";
import type View from "ol/View.js";
import type OSM from "ol/source/OSM.js";
import TileLayer from "ol/layer/Tile.js";
import { MapCanvas } from "./MapCanvas";
import type { MapVersion } from "./mapApi";
import { compatibleWorkspaceVersions, workspaceTiming } from "./mapWorkspaceMotion";

const mockMap = vi.hoisted(() => ({
  mounted: vi.fn<(options: { layers: [LayerGroup, VectorLayer, VectorLayer, VectorLayer, VectorLayer, VectorLayer, LayerGroup]; view: View }) => void>(),
  dispose: vi.fn(),
  addLayer: vi.fn(),
  removeLayer: vi.fn(),
}));

vi.mock("ol/Map.js", () => ({
  default: class {
    private readonly view: View;

    constructor(options: Parameters<typeof mockMap.mounted>[0]) {
      this.view = options.view;
      mockMap.mounted(options);
    }

    getView() { return this.view; }
    getSize() { return [1366, 768]; }
    on() {}
    updateSize() {}
    render() {}
    addLayer(layer: TileLayer) { mockMap.addLayer(layer); }
    removeLayer(layer: TileLayer) { mockMap.removeLayer(layer); }
    dispose() { mockMap.dispose(); }
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function version(id: string): MapVersion {
  return {
    id,
    versionNumber: 1,
    publishedAt: "2026-01-01T00:00:00Z",
    sourceCrs: "EPSG:4326",
    srid: 4326,
    crsKind: "GEOGRAPHIC",
    availability: "READY",
    hasAnalysisGeometry: true,
    sourceRasters: [{
      id: id + "-raster",
      extent: [11000000, 2000000, 11000500, 2000500],
      projection: "EPSG:3857",
      contentUrl: "/api/map-versions/" + id + "/rasters/" + id + "-raster/content",
    }],
  };
}

it("chỉ cho đối chiếu hai bản công bố cùng phép chiếu hiển thị và có vùng phủ chung", () => {
  const latest = version("2014");
  const historic = version("1997");
  const raster = historic.sourceRasters[0];
  expect(compatibleWorkspaceVersions(latest, historic)).toBe(true);
  expect(compatibleWorkspaceVersions(latest, { ...historic, srid: 0 })).toBe(false);
  expect(compatibleWorkspaceVersions(latest, { ...historic, sourceRasters: [] })).toBe(false);
  expect(compatibleWorkspaceVersions(latest, { ...historic,
    sourceRasters: [{ ...raster, extent: [10, 20, 100, 200] }],
  })).toBe(false);
});

it("chỉ thay lớp bản đồ nguồn khi đổi phiên bản", () => {
  const polygon: Polygon = {
    type: "Polygon",
    coordinates: [[[104, 20], [104.01, 20], [104.01, 20.01], [104, 20]]],
  };
  const props = {
    targetGeometry: polygon,
    panelLayout: "expanded",
    showAnalysis: false,
    opacity: 0.65,
    onFeatureSelect: vi.fn(),
    onSessionExpired: vi.fn(),
  };

  const { rerender, unmount } = render(<MapCanvas {...props} version={version("first")} />);
  const { layers: [originals, analysisLayer, , , targetLayer], view } = mockMap.mounted.mock.calls[0][0];
  const firstSource = originals.getLayers().item(0);
  const feature = targetLayer.getSource()?.getFeatures()[0];
  expect(firstSource).toBeDefined();
  expect(feature).toBeDefined();
  expect(analysisLayer.getSource()?.getFeatures()).toEqual([]);
  view.setCenter([11000200, 2000300]);
  view.setZoom(17);

  rerender(<MapCanvas {...props} version={version("second")} />);

  expect(mockMap.mounted).toHaveBeenCalledTimes(1);
  expect(originals.getLayers().getLength()).toBe(1);
  expect(originals.getLayers().item(0)).not.toBe(firstSource);
  expect(originals.getOpacity()).toBe(0.65);
  expect(view.getCenter()).toEqual([11000200, 2000300]);
  expect(view.getZoom()).toBeCloseTo(17);
  expect(targetLayer.getSource()?.getFeatures()).toEqual([feature]);
  expect(analysisLayer.getSource()?.getFeatures()).toEqual([]);

  unmount();
  expect(mockMap.dispose).toHaveBeenCalledTimes(1);
});


it("fits verified source and target, cancels for gestures, preserves the map on layout and layer changes", async () => {
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const { rerender, getByLabelText } = render(<MapCanvas {...props} version={version("first")} />);
  const view = mockMap.mounted.mock.calls[0][0].view;
  const fit = vi.spyOn(view, "fit");
  const cancel = vi.spyOn(view, "cancelAnimations");
  expect(view.getCenter()).toBeUndefined();
  await waitFor(() => expect(fit).toHaveBeenCalledTimes(2));
  expect(fit.mock.calls[1][0]).toEqual(version("first").sourceRasters[0].extent);
  expect(fit.mock.calls[1][1]).toMatchObject({ duration: workspaceTiming.search, padding: [96, 25, 84, 25] });
  cancel.mockClear();
  fireEvent.wheel(getByLabelText("Bản đồ thẩm định"));
  expect(cancel).toHaveBeenCalled();
  fit.mockClear();
  rerender(<MapCanvas {...props} panelLayout="inspector" version={version("second")} />);
  expect(mockMap.mounted).toHaveBeenCalledTimes(1);
  expect(fit).not.toHaveBeenCalled();

  const target: Polygon = { type: "Polygon", coordinates: [[[104, 20], [104.01, 20], [104, 20.01], [104, 20]]] };
  rerender(<MapCanvas {...props} targetGeometry={target} version={version("second")} />);
  await waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
  expect(fit.mock.calls[0][0]).not.toEqual(version("second").sourceRasters[0].extent);
});

it("reports missing source and fits immediately when reduced motion is requested", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const { rerender, getByText } = render(<MapCanvas {...props} version={null} />);
  expect(getByText(/Chưa có phạm vi bản đồ/)).toBeTruthy();
  const view = mockMap.mounted.mock.calls[0][0].view;
  const fit = vi.spyOn(view, "fit");
  expect(view.getCenter()).toBeUndefined();
  rerender(<MapCanvas {...props} version={version("verified")} />);
  await waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
  expect(fit.mock.calls[0][1]).toMatchObject({ duration: 0 });
  vi.unstubAllGlobals();
});


it("uses an explicitly configured same-origin XYZ as the background with no published layers", async () => {
  vi.stubEnv("VITE_HLAS_BASEMAP_URL", "/tiles/{z}/{x}/{y}.png");
  vi.stubEnv("VITE_HLAS_BASEMAP_BOUNDS", "106.7,20.8,106.8,20.9");
  vi.stubEnv("VITE_HLAS_BASEMAP_ATTRIBUTION", "Nguồn tổng hợp");
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const { getByText } = render(<MapCanvas {...props} version={null} />);
  const { layers, view } = mockMap.mounted.mock.calls[0][0];
  expect(layers[0]).toBeInstanceOf(TileLayer);
  await waitFor(() => expect(view.getCenter()?.every(Number.isFinite)).toBe(true));
  expect(getByText("Nguồn tổng hợp · Bản đồ nền tham chiếu")).toBeTruthy();
  vi.unstubAllGlobals();
});

it("rejects a remote tile provider or a missing approved extent", () => {
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  vi.stubEnv("VITE_HLAS_BASEMAP_URL", "//tiles.example.invalid/{z}/{x}/{y}.png");
  vi.stubEnv("VITE_HLAS_BASEMAP_ATTRIBUTION", "Nguồn tổng hợp");
  vi.stubEnv("VITE_HLAS_BASEMAP_BOUNDS", "106.7,20.8,106.8,20.9");
  const remote = render(<MapCanvas {...props} version={null} />);
  expect(remote.getByText(/Chưa có phạm vi bản đồ/)).toBeTruthy();
  remote.unmount();
  vi.stubEnv("VITE_HLAS_BASEMAP_URL", "/tiles/{z}/{x}/{y}.png");
  vi.stubEnv("VITE_HLAS_BASEMAP_BOUNDS", "");
  const undefinedExtent = render(<MapCanvas {...props} version={null} />);
  expect(undefinedExtent.getByText(/Chưa có phạm vi bản đồ/)).toBeTruthy();
});

it("đổi ảnh nguồn và độ trong suốt mà vẫn giữ thửa mục tiêu", () => {
  const target: Polygon = { type: "Polygon", coordinates: [[[104, 20], [104.01, 20], [104, 20.01], [104, 20]]] };
  const props = { targetGeometry: target, panelLayout: "map", showAnalysis: false, opacity: .75,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const first = version("primary");
  const second = version("overlay");
  const { rerender } = render(<MapCanvas {...props} version={first} />);
  const { layers: [originals, , , , targetLayer] } = mockMap.mounted.mock.calls[0][0];
  const originalTarget = targetLayer.getSource()?.getFeatures()[0];
  rerender(<MapCanvas {...props} version={second} opacity={.4} />);
  expect(originals.getLayers().getLength()).toBe(1);
  expect(originals.getOpacity()).toBe(.4);
  expect(targetLayer.getSource()?.getFeatures()).toEqual([originalTarget]);
});

it("mở tổng quan Hà An bằng OSM và ngắt lớp công cộng khi có ranh thửa", async () => {
  const props = { version: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const { rerender } = render(<MapCanvas {...props} targetGeometry={null} allowPublicBasemap />);
  const view = mockMap.mounted.mock.calls[0][0].view;
  const fit = vi.spyOn(view, "fit");

  expect(mockMap.addLayer).toHaveBeenCalledTimes(1);
  const layer: TileLayer<OSM> = mockMap.addLayer.mock.calls[0][0];
  expect(layer.getSource()?.getUrls()).toEqual(["https://tile.openstreetmap.org/{z}/{x}/{y}.png"]);
  await waitFor(() => expect(fit).toHaveBeenCalled());
  const target: Polygon = { type: "Polygon", coordinates: [[[106.85, 20.9], [106.86, 20.9], [106.85, 20.91], [106.85, 20.9]]] };

  rerender(<MapCanvas {...props} targetGeometry={target} allowPublicBasemap />);

  expect(layer.getVisible()).toBe(false);
  expect(mockMap.removeLayer).toHaveBeenCalledWith(layer);
  expect(mockMap.mounted).toHaveBeenCalledTimes(1);
});

it("xóa lỗi đúng ảnh đã phục hồi, không xóa lỗi của ảnh nguồn khác", () => {
  const primary = version("retry-primary");
  primary.sourceRasters.push({ ...primary.sourceRasters[0], id: "another-raster",
    contentUrl: "/api/map-versions/retry-primary/rasters/another-raster/content" });
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const view = render(<MapCanvas {...props} version={primary} />);
  const originals = mockMap.mounted.mock.calls[0][0].layers[0];
  const first = (originals.getLayers().item(0) as ImageLayer<ImageStatic>).getSource()!;
  const second = (originals.getLayers().item(1) as ImageLayer<ImageStatic>).getSource()!;
  act(() => first.dispatchEvent("imageloaderror"));
  expect(view.getByRole("status").textContent).toBe("Không tải được ảnh bản đồ nguồn.");
  act(() => second.dispatchEvent("imageloadend"));
  expect(view.getByRole("status").textContent).toBe("Không tải được ảnh bản đồ nguồn.");
  act(() => first.dispatchEvent("imageloadend"));
  expect(view.queryByRole("status")).toBeNull();
  act(() => first.dispatchEvent("imageloaderror"));
  act(() => first.dispatchEvent("imageloadend"));
  expect(view.queryByText("Không tải được ảnh bản đồ nguồn.")).toBeNull();
});

it("tách lỗi ảnh đối chiếu khỏi ảnh chính và xóa lỗi khi tắt đối chiếu", () => {
  const primary = version("retry-main");
  const compare = version("retry-compare");
  const props = { targetGeometry: null, panelLayout: "map", showAnalysis: false, opacity: 1,
    onFeatureSelect: vi.fn(), onSessionExpired: vi.fn() };
  const view = render(<MapCanvas {...props} version={primary} compareVersion={compare} />);
  const layers = mockMap.mounted.mock.calls[0][0].layers;
  const source = (layers[0].getLayers().item(0) as ImageLayer<ImageStatic>).getSource()!;
  const alternate = (layers[6].getLayers().item(0) as ImageLayer<ImageStatic>).getSource()!;
  act(() => alternate.dispatchEvent("imageloaderror"));
  expect(view.getByRole("status").textContent).toBe("Không tải được ảnh của thời kỳ đối chiếu.");
  act(() => alternate.dispatchEvent("imageloadend"));
  expect(view.queryByText("Không tải được ảnh của thời kỳ đối chiếu.")).toBeNull();
  act(() => alternate.dispatchEvent("imageloaderror"));
  act(() => source.dispatchEvent("imageloaderror"));
  expect(view.getAllByRole("status")).toHaveLength(1);
  expect(view.getByRole("status").textContent).toBe("Không tải được ảnh bản đồ nguồn.");
  expect(view.getByText("Không tải được ảnh của thời kỳ đối chiếu.").closest("details")?.open).toBe(false);
  view.rerender(<MapCanvas {...props} version={primary} />);
  expect(view.queryByText("Không tải được ảnh của thời kỳ đối chiếu.")).toBeNull();
  expect(view.getByRole("status").textContent).toBe("Không tải được ảnh bản đồ nguồn.");
  act(() => source.dispatchEvent("imageloadend"));
  expect(view.queryByRole("status")).toBeNull();
  act(() => alternate.dispatchEvent("imageloaderror"));
  expect(view.queryByText("Không tải được ảnh của thời kỳ đối chiếu.")).toBeNull();
});
