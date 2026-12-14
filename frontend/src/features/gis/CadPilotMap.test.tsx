import { expect, it, vi } from "vitest";
import { cadastralLandFill, cadastralStartExtent, cadastralWorkExtent, comparisonClip, parcelLabelFont } from "./CadPilotMap";
import { readCadastralVectorFeatures } from "./mapApi";
import { cadSources, loadCadPilot, parseCadCoordinates, releaseCadPilot, sameCadTarget, type CadExtent } from "./cadPilot";

it("giữ hai nửa vector và CAD cùng mép tại giữa và hai đầu thanh kéo", () => {
  expect(comparisonClip(800, 25, "left")).toEqual([0, 200]);
  expect(comparisonClip(800, 25, "right")).toEqual([200, 800]);
  expect(comparisonClip(800, 0, "left")).toEqual([0, 0]);
  expect(comparisonClip(800, 100, "right")).toEqual([800, 800]);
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
  expect(cadastralLandFill("ODT")).toBe("#F3CC8C");
  expect(cadastralLandFill("BHK")).toBe("#C3DE99");
  expect(cadastralLandFill("LUC")).toBe("#D3E4B6");
  expect(cadastralLandFill("DSH")).toBe("#DED4ED");
  expect(cadastralLandFill("mã lịch sử chưa phân loại")).toBe("#E5E7EB");
  expect(cadastralLandFill(null)).toBe("#E5E7EB");
});

it("giữ số thửa ở zoom xa khi ranh còn đủ chỗ và thu nhãn trước khi ẩn", () => {
  expect(parcelLabelFont("124", 64, 4)).toBe(10);
  expect(parcelLabelFont("27", 52, 4)).toBe(10);
  expect(parcelLabelFont("124", 28, 4)).toBe(0);
  expect(parcelLabelFont("Đất ở", 200, 1)).toBe(0);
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

it("mở trong phạm vi hợp các khung CAD có chứng cứ của cụm đang làm", () => {
  expect(cadastralWorkExtent({ year: 2014, mapId: "native", label: "Địa chính 2014",
    extent: [0, 0, 9000, 9000], report: { corroborated: 99, deepReview: {
      "50": { cadExtent: [100, 200, 300, 400] }, "51": { cadExtent: [300, 180, 600, 420] },
    } } })).toEqual([100, 180, 600, 420]);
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
