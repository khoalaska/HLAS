// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Polygon } from "geojson";
import type LayerGroup from "ol/layer/Group.js";
import type VectorLayer from "ol/layer/Vector.js";
import type View from "ol/View.js";
import { MapCanvas } from "./MapCanvas";
import type { MapVersion } from "./mapApi";

const mockMap = vi.hoisted(() => ({
  mounted: vi.fn<(options: { layers: [LayerGroup, VectorLayer, VectorLayer]; view: View }) => void>(),
  dispose: vi.fn(),
}));

vi.mock("ol/Map.js", () => ({
  default: class {
    constructor(options: Parameters<typeof mockMap.mounted>[0]) {
      mockMap.mounted(options);
    }

    on() {}
    updateSize() {}
    dispose() { mockMap.dispose(); }
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
  const { layers: [originals, analysisLayer, targetLayer], view } = mockMap.mounted.mock.calls[0][0];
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
