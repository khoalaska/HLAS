// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppraisalWorkspace } from "./AppraisalWorkspace";
import { AppraisalIntake } from "./AppraisalIntake";
import { draftFromCase, intakeFieldValues, intakeSuggestions, prefillIntake } from "./appraisalWorkflow";
import type { WorkingPdf } from "../extraction/extractionApi";
import { MapSwipeHandle } from "../gis/CadPilotMap";
import type { CaseDetail, CaseForm, DeclarationChanges } from "./appraisalApi";

vi.mock("../gis/MapCanvas", () => ({
  hasConfiguredBasemap: () => false,
  MapCanvas: ({ version, targetGeometry, evidenceFocus }: {
    version?: { id: string } | null;
    targetGeometry?: { type: string } | null;
    evidenceFocus?: { type: string } | null;
  }) => <div aria-label="Bản đồ thẩm định" data-version={version?.id} data-target={targetGeometry?.type}
    data-focus={evidenceFocus?.type} />,
}));

vi.mock("../gis/CadPilotMap", async importOriginal => ({
  ...await importOriginal<typeof import("../gis/CadPilotMap")>(),
  CadPilotMap: ({ group, parcelVersionId, onParcelSelect, compareReference }: {
    group: string; parcelVersionId?: string; compareReference: boolean;
    onParcelSelect?: (feature: import("../gis/mapApi").MapFeature) => void;
  }) => <div aria-label="Bản đồ CAD" data-group={group}>
    {compareReference && <div role="slider" aria-label="Thanh phân cách bản gốc" aria-valuenow={50} />}
    {parcelVersionId && <button type="button" onClick={() => onParcelSelect?.({
      type: "Feature", id: "parcel-linked", geometry: { type: "Polygon", coordinates: [] },
      properties: { kind: "PARCEL", sheetNumber: "51", parcelNumber: "7" },
    })}>Chọn ranh kiểm thử</button>}
  </div>,
  LocalScanVectorMap: ({ sheet, onSelect }: {
    sheet: { label: string }; onSelect: (feature: import("../gis/mapApi").MapFeature) => void;
  }) => <div aria-label={"Vector " + sheet.label}>
    <button type="button" onClick={() => onSelect({ type: "Feature", id: "scan-parcel",
      geometry: { type: "Polygon", coordinates: [] }, properties: { kind: "SURVEY_PARCEL" } })}>Chọn thửa 1997</button>
  </div>,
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

it("quay lại phương thức tiếp nhận giữ dữ liệu và không tạo hồ sơ rỗng", async () => {
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/maps") return Response.json([]);
    if (url === "/api/map-library") return Response.json({ scans: [], sources: [] });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  render(<AppraisalWorkspace showWelcome notice="" busy={false} onLogout={vi.fn()} onSessionExpired={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Bỏ qua giới thiệu" }));
  fireEvent.click(await screen.findByRole("button", { name: "Tiếp nhận hồ sơ mới" }));
  fireEvent.click(screen.getByRole("button", { name: "Nhập thông tin trực tiếp" }));
  fireEvent.change(screen.getByLabelText("Tên hồ sơ"), { target: { value: "Hồ sơ nhập thủ công" } });
  fireEvent.click(screen.getByRole("button", { name: "Quay lại" }));
  fireEvent.click(screen.getByRole("button", { name: "Nhập thông tin trực tiếp" }));
  expect(screen.getByDisplayValue("Hồ sơ nhập thủ công")).toBeTruthy();
  expect(requests.mock.calls.some(([url]) => url.startsWith(base))).toBe(false);
});

it("tra cứu theo năm đang mở mà không cần chọn năm hoặc mở hồ sơ", async () => {
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/maps") return Response.json([]);
    if (url.startsWith("/api/map-library/vector/1997/search?")) return Response.json([]);
    if (url === "/api/map-library") return Response.json({ scans: [{ id: "a".repeat(64), label: "P3" }],
      sources: [{ group: "CADASTRAL_2014", extent: [400000, 2300000, 400200, 2300200], span: 200,
        gridWest: 400000, gridNorth: 2300200, maxZoom: 2, revision: "v1-" + "b".repeat(64) }] });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  mount();
  const picker = within(await screen.findByRole("region", { name: "Bản đồ nguồn" }));
  fireEvent.click(await picker.findByRole("button", { name: "Địa chính 1997" }));
  fireEvent.click(within(screen.getByRole("navigation", { name: "Tác vụ thẩm định chính" }))
    .getByRole("button", { name: "Tìm thửa" }));
  const form = within(screen.getByRole("dialog", { name: "Tìm thửa" }));
  expect(form.getByText("Địa chính 1997")).toBeTruthy();
  expect(form.queryByLabelText("Năm địa chính")).toBeNull();
  fireEvent.change(form.getByRole("searchbox", { name: "Tìm theo tên người sử dụng" }), { target: { value: "Tên kiểm thử" } });
  fireEvent.click(form.getByRole("button", { name: "Tra cứu" }));
  expect(await form.findByText("Chưa tìm thấy thửa có căn cứ trong nguồn này.")).toBeTruthy();
  expect(requests.mock.calls.some(([url]) => url.startsWith("/api/map-library/vector/1997/search?"))).toBe(true);
});

it("chỉ đổi đường phân cách khi dùng phím và giữ mốc ở giữa khi bật", async () => {
  const changed = vi.fn();
  const workspace = render(<section className="atlas-map">
    <MapSwipeHandle originalLabel="CAD gốc" onChange={changed} />
  </section>);
  const slider = workspace.getByRole("slider", { name: "Thanh phân cách bản gốc" });
  expect(slider.getAttribute("aria-valuenow")).toBe("50");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(52));
  fireEvent.keyDown(slider, { key: "End" });
  await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(100));
  expect(slider.getAttribute("aria-valuenow")).toBe("100");
});

function fakeServer() {
  let stored: CaseDetail | null = null;
  const requests = vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === "/api/maps" || url === base + "/" + id + "/documents") return Response.json([]);
    if (url.startsWith(base + "?")) return Response.json({ items: stored ? [stored] : [], nextCursor: null });
    if (url === base && options.method === "POST") {
      expect(new Headers(options.headers).get("X-CSRF-TOKEN")).toBe("fixture-csrf");
      const input = JSON.parse(String(options.body)) as CaseForm;
      stored = { ...fixture, title: input.title, parcelNumber: input.parcelNumber, intake: input.intake };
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
  fireEvent.click(await screen.findByRole("button", { name: "Danh sách hồ sơ" }));
  fireEvent.click(await screen.findByRole("button", { name: "Tạo hồ sơ" }));
  fireEvent.click(screen.getByRole("button", { name: "Nhập thông tin trực tiếp" }));
  fireEvent.change(screen.getByLabelText("Tên hồ sơ"), { target: { value: "Hồ sơ kiểm thử" } });
  fireEvent.change(screen.getByLabelText("Họ và tên người đăng ký"), { target: { value: "Người tổng hợp" } });
  fireEvent.change(screen.getByLabelText("Số tờ ghi trên giấy"), { target: { value: "210" } });
  fireEvent.change(screen.getByLabelText("Số thửa ghi trên giấy"), { target: { value: "50(1)" } });
  expect(screen.queryByRole("button", { name: "Thêm tờ/thửa 1997" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Lưu nháp" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Tiếp tục" }));
  expect(await screen.findByRole("heading", { name: "Kiểm tra tọa độ và xác định ranh" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Lưu nháp và mở bản đồ" }));
  expect(await screen.findByDisplayValue("Hồ sơ kiểm thử")).toBeTruthy();
  await screen.findByRole("heading", { name: "Hồ sơ đang thẩm định" });
  expect(new URLSearchParams(window.location.search).get("case")).toBe(id);

  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
  fireEvent.change(screen.getByLabelText("Nội dung thẩm định"), { target: { value: "Đã sửa qua API" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  expect(requests.mock.calls.some(([path, options]) => path === base + "/" + id && options?.method === "PATCH")).toBe(true);
  page.unmount();
  mount();
  expect(await screen.findByDisplayValue("Đã sửa qua API")).toBeTruthy();
  const create = requests.mock.calls.find(([path, options]) => path === base && options?.method === "POST");
  expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ sheetNumber: "210", parcelNumber: "50(1)" });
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
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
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
  await screen.findByRole("region", { name: "Thông tin đã xác nhận" });
  const find = within(screen.getByRole("navigation", { name: "Tác vụ thẩm định chính" })).getByRole("button", { name: "Tìm thửa" });
  fireEvent.click(find);
  const left = within(screen.getByRole("region", { name: "Dữ liệu địa chính" }));
  fireEvent.click(screen.getByRole("button", { name: "Nguồn bản đồ" }));
  const sources = within(screen.getByRole("region", { name: "Bản đồ nguồn" }));
  const current = await sources.findByRole("button", { name: "Địa chính 2014" });
  expect(current.getAttribute("aria-pressed")).toBe("true");
  const editCase = screen.getByRole("button", { name: "Hồ sơ đang thẩm định" });
  fireEvent.click(find);
  expect(screen.queryByRole("table", { name: "Đối chiếu số hiệu" })).toBeNull();

  fireEvent.change(left.getByLabelText("Số tờ"), { target: { value: "01" } });
  fireEvent.change(left.getByLabelText("Số thửa"), { target: { value: "037" } });
  fireEvent.click(left.getByRole("button", { name: "Tìm thửa" }));

  const parcelPanel = within(await screen.findByRole("complementary", { name: "Thông tin địa chính" }));
  await parcelPanel.findByText("Loại đất tra cứu");
  const comparison = within(parcelPanel.getByRole("table", { name: "Đối chiếu số hiệu" }));
  expect(comparison.getByText("Trùng số hiệu")).toBeTruthy();
  expect(comparison.getByText("Khác số hiệu")).toBeTruthy();
  fireEvent.click(editCase);
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
  const right = within(screen.getByRole("region", { name: "Chỉnh sửa hồ sơ" }));
  expect(right.getByLabelText("Số tờ hồ sơ")).toHaveProperty("value", "01");
  expect(right.getByLabelText("Số thửa hồ sơ")).toHaveProperty("value", "02");

  fireEvent.change(right.getByLabelText("Số thửa hồ sơ"), { target: { value: "" } });
  expect(comparison.getByText("Chưa có số hiệu khai báo")).toBeTruthy();
  fireEvent.change(right.getByLabelText("Số thửa hồ sơ"), { target: { value: "02" } });
  fireEvent.click(screen.getByRole("button", { name: "Nguồn bản đồ" }));
  fireEvent.click(sources.getByRole("button", { name: /Địa chính 1997/ }));
  fireEvent.click(find);
  expect(left.queryByText("Loại đất tra cứu")).toBeNull();
  expect(screen.queryByRole("table", { name: "Đối chiếu số hiệu" })).toBeNull();
  fireEvent.click(editCase);
  expect(right.getByLabelText("Số thửa hồ sơ")).toHaveProperty("value", "02");
  expect(right.getByLabelText("Ghi chú")).toHaveProperty("value", "Ghi chú khai báo");

  const edit = right.queryByRole("button", { name: "Chỉnh sửa" });
  if (edit) fireEvent.click(edit);
  fireEvent.click(right.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  const update = requests.mock.calls.find(([url, options]) => url === casePath && options?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({
    sheetNumber: "01", parcelNumber: "02", notes: "Ghi chú khai báo",
    selectedParcelVersionId: saved.selectedParcelVersionId, activeMapVersionId: otherVersion,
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
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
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
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
  expect(await screen.findByDisplayValue("Người kiểm thử")).toBeTruthy();
  expect(screen.getByLabelText("Diện tích khai báo (m²)")).toHaveProperty("value", "123.45");
  expect(screen.getByLabelText("Loại đất khai báo")).toHaveProperty("value", "Đất ở");
});

it("blocks invalid area without sending a save request", async () => {
  const requests = declarationServer();
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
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
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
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
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
  await screen.findByDisplayValue("Người kiểm thử");
  fireEvent.click(screen.getByRole("button", { name: "Xóa Người sử dụng đất" }));
  expect(screen.getByText("Sẽ xóa khi lưu hồ sơ.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ" }));
  await screen.findByText("Đã lưu hồ sơ.");
  const update = requests.mock.calls.find(([, options]) => options?.method === "PATCH");
  expect(JSON.parse(String(update?.[1]?.body)).declarations).toEqual({ LAND_USER: null });
  page.unmount();
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Chỉnh sửa" }));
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
        sourceRasters: [], srid: 32648, hasAnalysisGeometry: true }],
    }]);
    if (url.endsWith("/spatial-analysis")) return Response.json({ snapshot: null, changedSources: [] });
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
  const requests = planningServer(body => {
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
  await screen.findByRole("heading", { name: "Hồ sơ đang thẩm định" });
  expect(screen.getByRole("button", { name: "Đối chiếu bản gốc" }).hasAttribute("disabled")).toBe(true);
  expect(screen.queryByRole("slider", { name: "Thanh phân cách bản gốc" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Kết quả thẩm định" })).toBeNull();
  const results = within(screen.getByRole("complementary", { name: "Thông tin địa chính" }));
  fireEvent.click(results.getByText("Đối chiếu và quy hoạch"));
  const planning = within(await results.findByRole("region", { name: "Kết quả quy hoạch" }));
  expect(await planning.findByText("25 m²")).toBeTruthy();
  expect(requests.mock.calls.filter(([url]) => url.endsWith("/planning-analysis"))).toHaveLength(1);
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
  await screen.findByRole("heading", { name: "Hồ sơ đang thẩm định" });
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
  expect(screen.queryByRole("button", { name: "Kết quả thẩm định" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Kết quả quy hoạch" })).toBeNull();
});


it("opens the map before any case, validates coordinates, finds a parcel and never saves implicitly", async () => {
  const selectedVersion = "atlas-version";
  const synthetic = { type: "Polygon", coordinates: [[[105, 20], [105.01, 20], [105, 20.01], [105, 20]]] };
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/auth/csrf") return Response.json({ token: "fixture-csrf" });
    if (url === "/api/maps") return Response.json([{
      code: "CADASTRAL_2014", label: "Địa chính 2014", defaultVersionId: selectedVersion,
      publishedVersions: [{ id: selectedVersion, versionNumber: 1, availability: "PUBLISHED_NO_DISPLAY",
        sourceRasters: [], srid: 4326, sourceCrs: "EPSG:4326", crsKind: "GEOGRAPHIC" }],
    }]);
    if (url === "/api/geometries/validate") {
      const input = JSON.parse(String(options?.body)) as { points: number[][] };
      return input.points[0][1] < 90 ? Response.json({ valid: true, reasonCode: null, geometry: synthetic })
        : Response.json({ valid: false, reasonCode: "COORDINATES_OUTSIDE_CRS", geometry: null }, { status: 422 });
    }
    if (url.includes("/parcels?")) return Response.json({
      id: "fixture-parcel", sheetNumber: "51", parcelNumber: "17",
      geometryStatus: "NOT_DIGITIZED", geometry: null, computedAreaM2: null,
    });
    if (url.endsWith("/attributes")) return Response.json({ attributes: [], computedAreaM2: null });
    if (url.endsWith("/scans")) return Response.json([]);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  mount();
  const map = screen.getByLabelText("Bản đồ thẩm định");
  const commands = within(screen.getByRole("navigation", { name: "Tác vụ thẩm định chính" }));
  expect(screen.queryByRole("complementary", { name: "Hồ sơ đang thẩm định" })).toBeNull();

  const identify = commands.getByRole("button", { name: "Xác định thửa" });
  identify.focus();
  fireEvent.click(identify);
  const identifyDialog = screen.getByRole("dialog", { name: "Xác định thửa" });
  fireEvent.click(within(identifyDialog).getByRole("button", { name: "Quét PDF" }));
  expect(within(screen.getByRole("complementary", { name: "Hồ sơ đang thẩm định" }))
    .getByLabelText("Kéo thả PDF hoặc chọn tệp từ máy")).toHaveProperty("multiple", true);
  expect(screen.queryByText(/Đã tải lên/)).toBeNull();

  fireEvent.click(identify);
  const editor = within(screen.getByRole("region", { name: "Nhập tọa độ thửa" }));
  await editor.findByText("CRS EPSG:4326");
  expect(editor.queryByLabelText("CRS theo tài liệu")).toBeNull();
  expect(editor.queryByLabelText("Thứ tự hai cột")).toBeNull();
  fireEvent.change(editor.getByLabelText("Danh sách điểm góc"), { target: { value: "105 20\n105.01 20\n105 20.01" } });
  fireEvent.click(editor.getByRole("button", { name: "Dựng thửa" }));
  await vi.waitFor(() => expect(map.getAttribute("data-target")).toBe("Polygon"));
  expect(document.activeElement).toBe(identify);
  expect(screen.queryByRole("dialog", { name: "Xác định thửa" })).toBeNull();

  fireEvent.click(commands.getByRole("button", { name: "Tìm thửa" }));
  const lookup = within(screen.getByRole("region", { name: "Dữ liệu địa chính" }));
  fireEvent.change(lookup.getByLabelText("Số tờ"), { target: { value: "51" } });
  fireEvent.change(lookup.getByLabelText("Số thửa"), { target: { value: "17" } });
  fireEvent.click(lookup.getByRole("button", { name: "Tìm thửa" }));
  const parcelInfo = await screen.findByRole("complementary", { name: "Thông tin địa chính" });
  expect(await within(parcelInfo).findByText("Tờ 51 · Thửa 17")).toBeTruthy();
  expect(map.getAttribute("data-target")).toBe("Polygon");
  expect(requests.mock.calls.some(([url]) => url.startsWith(base))).toBe(false);
});

it("mở địa chính 2014 và đổi nguồn bằng thumbnail thu gọn trước khi xác định thửa", async () => {
  const sources = ["CADASTRAL_2014", "GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING"].map(group => ({
    group, extent: [400000, 2300000, 400200, 2300200], span: 200, gridWest: 400000, gridNorth: 2300200,
    maxZoom: 2, revision: "v1-" + "a".repeat(64),
  }));
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/map-library") return Response.json({ scans: [], sources });
    return Response.json([]);
  });
  vi.stubGlobal("fetch", requests);
  mount();
  const map = await screen.findByLabelText("Bản đồ CAD");
  expect(map.getAttribute("data-group")).toBe("CADASTRAL_2014");
  const layerPanel = screen.getByRole("region", { name: "Bản đồ nguồn" });
  expect(layerPanel.getAttribute("data-open")).toBe("false");
  fireEvent.click(within(layerPanel).getByRole("button", { name: "Quy hoạch phân khu" }));
  expect(map.getAttribute("data-group")).toBe("ZONING_PLANNING");
  fireEvent.click(screen.getByRole("button", { name: "Xác định thửa" }));
  const dialog = within(screen.getByRole("dialog", { name: "Xác định thửa" }));
  expect(dialog.queryByLabelText("Thứ tự hai cột")).toBeNull();
  fireEvent.change(dialog.getByLabelText("Danh sách điểm CAD"), {
    target: { value: "400001,2300001\n400009\t2300001\n400001 2300009" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "Dựng thửa" }));
  expect(screen.queryByRole("dialog", { name: "Xác định thửa" })).toBeNull();
  expect(requests.mock.calls.some(([url]) => url.includes("planning-analysis"))).toBe(false);
});

it("chọn tờ 1997 chỉ có bản quét ngay tại Atlas và giữ thông tin hồ sơ", async () => {
  const pilotId = "c".repeat(64);
  const scanId = "d".repeat(64);
  const registerId = "e".repeat(64);
  const registerPath = "/api/map-library/survey/sources/" + registerId + "?page=28";
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/map-library") return Response.json({
      scans: [{ id: pilotId, label: "P3" }, { id: scanId, label: "Tờ khác" }],
      sources: [{ group: "CADASTRAL_2014", extent: [400000, 2300000, 400200, 2300200],
        span: 200, gridWest: 400000, gridNorth: 2300200, maxZoom: 2, revision: "v1-" + "a".repeat(64) }],
    });
    if (url === "/api/map-library/vector/1997") return Response.json([
      { year: 1997, mapId: pilotId, label: "P3 · Rà soát", extent: [0, -100, 100, 0],
        source: pilotId, reviewPilot: true, report: { corroborated: 0 } },
    ]);
    if (url === "/api/map-library/vector/1997/" + pilotId + "/parcels/scan-parcel") return Response.json({
      id: "scan-parcel", year: 1997, sheet: "P3", parcel: "4", geometryStatus: "CANDIDATE",
      scan: { id: pilotId, page: 1, width: 200, height: 200, bbox: [0.12, 0.2, 0.17, 0.22] },
      fields: [{ code: "REGISTER_CURRENT_AREA_M2", label: "Diện tích ghi trong sổ 1997", unit: "m²",
        value: "125", source: registerId, page: 28, printedPage: 36, bbox: [0.1, 0.2, 0.8, 0.225] }],
    });
    if (url === base + "/" + id) return Response.json(fixture);
    if (url === registerPath || url.startsWith("/api/map-library/scans/")) return new Response(null, { status: 404 });
    return Response.json([]);
  });
  vi.stubGlobal("fetch", requests);
  window.history.replaceState(null, "", "/?case=" + id);
  mount();
  const picker = await screen.findByRole("region", { name: "Bản đồ nguồn" });
  fireEvent.click(await within(picker).findByRole("button", { name: "Địa chính 1997" }));
  expect(await screen.findByLabelText("Vector P3 · Rà soát")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Các tờ địa chính 1997" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Chọn thửa 1997" }));
  const parcel = within(await screen.findByRole("complementary", { name: "Thông tin địa chính" }));
  expect(await parcel.findByText("Tờ P3 · Thửa 4")).toBeTruthy();
  expect(parcel.getByText("Người quản lý đất")).toBeTruthy();
  expect(parcel.getByText("Chưa đối chiếu")).toBeTruthy();
  const evidence = within(await screen.findByRole("dialog", { name: "Trình xem chứng cứ" }));
  expect(evidence.getByText("Trang PDF 28 · Trang giấy 36")).toBeTruthy();
  await vi.waitFor(() => expect(requests.mock.calls.some(([url]) => url === registerPath)).toBe(true));
  fireEvent.click(evidence.getByRole("button", { name: "Đóng chứng cứ" }));
  fireEvent.click(parcel.getByRole("button", { name: "Mở bản quét gốc" }));
  const scan = within(await screen.findByRole("dialog", { name: "Trình xem chứng cứ" }));
  expect(scan.getByText("Bản quét tờ P3 · Trang 1")).toBeTruthy();
  fireEvent.click(scan.getByRole("button", { name: "Đóng chứng cứ" }));
  fireEvent.click(screen.getByRole("button", { name: "Tất cả tờ 1997" }));
  fireEvent.click(screen.getByRole("button", { name: "Mở tờ Tờ khác" }));
  expect(screen.getByRole("region", { name: "Bản quét tờ Tờ khác" })).toBeTruthy();
  expect(screen.queryByLabelText("Vector P3 · Rà soát")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Tất cả tờ 1997" }));
  fireEvent.click(screen.getByRole("button", { name: "Mở tờ P3" }));
  expect(await screen.findByLabelText("Vector P3 · Rà soát")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Các tờ địa chính 1997" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Hồ sơ đang thẩm định" }));
  expect((screen.getByLabelText("Nội dung thẩm định") as HTMLInputElement).value).toBe(fixture.title);
  expect(window.location.search).toContain(id);
  fireEvent.click(within(picker).getByRole("button", { name: "Địa chính 2014" }));
  const compare = screen.getByRole("button", { name: "Đối chiếu bản gốc" });
  fireEvent.click(compare);
  expect(compare.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("slider", { name: "Thanh phân cách bản gốc" })).toBeTruthy();
  expect(screen.getByRole("complementary", { name: "Hồ sơ đang thẩm định" })).toBeTruthy();
  fireEvent.click(compare);
  expect(screen.queryByRole("slider", { name: "Thanh phân cách bản gốc" })).toBeNull();
});

it("đọc thuộc tính theo phiên bản ngay khi chọn thửa từ CAD và giữ đường dẫn chứng cứ", async () => {
  const versionId = "cad-verified-version";
  const lookupPath = "/api/map-versions/" + versionId + "/parcels/parcel-linked/attributes";
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/map-library") return Response.json({ scans: [], sources: [{
      group: "CADASTRAL_2014", extent: [400000, 2300000, 400200, 2300200], span: 200,
      gridWest: 400000, gridNorth: 2300200, maxZoom: 2, revision: "v1-" + "a".repeat(64),
    }] });
    if (url === "/api/maps") return Response.json([{
      code: "CADASTRAL_2014", label: "Địa chính 2014", defaultVersionId: versionId,
      publishedVersions: [{ id: versionId, srid: 32648, crsKind: "PROJECTED", hasAnalysisGeometry: true, sourceRasters: [] }],
    }]);
    if (url === lookupPath) return Response.json({
      computedAreaM2: null, cadBoundary: { originalName: "Nguồn thử.dxf", locator: { entity_handles: ["A1"] } },
      attributes: [{ id: "usage", code: "REGISTER_CURRENT_LAND_TYPE", label: "Loại đất ghi trong sổ", state: "VERIFIED",
        value: "ODT", evidence: [{ id: "excel-link", relationType: "SUPPORTS" }] }],
    });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", requests);
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Chọn ranh kiểm thử" }));
  const discovery = within(await screen.findByRole("complementary", { name: "Thông tin địa chính" }));
  expect(await discovery.findByText("ODT")).toBeTruthy();
  expect(discovery.getByText("Tờ 51 · Thửa 7")).toBeTruthy();
  fireEvent.click(discovery.getByRole("button", { name: "Thu gọn thông tin địa chính" }));
  expect(screen.queryByRole("complementary", { name: "Thông tin địa chính" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Địa chính" }));
  expect(await discovery.findByText("ODT")).toBeTruthy();
  expect(requests.mock.calls.filter(([url]) => url === lookupPath)).toHaveLength(1);
  expect(screen.queryByRole("dialog", { name: "Trình xem chứng cứ" })).toBeNull();
  fireEvent.click(discovery.getByRole("button", { name: "Mở chứng cứ 1" }));
  expect(await screen.findByRole("dialog", { name: "Trình xem chứng cứ" })).toBeTruthy();
  await vi.waitFor(() => expect(requests.mock.calls.some(([url]) => url === "/api/evidence/excel-link")).toBe(true));
  expect(requests.mock.calls.some(([url]) => url.startsWith(base))).toBe(false);
});

it("giữ một phiên khi tải PDF nhiều đợt và gửi revision mới nhất", async () => {
  const document = { id: "document-1", name: "Mot.pdf", pageCount: 2, completedPages: 2, batches: [] };
  const second = { id: "document-2", name: "Hai.pdf", pageCount: 1, completedPages: 1, batches: [] };
  const session = (revision: number, documents: typeof document[]) => ({
    id: "working-1", revision, expiresAt: "2099-01-01T00:00:00Z", documents,
  });
  const uploads: string[] = [];
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/maps") return Response.json([]);
    if (url === "/api/auth/csrf") return Response.json({ token: "csrf" });
    if (url === "/api/appraisal/working-sessions") return Response.json(session(1, []));
    if (url.endsWith("/working-1/documents") && options?.body instanceof FormData) {
      const revision = String(options.body.get("revision"));
      uploads.push(revision);
      return revision === "1"
        ? Response.json({ session: session(2, [document]), documentId: document.id, duplicate: false })
        : Response.json({ session: session(3, [document, second]), documentId: second.id, duplicate: false });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  mount();

  fireEvent.click(screen.getByRole("button", { name: "Xác định thửa" }));
  fireEvent.click(screen.getByRole("button", { name: "Quét PDF" }));
  const input = screen.getByLabelText("Kéo thả PDF hoặc chọn tệp từ máy");
  fireEvent.change(input, { target: { files: [new File(["one"], "Mot.pdf")] } });
  await screen.findByText("Mot.pdf · 2/2 trang");
  fireEvent.change(input, { target: { files: [new File(["two"], "Hai.pdf")] } });
  await screen.findByText("Hai.pdf · 1/1 trang");

  expect(screen.getByText("Mot.pdf · 2/2 trang")).toBeTruthy();
  expect(uploads).toEqual(["1", "2"]);
  expect(fetchMock.mock.calls.filter(([url]) => url === "/api/appraisal/working-sessions")).toHaveLength(1);
});

it("prefills equivalent addresses and leaves parcel identifiers and ambiguous values for review", () => {
  const firstAddress = "Khu phố Hà An 5, phường Hà An, thành phố Quảng Ninh";
  const secondAddress = "Khu phố Hà An 5, phường Hà An, TP. Quảng Ninh";
  function document(id: string, address: string, parcelField: "SHEET_NUMBER" | "PARCEL_NUMBER"): WorkingPdf {
    function finding(field: "APPLICANT_ADDRESS" | "LAND_USER" | "SHEET_NUMBER" | "PARCEL_NUMBER", value: string) {
      return { field, status: "PROPOSED" as const, candidates: [{
        originalValue: value, normalizedValue: value, page: 1, documentId: id,
        evidence: { method: "OCR" as const, excerpt: value, locatorType: "PDF_REGION" as const,
          locator: { v: 1 as const, page: 1 } },
      }] };
    }
    return { id, name: id + ".pdf", pageCount: 1, completedPages: 1, batches: [{
      documentId: id, revision: 1, pageCount: 1, coordinateTables: [],
      fields: [finding("APPLICANT_ADDRESS", address), finding("LAND_USER", id), finding(parcelField, "42")],
    }] };
  }
  const proposals = intakeSuggestions([
    document("first", firstAddress, "SHEET_NUMBER"), document("second", secondAddress, "PARCEL_NUMBER"),
  ]);
  const next = prefillIntake(draftFromCase(fixture), proposals);
  expect(next.draft.applicantAddress).toBe(firstAddress);
  expect(next.draft.landUser).toBe("");
  expect(next.draft.parcels1997).toEqual([]);
  expect(next.draft.parcels2014).toEqual([]);
  expect(next.reviews.map(review => review.field)).toEqual(["APPLICANT_ADDRESS", "APPLICANT_ADDRESS"]);
});

it("shows one red conflict control per field and lists each competing value once", () => {
  const source = (value: string, page: number) => ({
    review: { documentId: "fixture", batch: 0, item: page, field: "SHEET_NUMBER" as const, value },
    documentName: "fixture.pdf", page, originalValue: value, value,
  });
  const suggestions = [source("210", 1), source("210", 4), source("210", 7), source("211", 8)];
  const select = vi.fn();
  expect(intakeFieldValues("SHEET_NUMBER", suggestions)).toHaveLength(2);
  render(<AppraisalIntake draft={draftFromCase(fixture)} pending={false} error="" suggestions={suggestions} reviews={[]}
    onDraft={vi.fn()} onBack={vi.fn()} onSave={vi.fn()} onEvidence={vi.fn()} onSelect={select} />);
  const disclosure = screen.getByLabelText("Mâu thuẫn Số tờ ghi trên giấy");
  const group = disclosure.closest("details")!;
  expect(group.open).toBe(false);
  fireEvent.click(disclosure);
  expect(within(group).getAllByRole("button", { name: /^210/ })).toHaveLength(1);
  expect(within(group).getAllByRole("button", { name: /^211/ })).toHaveLength(1);
  fireEvent.click(within(group).getAllByRole("button", { name: "Chọn" })[1]);
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ field: "SHEET_NUMBER", value: "211" }));
});
