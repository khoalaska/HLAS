// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppraisalWorkspace } from "./AppraisalWorkspace";
import type { CaseDetail } from "./appraisalApi";

vi.mock("../gis/MapCanvas", () => ({ MapCanvas: () => <div aria-label="Bản đồ thẩm định" /> }));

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
