// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
