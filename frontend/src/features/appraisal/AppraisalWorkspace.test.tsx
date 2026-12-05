// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppraisalWorkspace } from "./AppraisalWorkspace";
import type { CaseDetail, DeclarationChanges } from "./appraisalApi";

vi.mock("../gis/MapCanvas", () => ({
  MapCanvas: ({ version, targetGeometry, evidenceFocus }: {
    version?: { id: string } | null;
    targetGeometry?: { type: string } | null;
    evidenceFocus?: { type: string } | null;
  }) => <div aria-label="Bản đồ thẩm định" data-version={version?.id} data-target={targetGeometry?.type}
    data-focus={evidenceFocus?.type} />,
}));

const id = "01000000-0000-0000-0000-000000000006";
const base = "/api/appraisal/cases";
const fixture: CaseDetail = {
  id, code: "HLAS-6", title: "Hồ sơ tổng hợp", notes: null, sheetNumber: "01", parcelNumber: "02",
  status: "DRAFT", revision: 1, activeMapVersionId: null, selectedParcelVersionId: null, coordinates: null,
  selectedParcelMapVersionId: null, selectedParcelSheetNumber: null, selectedParcelNumber: null, mapAvailability: null,
  createdAt: "2026-12-05T03:00:00Z", updatedAt: "2026-12-05T03:00:00Z",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function mount(expired = vi.fn()) {
  return render(<AppraisalWorkspace notice="" busy={false} onLogout={vi.fn()} onSessionExpired={expired} />);
}

function fakeServer() {
  let stored: CaseDetail | null = null;
  const requests = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === "/api/maps" || url === base + "/" + id + "/documents") return Response.json([]);
    if (url.startsWith(base + "?")) return Response.json({ items: stored ? [stored] : [], nextCursor: null });
    if (url === base && options.method === "POST") {
      expect(new Headers(options.headers).get("X-CSRF-TOKEN")).toBe("fixture-csrf");
      const input = JSON.parse(String(options.body)) as { title: string; parcelNumber: string };
      stored = { ...fixture, title: input.title, parcelNumber: input.parcelNumber };
      return Response.json(stored, { status: 201 });
    }
    if (url === base + "/" + id && options.method === "PATCH" && stored) {
      const input = JSON.parse(String(options.body)) as { title: string; revision: number };
      if (input.revision !== stored.revision) return new Response(null, { status: 409 });
      stored = { ...stored, title: input.title, revision: stored.revision + 1 };
      return Response.json(stored);
    }
    if (url === base + "/" + id && stored) return Response.json(stored);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  return requests;
}

it("creates a draft through the API, edits it, and reads it after a page reload", async () => {
  const requests = fakeServer();
  const page = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Tạo hồ sơ" }));
  fireEvent.change(screen.getByLabelText("Nội dung thẩm định"), { target: { value: "Hồ sơ kiểm thử" } });
  fireEvent.change(screen.getByLabelText("Số thửa hồ sơ"), { target: { value: "03" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  expect(await screen.findByDisplayValue("Hồ sơ kiểm thử")).toBeTruthy();
  await screen.findByRole("heading", { name: "HLAS-6" });
  expect(new URLSearchParams(window.location.search).get("case")).toBe(id);

  fireEvent.change(screen.getByLabelText("Nội dung thẩm định"), { target: { value: "Đã sửa qua API" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  expect(requests.mock.calls.some(([path, options]) => path === base + "/" + id && options?.method === "PATCH")).toBe(true);
  page.unmount();
  mount();
  expect(await screen.findByDisplayValue("Đã sửa qua API")).toBeTruthy();
  expect(screen.getByDisplayValue("03")).toBeTruthy();
});

it("reports a concurrent edit, preserves the form and allows reloading", async () => {
  window.history.replaceState(null, "", "?case=" + id);
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === "/api/maps" || url.endsWith("/documents")) return Response.json([]);
    if (options.method === "PATCH") return new Response(null, { status: 409 });
    return Response.json(fixture);
  }));

  mount();
  const title = await screen.findByLabelText("Nội dung thẩm định");
  fireEvent.change(title, { target: { value: "Thay đổi cục bộ" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));

  await screen.findByText(/Dữ liệu đã thay đổi/);
  expect(screen.getByDisplayValue("Thay đổi cục bộ")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Tải bản đã lưu mới nhất" }));
  expect(await screen.findByDisplayValue(fixture.title)).toBeTruthy();
});

it("informs authentication immediately if the backend session has expired", async () => {
  const expired = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
  mount(expired);
  await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
});

it("keeps declared numbers separate from parcel lookup when switching maps and saving", async () => {
  const casePath = base + "/" + id;
  const version = "31000000-0000-0000-0000-000000000001";
  const otherVersion = "31000000-0000-0000-0000-000000000002";
  const parcel = "32000000-0000-0000-0000-000000000001";
  const lookupPath = "/api/map-versions/" + version + "/parcels";
  const edition = {
    id: version, versionNumber: 1, publishedAt: fixture.updatedAt, sourceCrs: "EPSG:4326", srid: 4326,
    crsKind: "GEOGRAPHIC", availability: "PUBLISHED_NO_DISPLAY", hasAnalysisGeometry: false, sourceRasters: [],
  };
  const saved = { ...fixture, activeMapVersionId: version, notes: "Ghi chú khai báo" };
  const requests = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === casePath + "/documents") return Response.json([]);
    if (url === "/api/maps") return Response.json([
      { code: "CADASTRAL_2014", label: "Địa chính 2014", defaultVersionId: version, publishedVersions: [edition] },
      { code: "CADASTRAL_1997", label: "Địa chính 1997", defaultVersionId: otherVersion, publishedVersions: [{ ...edition, id: otherVersion }] },
    ]);
    if (url === lookupPath + "?sheetNumber=01&parcelNumber=037") return Response.json({
      id: parcel, sheetNumber: "01", parcelNumber: "037", geometryStatus: "NOT_DIGITIZED", geometry: null, computedAreaM2: null,
    });
    if (url === lookupPath + "/" + parcel + "/attributes") return Response.json({
      computedAreaM2: null,
      attributes: [{ id: "land-use", code: "land-use", label: "Loại đất tra cứu", state: "VERIFIED", value: "Đất ở", evidence: [] }],
    });
    if (url === casePath && options.method === "PATCH") {
      const update = JSON.parse(String(options.body)) as Partial<CaseDetail>;
      return Response.json({ ...saved, ...update, revision: 2 });
    }
    if (url === casePath) return Response.json(saved);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);

  window.history.replaceState(null, "", "?case=" + id);
  mount();
  const left = within(await screen.findByRole("complementary", { name: "Dữ liệu địa chính" }));
  const right = within(screen.getByRole("complementary", { name: "Hồ sơ nộp" }));
  const maps = screen.getByLabelText("Nhóm bản đồ");
  await vi.waitFor(() => expect(maps).toHaveProperty("value", "CADASTRAL_2014"));
  const comparison = within(left.getByRole("table", { name: "Đối chiếu số hiệu" }));
  expect(comparison.getAllByText("Chưa có số hiệu tra cứu")).toHaveLength(2);

  fireEvent.change(left.getByLabelText("Số tờ"), { target: { value: "01" } });
  fireEvent.change(left.getByLabelText("Số thửa"), { target: { value: "037" } });
  fireEvent.click(left.getByRole("button", { name: "Tìm thửa" }));

  await left.findByText("Loại đất tra cứu");
  expect(comparison.getByText("Trùng số hiệu")).toBeTruthy();
  expect(comparison.getByText("Khác số hiệu")).toBeTruthy();
  expect(right.getByLabelText("Số tờ hồ sơ")).toHaveProperty("value", "01");
  expect(right.getByLabelText("Số thửa hồ sơ")).toHaveProperty("value", "02");

  fireEvent.change(right.getByLabelText("Số thửa hồ sơ"), { target: { value: "" } });
  expect(comparison.getByText("Chưa có số hiệu khai báo")).toBeTruthy();
  fireEvent.change(right.getByLabelText("Số thửa hồ sơ"), { target: { value: "02" } });
  fireEvent.change(maps, { target: { value: "CADASTRAL_1997" } });
  expect(left.queryByText("Loại đất tra cứu")).toBeNull();
  expect(comparison.getAllByText("Chưa có số hiệu tra cứu")).toHaveLength(2);
  expect(right.getByLabelText("Số thửa hồ sơ")).toHaveProperty("value", "02");
  expect(right.getByLabelText("Ghi chú")).toHaveProperty("value", "Ghi chú khai báo");

  fireEvent.click(right.getByRole("button", { name: "Lưu hồ sơ" }));
  await right.findByText("Đã lưu hồ sơ.");
  const update = requests.mock.calls.find(([url, options]) => url === casePath && options?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({
    sheetNumber: "01", parcelNumber: "02", notes: "Ghi chú khai báo",
    selectedParcelVersionId: parcel, activeMapVersionId: otherVersion,
  });
});


// Kiểm tra hợp đồng gửi khai báo; Backend và migration được kiểm thử riêng.
function declarationServer(declarations: CaseDetail["declarations"] = {}) {
  let stored: CaseDetail = { ...fixture, declarations };
  const path = base + "/" + id;
  const requests = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === "/api/maps" || url === path + "/documents") return Response.json([]);
    if (url === path && options.method === "PATCH") {
      const input = JSON.parse(String(options.body)) as { revision: number; declarations?: DeclarationChanges };
      if (input.revision !== stored.revision) return new Response(null, { status: 409 });
      const next = { ...stored.declarations };
      for (const key of ["LAND_USER", "LAND_TYPE", "DECLARED_AREA_M2"] as const) {
        const change = input.declarations?.[key];
        if (change === null) delete next[key];
        else if (change !== undefined) next[key] = {
          value: change.value, sourceRegionId: change.sourceRegionId ?? null, documentId: null,
        };
      }
      stored = { ...stored, declarations: next, revision: stored.revision + 1 };
      return Response.json(stored);
    }
    if (url === path) return Response.json(stored);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  window.history.replaceState(null, "", "?case=" + id);
  return requests;
}

it("saves declarations with a normalized decimal area and restores them on reopening", async () => {
  const requests = declarationServer({ LAND_TYPE: { value: "Đất ở", sourceRegionId: null, documentId: null } });
  const page = mount();
  fireEvent.change(await screen.findByLabelText("Người sử dụng đất"), { target: { value: "Người kiểm thử" } });
  fireEvent.change(screen.getByLabelText("Diện tích khai báo (m²)"), { target: { value: "0123,450" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  const update = requests.mock.calls.find(([, options]) => options?.method === "PATCH");
  const body = JSON.parse(String(update?.[1]?.body));
  expect(body.revision).toBe(1);
  expect(body.declarations).toEqual({
    LAND_USER: { value: "Người kiểm thử" }, DECLARED_AREA_M2: { value: "123.45" },
  });
  page.unmount();
  mount();
  expect(await screen.findByDisplayValue("Người kiểm thử")).toBeTruthy();
  expect(screen.getByLabelText("Diện tích khai báo (m²)")).toHaveProperty("value", "123.45");
  expect(screen.getByLabelText("Loại đất khai báo")).toHaveProperty("value", "Đất ở");
});

it("blocks invalid area without sending a save request", async () => {
  const requests = declarationServer();
  mount();
  const area = await screen.findByLabelText("Diện tích khai báo (m²)");
  for (const value of ["0", "-10", "1e3", "abc"]) {
    fireEvent.change(area, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
    expect(screen.getByText("Diện tích khai báo phải là số lớn hơn 0, tính bằng m².")).toBeTruthy();
  }
  expect(requests.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
});

it("does not present old evidence as evidence for an edited declaration", async () => {
  const requests = declarationServer({ LAND_USER: {
    value: "Tên cũ", sourceRegionId: "41000000-0000-0000-0000-000000000001",
    documentId: "42000000-0000-0000-0000-000000000001",
  } });
  mount();
  const field = await screen.findByLabelText("Người sử dụng đất");
  const evidenceName = "Xem chứng cứ đã lưu: Người sử dụng đất";
  expect(screen.getByRole("button", { name: evidenceName })).toBeTruthy();
  fireEvent.change(field, { target: { value: "Tên mới" } });
  expect(screen.queryByRole("button", { name: evidenceName })).toBeNull();
  expect(screen.getByText(/Chứng cứ đã lưu thuộc giá trị trước khi sửa/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  expect(screen.getByText("Chọn và xác nhận lại chứng cứ cho Người sử dụng đất.")).toBeTruthy();
  expect(requests.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Hoàn tác sửa Người sử dụng đất" }));
  expect(field).toHaveProperty("value", "Tên cũ");
  expect(screen.getByRole("button", { name: evidenceName })).toBeTruthy();
});

it("sends explicit deletion without changing other declarations", async () => {
  const requests = declarationServer({
    LAND_USER: { value: "Người kiểm thử", sourceRegionId: null, documentId: null },
    LAND_TYPE: { value: "Đất ở", sourceRegionId: null, documentId: null },
  });
  const page = mount();
  await screen.findByDisplayValue("Người kiểm thử");
  fireEvent.click(screen.getByRole("button", { name: "Xóa Người sử dụng đất" }));
  expect(screen.getByText("Sẽ xóa khi lưu hồ sơ.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  const update = requests.mock.calls.find(([, options]) => options?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body)).declarations).toEqual({ LAND_USER: null });
  page.unmount();
  mount();
  expect(await screen.findByDisplayValue("Đất ở")).toBeTruthy();
  expect(screen.getByLabelText("Người sử dụng đất")).toHaveProperty("value", "");
});

const planningVersion = "00000000-0000-4000-8000-000000000041";
const inputId = "00000000-0000-4000-8000-000000000042";
const targetGeometry = { type: "Polygon", coordinates: [[[106, 20], [106.01, 20], [106, 20.01], [106, 20]]] } as const;
const storedCase: CaseDetail = {
  ...fixture,
  coordinates: {
    id: inputId, version: 1, datasetVersionId: "cad-version", srid: 32648, axisOrder: "EAST_NORTH",
    points: [[500000, 2310000], [500010, 2310000], [500000, 2310010]],
    geometry: { type: targetGeometry.type, coordinates: targetGeometry.coordinates.map(ring => ring.map(point => [...point])) },
  },
};

function planningServer(reply: (body: string, signal: AbortSignal | null | undefined) => Promise<Response> | Response) {
  const request = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url.endsWith("/documents")) return Response.json([]);
    if (url === "/api/maps") return Response.json([{
      code: "GENERAL_PLANNING", label: "Quy hoạch chung", defaultVersionId: planningVersion,
      publishedVersions: [{ id: planningVersion, versionNumber: 1, availability: "PUBLISHED_NO_DISPLAY",
        sourceRasters: [], hasAnalysisGeometry: true }],
    }]);
    if (url === base + "/" + id + "/planning-analysis") {
      expect(new Headers(options.headers).get("X-CSRF-TOKEN")).toBe("fixture-csrf");
      return reply(String(options.body), options.signal);
    }
    if (url === base + "/" + id) return Response.json(storedCase);
    return Response.json({ ...fixture, id: "01000000-0000-0000-0000-000000000007", title: "Hồ sơ thứ hai" });
  });
  vi.stubGlobal("fetch", request);
  return request;
}

it("analyzes the saved input and opens exactly the source feature without replacing the target", async () => {
  window.history.replaceState(null, "", "?case=" + id);
  const feature = { datasetVersionId: planningVersion, featureId: "evidence-feature" };
  planningServer(body => {
    expect(JSON.parse(body)).toEqual({
      revision: 1, inputId, versions: { GENERAL_PLANNING: planningVersion, ZONING_PLANNING: null, LAND_USE_PLANNING: null },
    });
    return Response.json({
      caseId: id, revision: 1, inputId,
      planningResults: {
        GENERAL_PLANNING: { status: "ANALYZED", items: [{
          id: "ODT", landUseCode: "ODT", intersectionAreaM2: 25, intersectionPercent: 25,
          sourceVersion: { id: planningVersion, label: "Nguồn tổng hợp" }, evidence: [{ kind: "MAP", position: feature }],
        }] },
        ZONING_PLANNING: { status: "ANALYZED", items: [] },
      },
      warnings: [], mapPositions: [{ ...feature, geometry: targetGeometry, cadSource: null }],
    });
  });
  mount();
  const planning = within(await screen.findByRole("region", { name: "Kết quả quy hoạch" }));
  expect(planning.getAllByText("Chưa phân tích")).toHaveLength(3);
  const controls = within(screen.getByRole("region", { name: "Phân tích quy hoạch hồ sơ" }));
  await controls.findByRole("option", { name: "Phiên bản 1" });
  fireEvent.click(controls.getByRole("button", { name: "Phân tích quy hoạch" }));
  expect(await planning.findByText("25 m²")).toBeTruthy();
  expect(planning.getByText("Chưa có khu quy hoạch để hiển thị.")).toBeTruthy();
  expect(planning.getAllByText("Chưa phân tích")).toHaveLength(1);
  fireEvent.click(planning.getByRole("button", { name: "Xem vị trí trên bản đồ" }));
  const map = screen.getByLabelText("Bản đồ thẩm định");
  expect(map.getAttribute("data-version")).toBe(planningVersion);
  expect(map.getAttribute("data-focus")).toBe("Polygon");
  expect(map.getAttribute("data-target")).toBe("Polygon");
});

it("discards a late planning response after the specialist switches case", async () => {
  window.history.replaceState(null, "", "?case=" + id);
  let finish: ((response: Response) => void) | undefined;
  let signal: AbortSignal | null | undefined;
  planningServer((_body, requestSignal) => {
    signal = requestSignal;
    return new Promise(resolve => { finish = resolve; });
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Phân tích quy hoạch" }));
  await vi.waitFor(() => expect(finish).toBeDefined());
  window.history.replaceState(null, "", "?case=01000000-0000-0000-0000-000000000007");
  fireEvent.popState(window);
  await screen.findByDisplayValue("Hồ sơ thứ hai");
  expect(signal?.aborted).toBe(true);
  await act(async () => finish?.(Response.json({
    caseId: id, revision: 1, inputId, planningResults: {
      GENERAL_PLANNING: { status: "ANALYZED", items: [] },
    }, warnings: [], mapPositions: [],
  })));
  expect(screen.queryByText("Chưa có khu quy hoạch để hiển thị.")).toBeNull();
  expect(screen.getAllByText("Chưa phân tích")).toHaveLength(3);
});
