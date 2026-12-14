// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HealthStatus } from "./HealthStatus";

const fetchMock = vi.fn<typeof fetch>();
const healthyReport = { backend: "UP", database: "UP", postgis: "UP" };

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
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("HealthStatus", () => {
  it.each([
    {
      status: 200,
      report: healthyReport,
      summary: "Hệ thống hoạt động",
      labels: ["Hoạt động", "Hoạt động", "Hoạt động"],
    },
    {
      status: 503,
      report: { backend: "UP", database: "DOWN", postgis: "NOT_CHECKED" },
      summary: "Một thành phần chưa sẵn sàng",
      labels: ["Hoạt động", "Không hoạt động", "Chưa kiểm tra"],
    },
    {
      status: 503,
      report: { backend: "UP", database: "UP", postgis: "DOWN" },
      summary: "Một thành phần chưa sẵn sàng",
      labels: ["Hoạt động", "Hoạt động", "Không hoạt động"],
    },
  ])("hiển thị HTTP $status với trạng thái $report", async ({ status, report, summary, labels }) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(status, report));
    render(<HealthStatus />);

    await screen.findByText(summary);
    const statusRegion = within(screen.getByRole("status"));
    const componentLabels = statusRegion.getAllByRole("definition").map((item) => item.textContent);

    expect(componentLabels).toEqual(labels);
  });

  it("để cả ba trạng thái chưa xác minh khi Backend không trả lời", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 502 }));
    render(<HealthStatus />);

    await screen.findByText("Không nhận được phản hồi từ Backend");

    expect(screen.getAllByText("Chưa xác minh")).toHaveLength(3);
  });

  it("hiển thị lỗi phản hồi khi thiếu dữ liệu", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { backend: "UP" }));
    render(<HealthStatus />);

    await screen.findByText("Phản hồi API không hợp lệ");

    expect(screen.getAllByText("Chưa xác minh")).toHaveLength(3);
  });

  it("ẩn kết quả cũ và chỉ gửi một yêu cầu khi bấm kiểm tra lại liên tiếp", async () => {
    let finishRequest = (response: Response): void => {
      throw new Error(`Chưa có yêu cầu đang chờ cho phản hồi HTTP ${response.status}.`);
    };
    const pendingResponse = new Promise<Response>((resolve) => {
      finishRequest = resolve;
    });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, healthyReport))
      .mockReturnValueOnce(pendingResponse);
    render(<HealthStatus />);

    const button = screen.getByRole("button", { name: "Kiểm tra lại kết nối" });
    expect(button).toHaveProperty("disabled", true);
    await screen.findByText("Hệ thống hoạt động");

    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Hệ thống hoạt động")).toBeNull();
    expect(screen.getAllByText("Đang kiểm tra")).toHaveLength(4);
    expect(button).toHaveProperty("disabled", true);

    await act(async () => {
      finishRequest(jsonResponse(200, healthyReport));
    });

    expect(screen.getByText("Hệ thống hoạt động")).toBeTruthy();
    expect(button).toHaveProperty("disabled", false);
  });

  it("cho phép thử lại sau khi nội dung quá hạn và bỏ qua phản hồi cũ", async () => {
    vi.useFakeTimers();

    let finishBody = (body: unknown): void => {
      throw new Error(`Chưa có nội dung đang chờ cho kiểu ${typeof body}.`);
    };
    const pendingBody = new Promise<unknown>((resolve) => {
      finishBody = resolve;
    });
    const response = jsonResponse(200, healthyReport);
    const readBody = vi.spyOn(response, "json").mockReturnValueOnce(pendingBody);
    fetchMock
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(jsonResponse(200, healthyReport));

    await act(async () => {
      render(<HealthStatus />);
    });
    expect(readBody).toHaveBeenCalledTimes(1);
    const firstSignal = fetchMock.mock.calls[0]?.[1]?.signal;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(firstSignal?.aborted).toBe(true);
    expect(screen.getByText("Không nhận được phản hồi từ Backend")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Kiểm tra lại kết nối" });
    expect(button).toHaveProperty("disabled", false);

    await act(async () => {
      fireEvent.click(button);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Hệ thống hoạt động")).toBeTruthy();

    await act(async () => {
      finishBody({ backend: "UP" });
    });
    expect(screen.getByText("Hệ thống hoạt động")).toBeTruthy();
  });

  it("hủy yêu cầu đang chờ và xóa đúng bộ hẹn giờ khi unmount", () => {
    vi.useFakeTimers();

    const setTimeoutMock = vi.spyOn(window, "setTimeout");
    const clearTimeoutMock = vi.spyOn(window, "clearTimeout");

    try {
      const pendingResponse = new Promise<Response>(() => undefined);
      fetchMock.mockReturnValueOnce(pendingResponse);

      const { unmount } = render(<HealthStatus />);

      const signal = fetchMock.mock.calls[0]?.[1]?.signal;
      const timerCallIndex = setTimeoutMock.mock.calls.findIndex(([, delay]) => delay === 10_000);
      const timerId = setTimeoutMock.mock.results[timerCallIndex]?.value;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);
      expect(timerId).toBeDefined();
      expect(clearTimeoutMock).not.toHaveBeenCalledWith(timerId);

      unmount();

      expect(signal?.aborted).toBe(true);
      expect(clearTimeoutMock).toHaveBeenCalledWith(timerId);
    } finally {
      setTimeoutMock.mockRestore();
      clearTimeoutMock.mockRestore();
    }
  });

  it("giữ kết quả mới khi Strict Mode hủy yêu cầu đầu và yêu cầu đó trả lời muộn", async () => {
    let finishFirstRequest = (response: Response): void => {
      throw new Error(`Chưa có yêu cầu đầu tiên cho phản hồi HTTP ${response.status}.`);
    };
    const pendingFirstResponse = new Promise<Response>((resolve) => {
      finishFirstRequest = resolve;
    });
    fetchMock
      .mockReturnValueOnce(pendingFirstResponse)
      .mockResolvedValueOnce(jsonResponse(200, healthyReport));

    render(
      <StrictMode>
        <HealthStatus />
      </StrictMode>,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSignal = fetchMock.mock.calls[0]?.[1]?.signal;
    const secondSignal = fetchMock.mock.calls[1]?.[1]?.signal;
    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal?.aborted).toBe(false);
    await screen.findByText("Hệ thống hoạt động");

    const lateResponse = jsonResponse(503, { backend: "UP", database: "UP", postgis: "DOWN" });
    const readLateResponse = vi.spyOn(lateResponse, "json");
    await act(async () => {
      finishFirstRequest(lateResponse);
    });

    expect(readLateResponse).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Hệ thống hoạt động")).toBeTruthy();
    expect(screen.queryByText("Một thành phần chưa sẵn sàng")).toBeNull();
    expect(within(screen.getByRole("status")).getAllByText("Hoạt động")).toHaveLength(3);
  });
});
