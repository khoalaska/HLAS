import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Feature from "ol/Feature.js";
import LineString from "ol/geom/LineString.js";
import Point from "ol/geom/Point.js";
import Polygon from "ol/geom/Polygon.js";
import Projection from "ol/proj/Projection.js";
import View from "ol/View.js";
import { containsExtent } from "ol/extent.js";
import MultiLineString from "ol/geom/MultiLineString.js";
import { CadPilotMap, MapStatus, cadFootprintCoversExtent, combineCadRasterCoverage, cadRasterHasInk, cadRasterCoverage, cadRasterGrid, cadInitialExtent, canDisplayCadRing, fitCadArrival, cadastralLandFill, cadastralPaint, cadastralStartExtent, cadastralWorkExtent, cadTileWindows, comparisonClip,
  cadastral2014ReferenceGeometry, cadastralContextKind, cadastralContextPaint, cadastralLegend, cadastralStyle,
  hideCadastral2014Grid, historicSheetsAt, isCadSheetGridLine, parcelLabelFont, parcelLabelText } from "./CadPilotMap";
import { readCadastralVectorFeatures } from "./mapApi";
import { coordinateTraceOrder, formatIntersectionPercent, ringDistances } from "./mapWorkspaceMotion";
import { cadRasterAssets, cadSourceExtent, cadSources, loadCadLibrary, loadCadPilot, parseCadCoordinates, releaseCadPilot, sameCadTarget, type CadExtent, type CadPilot } from "./cadPilot";

it("đọc lớp lịch sử trong hệ CAD hiện tại và giữ nguồn 1997 ngoài nhóm phân tích", async () => {
  const source = { revision: "v1-" + "a".repeat(64), group: "CADASTRAL_2014", extent: [400000, 2300000, 400512, 2300512],
    gridWest: 400000, gridNorth: 2300512, span: 512, maxZoom: 0 };
  const raster = (key: string) => ({ ...source, revision: "v1-" + key.repeat(64), referenceOnly: true });
  const overlay = { cadSha256: "a".repeat(64), p21: raster("b"), base: raster("c"), detail: raster("d") };
  const scanId = "e".repeat(64);
  const sheet = { scanId, code: "F113-b", scale: 2000, center: [400040, 2300040], extent: [400000, 2300000, 400100, 2300100] };
  const data = { sources: [source], scans: [{ id: scanId, label: "F-48-118-113-b" }],
    historicOverlay: { ...overlay, sheets: [sheet, { ...sheet, scanId: "f".repeat(64) }] } };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ ...data, historicOverlay: { ...overlay, cadSha256: "0".repeat(64) } }));
  vi.stubGlobal("fetch", fetch);
  try {
    const active = await loadCadLibrary(new AbortController().signal);
    expect(active.pilot?.sources.map(item => item.group)).toEqual(["CADASTRAL_2014"]);
    expect(active.pilot?.historicOverlay?.p21.tiles?.baseUrl).toBe("/api/map-library/tiles/CADASTRAL_1997/" + overlay.p21.revision);
    expect(active.pilot?.historicOverlay?.detail.extent).toEqual(source.extent);
    expect(active.pilot?.historicOverlay?.sheets).toEqual([sheet]);
    const incompatible = await loadCadLibrary(new AbortController().signal);
    expect(incompatible.pilot?.historicOverlay).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("gợi ý các tờ lịch sử theo tâm, lớp đang bật và mức zoom", () => {
  const raster = { url: "/tiles", extent: [0, 0, 100, 100] as CadExtent };
  const overlay = { p21: raster, base: raster, detail: raster, sheets: [
    { scanId: "a", code: "F113-b", scale: 2000 as const, center: [25, 25] as [number, number], extent: [0, 0, 50, 50] as CadExtent },
    { scanId: "b", code: "F114-a", scale: 2000 as const, center: [70, 25] as [number, number], extent: [45, 0, 100, 50] as CadExtent },
    { scanId: "c", code: "F114-a1", scale: 1000 as const, center: [50, 20] as [number, number], extent: [40, 0, 60, 40] as CadExtent },
  ] };
  const view = { backdrop: "base" as const, detail: true, opacity: 1 };
  expect(historicSheetsAt(overlay, view, [48, 20], 2).map(sheet => sheet.code)).toEqual(["F113-b", "F114-a"]);
  expect(historicSheetsAt(overlay, view, [48, 20], 1).map(sheet => sheet.code)).toEqual(["F114-a1"]);
  expect(historicSheetsAt(overlay, view, [70, 20], 1).map(sheet => sheet.code)).toEqual(["F114-a"]);
  expect(historicSheetsAt(overlay, { ...view, backdrop: "p21", detail: false }, [48, 20], 1)).toEqual([]);
  expect(historicSheetsAt(overlay, view, [120, 120], 1)).toEqual([]);
});

it("dùng đầy đủ mức zoom của nguồn để không giới hạn độ nét theo vùng demo cũ", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 10);
  expect(grid.getMaxZoom()).toBe(10);
  expect(grid.getResolution(10)).toBe(.015625);
  expect(grid.getTileCoordForCoordAndZ([2049, 8191], 10)).toEqual([10, 256, 0]);
});

it("hiển thị ảnh cha đã có của quy hoạch và báo đúng mức phóng ảnh", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 10);
  const viewport = [2048, 7168, 3072, 8192];
  expect(cadRasterCoverage(grid, viewport, 2, new Set(["1/0/0"])))
    .toEqual({ missing: false, outside: false, scale: 4 });
  expect(cadRasterCoverage(grid, viewport, 2, new Set(["1/0/0", "3/2/0"])))
    .toEqual({ missing: false, outside: false, scale: 1 });
});

it("phân biệt thiếu ảnh và vùng ngoài nguồn, không báo lỗi vì phần nền ngoài khung ảnh", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 10);
  expect(cadRasterCoverage(grid, [2048, 6144, 6144, 8192], 4, new Set(["2/1/0"])))
    .toEqual({ missing: true, outside: false, scale: 1 });
  expect(cadRasterCoverage(grid, [-100, -100, 0, 0], 4, new Set(["0/0/0"])))
    .toEqual({ missing: false, outside: true, scale: 1 });
  expect(cadRasterCoverage(grid, [-100, 6144, 4096, 8292], 4, new Set(["2/1/0"]),
    undefined, [2048, 6144, 4096, 8192])).toEqual({ missing: false, outside: false, scale: 1 });
});

it("dùng chất lượng ảnh thực đã tải và giữ lỗi tải thay vì chỉ tin danh mục cache", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 10);
  const viewport = [2048, 7168, 3072, 8192];
  const available = new Set(["3/2/0", "1/0/0"]);
  expect(cadRasterCoverage(grid, viewport, 2, available, new Map([["3/2/0", 8]])))
    .toEqual({ missing: false, outside: false, scale: 8 });
  expect(cadRasterCoverage(grid, viewport, 2, available, new Map([["3/2/0", null]])))
    .toEqual({ missing: true, outside: false, scale: 1 });
});

it("báo phóng quá độ nét gốc khi đã tới tile chi tiết nhất", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 2);
  expect(cadRasterCoverage(grid, [2048, 7168, 3072, 8192], .5, new Set(["2/1/0"])))
    .toEqual({ missing: false, outside: false, scale: 8 });
  expect(cadRasterCoverage(grid, [0, 0, 10, 10], 0)).toBeNull();
  expect(cadRasterCoverage(grid, [NaN, 0, 10, 10], 1)).toBeNull();
  expect(cadRasterCoverage(grid, [9000, 9000, 9100, 9100], 4, undefined, undefined, [0, 0, 10000, 10000]))
    .toEqual({ missing: false, outside: true, scale: 1 });
  expect(cadTileWindows([3, -1, 0])).toEqual([]);
  expect(cadTileWindows([3, 8, 0])).toEqual([]);
  expect(cadTileWindows([3.5, 1, 0])).toEqual([]);
});

it("chỉ báo nền trống khi toàn bộ ảnh đã tải trong vùng nhìn không có nét", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 10);
  const viewport = [2048, 7168, 3072, 8192];
  const available = new Set(["3/2/0"]);
  const rendered = new Map([["3/2/0", 1]]);
  const blank = new Map([["3/2/0", false]]);
  expect(cadRasterCoverage(grid, viewport, 2, available, rendered, undefined, blank))
    .toEqual({ missing: false, outside: false, scale: 1, blank: true });
  expect(cadRasterCoverage(grid, viewport, 2, available, rendered, undefined, new Map()))
    .toEqual({ missing: false, outside: false, scale: 1 });
  expect(cadRasterCoverage(grid, [2048, 7168, 4096, 8192], 2, available, rendered, undefined, blank)?.blank)
    .toBeUndefined();
  expect(cadRasterHasInk(new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0]))).toBe(false);
  expect(cadRasterHasInk(new Uint8ClampedArray([255, 255, 255, 0]))).toBe(false);
  expect(cadRasterHasInk(new Uint8ClampedArray([0, 0, 1, 255]))).toBe(true);
});

it("giữ hai bản phân khu trong một nhóm và cache riêng theo revision", async () => {
  const primary = { revision: "v1-" + "a".repeat(64), extent: [0, 0, 8192, 8192],
    span: 8192, gridWest: 0, gridNorth: 8192, maxZoom: 4, availableTiles: ["0/0/0"] };
  const footprint = { type: "Polygon", coordinates: [[[2048, 2048], [6144, 2048], [6144, 6144], [2048, 6144], [2048, 2048]]] };
  const south = { ...primary, revision: "v1-" + "b".repeat(64), label: "Nam cao tốc", referenceOnly: true,
    displayFootprint: footprint, availableTiles: ["2/1/1"] };
  const catalogue = { scans: [], sources: [{ group: "ZONING_PLANNING", ...primary, assets: [primary, south] }] };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(catalogue));
  vi.stubGlobal("fetch", fetch);
  try {
    const { pilot } = await loadCadLibrary(new AbortController().signal);
    if (!pilot) throw new Error("Missing pilot");
    expect(pilot.sources).toHaveLength(1);
    const assets = cadRasterAssets(pilot.sources[0]);
    expect(assets).toHaveLength(2);
    expect(assets[0].tiles?.baseUrl).toContain(primary.revision);
    expect(assets[1].tiles?.baseUrl).toContain(south.revision);
    expect(assets[0].tiles?.availableTiles).toEqual(new Set(["0/0/0"]));
    expect(assets[1].tiles?.availableTiles).toEqual(new Set(["2/1/1"]));
    expect(assets[1].displayFootprint).toEqual(footprint);
    expect(assets[1].referenceOnly).toBe(true);
    expect(pilot.sources[0].tiles?.sha256).toBe("a".repeat(64));
    expect(canDisplayCadRing(pilot, "ZONING_PLANNING")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("từ chối nguồn con trùng revision hoặc thay lưới primary âm thầm", async () => {
  const primary = { revision: "v1-" + "a".repeat(64), extent: [0, 0, 100, 100], span: 100,
    gridWest: 0, gridNorth: 100, maxZoom: 2 };
  const south = { ...primary, revision: "v1-" + "b".repeat(64), label: "Nam cao tốc", referenceOnly: true,
    displayFootprint: { type: "Polygon", coordinates: [[[10, 10], [90, 10], [90, 90], [10, 10]]] } };
  const invalidAssets = [[primary, primary], [{ ...primary, span: 200 }, south], [south, primary],
    [primary, { ...south, referenceOnly: false }], [primary, { ...south, displayFootprint: null }],
    [primary, { ...south, displayFootprint: { type: "Polygon", coordinates: [[[10, 10], [90, 10], [90, 90]]] } }]];
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  try {
    for (const assets of invalidAssets) {
      fetch.mockResolvedValueOnce(Response.json({ scans: [], sources: [{ group: "ZONING_PLANNING", ...primary, assets }] }));
      await expect(loadCadLibrary(new AbortController().signal)).rejects.toThrow("không đúng định dạng");
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("giữ nguồn cũ thành một ảnh và không đưa đối tượng ngoại vi của bản Nam vào góc nhìn", async () => {
  const primary = { revision: "v1-" + "a".repeat(64), extent: [0, 0, 100, 100], span: 100,
    gridWest: 0, gridNorth: 100, maxZoom: 2 };
  const south = { ...primary, revision: "v1-" + "b".repeat(64), extent: [-10000, -10000, 10000, 10000],
    label: "Nam cao tốc", referenceOnly: true,
    displayFootprint: { type: "Polygon", coordinates: [[[80, 10], [180, 10], [180, 90], [80, 90], [80, 10]]] } };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ scans: [], sources: [{ group: "ZONING_PLANNING", ...primary }] }))
    .mockResolvedValueOnce(Response.json({ scans: [], sources: [{ group: "ZONING_PLANNING", ...primary, assets: [primary, south] }] }));
  vi.stubGlobal("fetch", fetch);
  try {
    const legacy = (await loadCadLibrary(new AbortController().signal)).pilot;
    if (!legacy) throw new Error("Missing legacy pilot");
    expect(cadRasterAssets(legacy.sources[0])).toHaveLength(1);
    const updated = (await loadCadLibrary(new AbortController().signal)).pilot;
    if (!updated) throw new Error("Missing multi-source pilot");
    expect(cadSourceExtent(updated.sources[0])).toEqual([0, 0, 180, 100]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("bỏ phần ảnh cũ bị bản Nam che khi đánh giá độ nét và vùng trống", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 4);
  const viewport = [2200, 6300, 2400, 6500];
  const south = new Polygon([[[2000, 6000], [3000, 6000], [3000, 7000], [2000, 7000], [2000, 6000]]]);
  expect(cadFootprintCoversExtent(south, viewport)).toBe(true);
  const primary = cadRasterCoverage(grid, viewport, 4, new Set(), undefined, undefined, undefined, undefined, [south]);
  const secondary = cadRasterCoverage(grid, viewport, 4, new Set(["2/1/0"]), undefined, undefined, undefined, south);
  expect(primary?.outside).toBe(true);
  expect(combineCadRasterCoverage([primary, secondary])).toEqual({ missing: false, outside: false, scale: 1 });
});

it("giữ ảnh cũ hiện qua lỗ và vùng lõm trong ranh hiển thị nguồn Nam", () => {
  const grid = cadRasterGrid(8192, 0, 8192, 4);
  const viewport = [2200, 6300, 2400, 6500];
  const hole = new Polygon([[[1000, 5000], [4000, 5000], [4000, 8000], [1000, 8000], [1000, 5000]],
    [[2000, 6000], [3000, 6000], [3000, 7000], [2000, 7000], [2000, 6000]]]);
  expect(cadFootprintCoversExtent(hole, viewport)).toBe(false);
  expect(cadRasterCoverage(grid, viewport, 4, new Set(), undefined, undefined, undefined, hole)?.outside).toBe(true);
  const concave = new Polygon([[[0, 0], [10, 0], [10, 10], [6, 10], [6, 4], [4, 4], [4, 10], [0, 10], [0, 0]]]);
  expect(cadFootprintCoversExtent(concave, [2, 2, 8, 8])).toBe(false);
  expect(combineCadRasterCoverage([{ missing: true, outside: false, scale: 1 }, { missing: false, outside: true, scale: 1 }]).missing)
    .toBe(true);
});

it("giữ hai nửa vector và CAD cùng mép tại giữa và hai đầu thanh kéo", () => {
  expect(comparisonClip(800, 25, "left")).toEqual([0, 200]);
  expect(comparisonClip(800, 25, "right")).toEqual([200, 800]);
  expect(comparisonClip(800, 0, "left")).toEqual([0, 0]);
  expect(comparisonClip(800, 100, "right")).toEqual([800, 800]);
});

it("lấy đúng góc ảnh cha khi thiếu tile CAD ở mức zoom hiện tại", () => {
  const available = new Set(["5/9/6", "3/2/1"]);
  expect(cadTileWindows([6, 19, 12], available)).toEqual([
    { key: "5/9/6", scale: 2, column: 1, row: 0 },
    { key: "3/2/1", scale: 8, column: 3, row: 4 },
  ]);
  expect(cadTileWindows([6, 19, 12], new Set(["6/19/12"]))).toEqual([
    { key: "6/19/12", scale: 1, column: 0, row: 0 },
  ]);
  expect(cadTileWindows([6, 19, 12], new Set(["5/8/6"]))).toEqual([]);
});

const bounds: CadExtent = [400000, 2314000, 400180, 2314130];
const groupNames = Object.keys(cadSources);
const target = parseCadCoordinates("400100 2314020\n400120 2314020\n400120 2314040\n400100 2314040", "EAST_NORTH", bounds);

function file(name: string, content: BlobPart) {
  const source = new File([content], name);
  Object.defineProperty(source, "webkitRelativePath", { value: "HLAS_CAD_PILOT/" + name });
  return source;
}

function testBundle() {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
    0, 0, 0, 100, 0, 0, 0, 100]);
  const entries = groupNames.map(group => ({
    group, native: group + "_native.png", report: group + ".json", extent: bounds,
  }));
  return [
    file("pilot_manifest.json", JSON.stringify({
      status: "REVIEW_ONLY_NOT_PUBLISHED", target: { coordinates: target, sheet_new: "105", parcel_new: "17" },
      sources: entries,
    })),
    ...entries.flatMap((item, index) => [
      file(item.native, png),
      file(item.report, JSON.stringify({
        group: item.group, extent: bounds, coverage_verified: false, analysis_status: "UNVERIFIED",
        hatch_candidates: index === 0 ? [] : [{ handle: "A1", intersection: { type: "Polygon", coordinates: [target] } }],
      })),
    ]),
  ];
}

it("tô màu theo mã có căn cứ và giữ mã lạ trung tính", () => {
  expect(cadastralLandFill("ODT")).toBe(cadastralPaint.residential);
  expect(cadastralLandFill("ONT+CLN")).toBe(cadastralPaint.residential);
  expect(cadastralLandFill("LUC")).toBe(cadastralPaint.rice);
  expect(cadastralLandFill("NTS")).toBe(cadastralPaint.water);
  expect(cadastralLandFill("TSN")).toBe(cadastralPaint.water);
  expect(cadastralLandFill("DGT")).toBe(cadastralPaint.road);
  expect(cadastralLandFill("RPH")).toBe(cadastralPaint.forest);
  expect(cadastralLandFill("mã lịch sử chưa phân loại")).toBe(cadastralPaint.unknown);
  expect(cadastralLandFill(null)).toBe(cadastralPaint.unknown);
  expect(cadastralLandFill("ODT", true)).toBe("#F3CC8C");
});

it("giữ cùng màu loại đất khi thuộc tính đến từ CAD hoặc sổ", () => {
  const geometry = new Polygon([[[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]]);
  const cadParcel = new Feature({ geometry, kind: "SURVEY_PARCEL", state: "REFERENCE", parcelNumber: "47", cadLandCode: "TSN" });
  const registeredParcel = new Feature({ geometry: geometry.clone(), kind: "SURVEY_PARCEL",
    state: "CORROBORATED", parcelNumber: "47", landCode: "TSN" });
  const cadStyle = cadastralStyle(cadParcel, 1, undefined, true);
  const registerStyle = cadastralStyle(registeredParcel, 1, undefined, true);
  const cadOutline = Array.isArray(cadStyle) ? cadStyle[0] : cadStyle;
  const registerOutline = Array.isArray(registerStyle) ? registerStyle[0] : registerStyle;
  expect(cadOutline?.getFill()?.getColor()).toBe(cadastralPaint.water);
  expect(registerOutline?.getFill()?.getColor()).toBe(cadastralPaint.water);
  expect(cadParcel.get("cadLandCode")).toBe("TSN");
  expect(cadParcel.getGeometry()?.getCoordinates()).toEqual(geometry.getCoordinates());
});

it("tô vùng ao có căn cứ và giữ mép nước dạng nét khi thiếu bảng ký hiệu", () => {
  const water = new Feature({ kind: "WATER", semanticClass: "WATER_AREA", semanticStatus: "SOURCE_CHECKED",
    geometryRole: "AREA", geometry: new Polygon([[[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]) });
  const waterStyle = cadastralStyle(water, .5, undefined, true);
  expect(Array.isArray(waterStyle)).toBe(false);
  if (!waterStyle || Array.isArray(waterStyle)) throw new Error("Missing water style");
  expect(waterStyle.getFill()?.getColor()).toBe(cadastralPaint.water);
  expect(waterStyle.getStroke()?.getColor()).toBe(cadastralContextPaint.WATER.stroke);
  const edge = new Feature({ kind: "WATER", geometryRole: "EDGE", geometry: new LineString([[0, 0], [20, 20]]) });
  const edgeStyle = cadastralStyle(edge, .5, undefined, true);
  if (!edgeStyle || Array.isArray(edgeStyle)) throw new Error("Missing water edge style");
  expect(edgeStyle.getFill()).toBeNull();
  expect(edgeStyle.getStroke()?.getColor()).toBe(waterStyle.getStroke()?.getColor());
  const review = water.clone();
  review.set("semanticStatus", "REVIEW");
  const reviewStyle = cadastralStyle(review, .5, undefined, true);
  if (!reviewStyle || Array.isArray(reviewStyle)) throw new Error("Missing review style");
  expect(reviewStyle.getFill()).toBeNull();
  expect(reviewStyle.getStroke()?.getColor()).not.toBe(cadastralContextPaint.WATER.stroke);
});

it("hiển thị nhãn mương theo chứng cứ CAD cùng màu và ngưỡng zoom thủy hệ", () => {
  const label = new Feature({ kind: "LABEL", geometry: new Point([400100, 2314020]), label: "mương",
    cadSource: { source: "a".repeat(64), handle: "7BC0F", layer: "THUYHE" } });
  expect(cadastralContextKind(label)).toBe("WATER");
  const style = cadastralStyle(label, .5, undefined, true);
  if (!style || Array.isArray(style)) throw new Error("Missing water label style");
  expect(style.getText()?.getText()).toBe("mương");
  expect(style.getText()?.getFill()?.getColor()).toBe(cadastralContextPaint.WATER.stroke);
  expect(cadastralStyle(label, 2, undefined, true)).toBeUndefined();
  label.set("cadSource", { source: "a".repeat(64), handle: "7BC0F", layer: "UNKNOWN" });
  expect(cadastralContextKind(label)).toBe("LABEL");
  label.set("semanticClass", "WATER_NAME");
  label.set("semanticStatus", "REVIEW");
  expect(cadastralContextKind(label)).toBe("OTHER");
});

it("dùng cùng màu vùng giao thông và công trình trong bản đồ và chú giải", () => {
  for (const kind of ["ROAD", "BUILDING"]) {
    const feature = new Feature({ kind, geometryRole: "AREA", semanticStatus: "SOURCE_CHECKED",
      geometry: new Polygon([[[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]) });
    const style = cadastralStyle(feature, .5, undefined, true);
    if (!style || Array.isArray(style)) throw new Error("Missing context style");
    expect(style.getFill()?.getColor()).toBe(cadastralContextPaint[kind].fill);
    expect(style.getStroke()?.getColor()).toBe(cadastralContextPaint[kind].stroke);
    expect(cadastralLegend.some(([, color]) => color === style.getFill()?.getColor())).toBe(true);
  }
});

it("giữ số thửa ở zoom xa khi ranh còn đủ chỗ và thu nhãn trước khi ẩn", () => {
  expect(parcelLabelFont("124", 64, 4)).toBe(10);
  expect(parcelLabelFont("27", 52, 4)).toBe(10);
  expect(parcelLabelFont("124", 28, 4)).toBe(0);
  expect(parcelLabelFont("Đất ở", 200, 1)).toBe(0);
});

it("chỉ thêm chi tiết khi nhãn nằm trong ranh và dùng đúng diện tích sổ", () => {
  expect(parcelLabelText("124", 65, 1, "ODT", 250)).toBe("124");
  expect(parcelLabelText("124", 8, .4, "ODT", 250)).toBe("124");
  expect(parcelLabelText("124", 24, .4, "ODT", 181.1)).toBe("124\nODT · 181,1 m²");
  expect(parcelLabelText("124", 16, .4, "ODT", 181.1)).toBe("124\nODT\n181,1 m²");
  expect(parcelLabelText("124", 60, .4, "ODT", 250)).toBe("124\nODT · 250 m²");
  expect(parcelLabelText("124", 60, .4, "LUC", undefined)).toBe("124\nLUC");
  expect(parcelLabelText("124", 2, .4, "LUC", 250)).toBe("");
});

it("tô màu đường và bỏ qua ô lưới vuông nằm cùng lớp CAD", () => {
  const grid = new LineString([[0, 0], [0, 1000], [1000, 1000], [1000, 0], [0, 0]]);
  expect(isCadSheetGridLine("LEDUONG", grid)).toBe(true);
  expect(isCadSheetGridLine("MEPNHUA", grid)).toBe(false);
  expect(isCadSheetGridLine("LEDUONG", new LineString([[0, 0], [0, 1000]]))).toBe(false);
  expect(isCadSheetGridLine("LEDUONG",
    new LineString([[0, 0], [0, 1000], [1000, 0], [1000, 1000], [0, 0]]))).toBe(false);
  expect(isCadSheetGridLine("LEDUONG",
    new LineString([[0, 0], [0, 1000], [0, 0], [1000, 0], [0, 0]]))).toBe(false);
});

const source2014 = "a0730175b9e570905323a68182829c93811c46569156f207e348b0fdfd89d60e";

it("ẩn ô lưới bị phân loại OTHER và giữ đường thẳng chưa được xác định là lưới", () => {
  const square = new LineString([[0, 0], [0, 1000], [1000, 1000], [1000, 0], [0, 0]]);
  const straight = new LineString([[0, 0], [0, 1000]]);
  const roadLayer = { source: source2014, layer: "LEDUONG" };
  expect(hideCadastral2014Grid("OTHER", roadLayer, square, false)).toBe(true);
  expect(hideCadastral2014Grid("OTHER", { ...roadLayer, layer: "PHAN-MANH" }, straight, false)).toBe(true);
  expect(hideCadastral2014Grid("OTHER", { ...roadLayer, handle: "F0616" }, straight, false)).toBe(true);
  expect(hideCadastral2014Grid("ROAD", roadLayer, straight, false)).toBe(false);
  expect(hideCadastral2014Grid("SURVEY_PARCEL", roadLayer, square, false)).toBe(false);
});

it("chỉ ẩn nét lưới có handle đối chứng trong hình tham chiếu nhiều nét", () => {
  const grid = [[406750, 2313250], [406750, 2314998.5]];
  const boundary = [[406750, 2314250], [406768, 2314254]];
  const geometry = new MultiLineString([grid, boundary]);
  const proof = { source: source2014, layer: "NOI", handles: ["99345", "A1"] };
  const display = cadastral2014ReferenceGeometry(geometry, proof);
  expect(display).toBeInstanceOf(MultiLineString);
  expect(display instanceof MultiLineString && display.getCoordinates()).toEqual([boundary]);
  expect(geometry.getCoordinates()).toEqual([grid, boundary]);
  expect(cadastral2014ReferenceGeometry(geometry, { ...proof, handles: ["99345"] })).toBe(geometry);
  expect(cadastral2014ReferenceGeometry(geometry, { ...proof, source: "b".repeat(64) })).toBe(geometry);
  expect(cadastral2014ReferenceGeometry(new LineString(grid), { ...proof, handle: "99345" })).toBeUndefined();
  expect(cadastral2014ReferenceGeometry(new MultiLineString([grid]), { ...proof, handles: ["99345"] })).toBeUndefined();
});

it("giữ thứ tự đỉnh và tính tiến độ theo chiều dài các cạnh ranh", () => {
  const ring = [[0, 0], [3, 0], [3, 4], [0, 0]];
  expect(ringDistances(ring)).toEqual([0, 3, 7, 12]);
  expect(ring).toEqual([[0, 0], [3, 0], [3, 4], [0, 0]]);
});

it("giữ thứ tự nhập khi phản hồi GeoJSON chuẩn hóa chiều ranh", () => {
  const displayed = [[0, 0], [4, 0], [4, 4], [0, 0]];
  const input = { datasetVersionId: "version", srid: 32648, axisOrder: "NORTH_EAST", points: [[0, 0], [4, 4], [0, 4]] } as const;
  expect(coordinateTraceOrder(displayed, { ...input, points: input.points.map(([x, y]) => [x, y]) }))
    .toEqual([[0, 0], [4, 4], [4, 0], [0, 0]]);
  expect(displayed[1]).toEqual([4, 0]);
});

it("phân biệt phần giao dương rất nhỏ với giao diện tích bằng không", () => {
  expect(formatIntersectionPercent(0)).toBe("0%");
  expect(formatIntersectionPercent(.002)).toBe("<0,1%");
  expect(formatIntersectionPercent(12.5)).toBe("12,5%");
});

it("đọc tiếp các trang vector thay vì mất phần vượt giới hạn vùng nhìn", async () => {
  const cursor = "f0000000-0000-0000-0000-000000000001";
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ type: "FeatureCollection", features: [{ id: cursor }], nextCursor: cursor }))
    .mockResolvedValueOnce(Response.json({ type: "FeatureCollection", features: [{ id: "next" }], nextCursor: null }));
  vi.stubGlobal("fetch", fetch);
  try {
    const response = await readCadastralVectorFeatures(2014, "native", bounds, true, new AbortController().signal);
    expect(response.features.map(feature => feature.id)).toEqual([cursor, "next"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1][0])).toContain("after=" + cursor);
    expect(response.nextCursor).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("chỉ gửi yêu cầu chi tiết kỹ thuật khi bật và giữ locator CAD từ API", async () => {
  const source = { source: "a".repeat(64), layer: "TALY", handles: ["A1", "A2"] };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ type: "FeatureCollection", features: [], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ type: "FeatureCollection", nextCursor: null, features: [{
      properties: { kind: "OTHER", semanticClass: "SLOPE_MARK", technicalDetail: true, cadSource: source },
    }] }));
  vi.stubGlobal("fetch", fetch);
  try {
    const signal = new AbortController().signal;
    await readCadastralVectorFeatures(2014, "native", bounds, false, signal);
    const result = await readCadastralVectorFeatures(2014, "native", bounds, false, signal, false, true);
    expect(String(fetch.mock.calls[0][0])).toContain("technical=false");
    expect(String(fetch.mock.calls[1][0])).toContain("technical=true");
    expect(result.features[0].properties.cadSource).toEqual(source);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("chờ kích thước thực rồi fit phạm vi địa chính vào phần lớn màn hình", () => {
  const view = new View({ projection: new Projection({ code: "HLAS:TEST", units: "m" }), center: [0, 0], resolution: 100 });
  const extent = [100, 200, 600, 420];
  expect(fitCadArrival(view, extent, [0, 0])).toBe(false);
  expect(view.getResolution()).toBe(100);
  expect(fitCadArrival(view, extent, [384, 216])).toBe(true);
  const smallCanvasResolution = view.getResolution()!;
  const size = [1920, 1080];
  expect(fitCadArrival(view, extent, size)).toBe(true);
  expect(containsExtent(view.calculateExtent(size), extent)).toBe(true);
  const resolution = view.getResolution()!;
  expect(resolution).toBeLessThan(smallCanvasResolution);
  const coverage = Math.max((extent[2] - extent[0]) / resolution / size[0], (extent[3] - extent[1]) / resolution / size[1]);
  expect(coverage).toBeGreaterThan(.9);
  expect(coverage).toBeLessThanOrEqual(1);
  expect(fitCadArrival(view, [600, 200, 100, 420], size)).toBe(false);
});

it("hiển thị ranh tham chiếu trên ba nguồn CAD khai báo chung, độc lập với HATCH mẫu", async () => {
  const catalogue = {
    scans: [],
    sources: groupNames.map(group => ({ group, revision: "v1-" + "a".repeat(64),
      extent: bounds, span: 200, gridWest: bounds[0], gridNorth: bounds[3], maxZoom: 2 })),
    pilot: { extent: [400100, 2314020, 400120, 2314040], target, sheet: "105", parcel: "17",
      groups: groupNames, candidates: {} },
  };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(catalogue))
    .mockResolvedValueOnce(Response.json({ ...catalogue, pilot: { ...catalogue.pilot, groups: undefined,
      candidates: Object.fromEntries(groupNames.map(group => [group, []])) } }));
  vi.stubGlobal("fetch", fetch);
  try {
    const { pilot } = await loadCadLibrary(new AbortController().signal);
    expect(pilot).not.toBeNull();
    if (!pilot) throw new Error("Missing native sources");
    expect(pilot.alignedGroups).toEqual(groupNames);
    for (const source of pilot.sources) {
      expect(source.candidate).toBeNull();
      expect(canDisplayCadRing(pilot, source.group)).toBe(true);
    }
    const { pilot: unaligned } = await loadCadLibrary(new AbortController().signal);
    if (!unaligned) throw new Error("Missing source catalogue");
    expect(canDisplayCadRing(unaligned, "CADASTRAL_2014")).toBe(true);
    expect(canDisplayCadRing(unaligned, "GENERAL_PLANNING")).toBe(false);
    expect(canDisplayCadRing(unaligned, "ZONING_PLANNING")).toBe(false);
    expect(canDisplayCadRing(unaligned, "LAND_USE_PLANNING")).toBe(false);
    const planningExtent: CadExtent = [1000, 2000, 3000, 4000];
    const independent = { ...unaligned, sources: unaligned.sources.map(source =>
      source.group === "GENERAL_PLANNING" ? { ...source, extent: planningExtent } : source) };
    const cadastralMap = { year: 2014 as const, mapId: "native", label: "Địa chính 2014",
      overviewExtent: bounds, report: { corroborated: 1 } };
    expect(cadInitialExtent(independent, "GENERAL_PLANNING", cadastralMap)).toEqual(planningExtent);
    expect(cadInitialExtent(pilot, "GENERAL_PLANNING", cadastralMap)).toEqual(bounds);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("mở trong phạm vi hợp các khung CAD có chứng cứ của cụm đang làm", () => {
  expect(cadastralWorkExtent({ year: 2014, mapId: "native", label: "Địa chính 2014",
    extent: [0, 0, 9000, 9000], report: { corroborated: 99, deepReview: {
      "50": { cadExtent: [100, 200, 300, 400] }, "51": { cadExtent: [300, 180, 600, 420] },
    } } })).toEqual([100, 180, 600, 420]);
});

it("ưu tiên phạm vi khảo sát toàn vùng khi kho vector đã cung cấp", () => {
  expect(cadastralWorkExtent({ year: 2014, mapId: "native", label: "Địa chính 2014",
    overviewExtent: [500, 600, 7000, 7100], extent: [0, 0, 9000, 9000],
    report: { corroborated: 99, deepReview: { "51": { cadExtent: [1000, 2000, 1300, 2500] } } } }))
    .toEqual([500, 600, 7000, 7100]);
});

it("mở rộng góc nhìn từ khu vực có thửa và chặn ở giới hạn nguồn", () => {
  expect(cadastralStartExtent([1000, 2000, 1400, 2400], [800, 1000, 2300, 3000]))
    .toEqual([800, 1740, 1660, 2660]);
});

it("giữ thứ tự CAD sau xác nhận trục và chặn ranh tự cắt", () => {
  const points = parseCadCoordinates("2314020 400100\n2314020 400120\n2314040 400120\n2314040 400100",
    "NORTH_EAST", bounds);
  expect(points).toEqual(target);
  expect(() => parseCadCoordinates("400100 2314020\n400120 2314040\n400120 2314020\n400100 2314040",
    "EAST_NORTH", bounds)).toThrow("tự cắt");
});

it("chỉ nhận giao cắt đã tính khi ranh trùng cả hình học", () => {
  const reordered = [target[1], target[0], target[3], target[2], target[1]];
  const different = parseCadCoordinates("400100 2314020\n400110 2314020\n400110 2314030\n400100 2314030",
    "EAST_NORTH", bounds);
  expect(sameCadTarget(reordered, target)).toBe(true);
  expect(sameCadTarget(different, target)).toBe(false);
});

it("đọc bốn raster native và bỏ qua PDF ngoài danh sách tệp", async () => {
  const files = testBundle();
  const pdf = file("private.pdf", "private");
  const forbiddenRead = vi.spyOn(pdf, "arrayBuffer");
  const pilot = await loadCadPilot([...files, pdf]);
  try {
    expect(pilot.sources).toHaveLength(4);
    expect(pilot.sources[1].candidate?.area).toBe(400);
    expect(forbiddenRead).not.toHaveBeenCalled();
  } finally {
    releaseCadPilot(pilot);
    forbiddenRead.mockRestore();
  }
});

it("từ chối dùng raster có ranh vẽ sẵn thay cho native", async () => {
  const files = testBundle().filter(source => source.name !== "CADASTRAL_2014_native.png");
  await expect(loadCadPilot([...files, file("CADASTRAL_2014_preview.png", "preview")])).rejects.toThrow("Gói CAD");
});

it("chỉ hiện thông báo cần xử lý trước, giữ chi tiết kỹ thuật trong mục thu gọn", () => {
  const markup = renderToStaticMarkup(<MapStatus messages={[
    { text: "Ảnh bản gốc chưa tải đủ tại vùng đang xem.", error: true,
      action: { label: "Về vùng dữ liệu", onClick: vi.fn() } },
    { text: "Ranh hiển thị tham chiếu. Khu vực này chưa được kiểm định căn chỉnh." },
  ]} details={<p>Hệ tọa độ chưa xác minh.</p>} />);
  expect(markup.match(/role="status"/g)).toHaveLength(1);
  expect(markup).toContain('class="atlas-surface core-error" role="status"');
  expect(markup).toContain("Về vùng dữ liệu</button>");
  const details = markup.slice(markup.indexOf("<details"));
  expect(details).toContain("Ranh hiển thị tham chiếu.");
  expect(details).toContain("Hệ tọa độ chưa xác minh.");
  expect(details).not.toMatch(/<details[^>]*\sopen(?:=|\s|>)/);
});

it("giữ cảnh báo căn chỉnh của ranh và không báo lỗi thường trực khi chỉ xem bản đồ tham chiếu", () => {
  const pilot: CadPilot = {
    target: [], sheet: "", parcel: "", alignedGroups: ["CADASTRAL_2014", "GENERAL_PLANNING"],
    alignedExtent: [0, 0, 10, 10],
    sources: ["CADASTRAL_2014", "GENERAL_PLANNING"].map(group => ({
      group: group as "CADASTRAL_2014" | "GENERAL_PLANNING", url: "/source.png", extent: [0, 0, 100, 100], candidate: null,
    })),
  };
  const props = { pilot, group: "GENERAL_PLANNING" as const, previewRing: null, compareReference: false,
    showCandidate: true, arrivalRequest: 0, onParcelSelect: vi.fn(), onSessionExpired: vi.fn() };
  const browsing = renderToStaticMarkup(<CadPilotMap {...props} ring={null} />);
  expect(browsing).not.toContain('role="status"');
  expect(browsing).toContain("<summary>Bản đồ tham chiếu</summary>");
  expect(browsing).toContain("Hệ tọa độ chưa xác minh.");
  const ring: [number, number][] = [[20, 20], [30, 20], [20, 30], [20, 20]];
  const examining = renderToStaticMarkup(<CadPilotMap {...props} ring={ring}
    surveyOverlap={{ status: "INSUFFICIENT_DATA", reason: "OUTSIDE_ALIGNMENT_AREA", areaCad2: null, geometry: null, handles: [] }} />);
  expect(examining.match(/role="status"/g)).toHaveLength(1);
  expect(examining).toContain('role="status">Ranh hiển thị tham chiếu. Khu vực này chưa được kiểm định căn chỉnh.');
  expect(examining).toContain("Chưa có kết quả giao cắt đủ căn cứ cho ranh này.");
  expect(ring).toEqual([[20, 20], [30, 20], [20, 30], [20, 20]]);
});
