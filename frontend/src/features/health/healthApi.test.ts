import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkHealth } from "./healthApi";

const fetchMock = vi.fn<typeof fetch>();
const healthyReport = { backend: "UP", database: "UP", postgis: "UP" };
const databaseUnavailableReport = { backend: "UP", database: "DOWN", postgis: "NOT_CHECKED" };
const postgisUnavailableReport = { backend: "UP", database: "UP", postgis: "DOWN" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkHealth", () => {
  it("gọi đúng API và trả báo cáo hoạt động cho HTTP 200", async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, healthyReport));

    const result = await checkHealth(controller.signal);

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/health", {
      signal: controller.signal,
      cache: "no-store",
    });
    expect(result).toEqual({ kind: "healthy", report: healthyReport });
  });

  it.each([
    { component: "PostgreSQL", report: databaseUnavailableReport },
    { component: "PostGIS", report: postgisUnavailableReport },
  ])("giữ báo cáo HTTP 503 khi $component không hoạt động", async ({ report }) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(503, report));

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "degraded", report });
  });

  it("báo không nhận được phản hồi khi fetch gặp lỗi mạng", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "unreachable" });
  });

  it("báo không nhận được phản hồi khi Vite trả HTTP 502", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 502 }));

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "unreachable" });
  });

  it("từ chối nội dung JSON không đọc được", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{", { status: 200 }));

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "invalid-response" });
  });

  it.each([
    { name: "thiếu trạng thái PostGIS", status: 200, body: { backend: "UP", database: "UP" } },
    { name: "kiểu dữ liệu sai", status: 200, body: { ...healthyReport, database: true } },
    { name: "giá trị trạng thái lạ", status: 200, body: { ...healthyReport, postgis: "UNKNOWN" } },
    { name: "PostGIS UP khi PostgreSQL DOWN", status: 503, body: { ...healthyReport, database: "DOWN" } },
    { name: "HTTP 200 khi PostGIS DOWN", status: 200, body: postgisUnavailableReport },
    { name: "HTTP 503 khi cả ba thành phần UP", status: 503, body: healthyReport },
    { name: "HTTP 500 ngoài hợp đồng", status: 500, body: healthyReport },
  ])("từ chối phản hồi $name", async ({ status, body }) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(status, body));

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "invalid-response" });
  });

  it("báo không nhận được phản hồi nếu kết nối mất trong lúc đọc nội dung", async () => {
    const response = jsonResponse(200, healthyReport);
    vi.spyOn(response, "json").mockRejectedValueOnce(new TypeError("Connection closed"));
    fetchMock.mockResolvedValueOnce(response);

    const result = await checkHealth(new AbortController().signal);

    expect(result).toEqual({ kind: "unreachable" });
  });
});
