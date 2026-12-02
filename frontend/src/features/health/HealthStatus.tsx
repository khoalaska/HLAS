import { useCallback, useEffect, useRef, useState } from "react";
import { checkHealth } from "./healthApi";
import type { HealthCheckResult } from "./healthApi";

const HEALTH_CHECK_TIMEOUT_MS = 10_000;

type HealthState = { kind: "loading" } | HealthCheckResult;

type PendingCheck = {
  controller: AbortController;
  timeoutId: number;
};

const summaryByState: Record<HealthState["kind"], string> = {
  loading: "Đang kiểm tra",
  healthy: "Hệ thống hoạt động",
  degraded: "Một thành phần chưa sẵn sàng",
  unreachable: "Không nhận được phản hồi từ Backend",
  "invalid-response": "Phản hồi API không hợp lệ",
};

const componentStatusLabels = {
  UP: "Hoạt động",
  DOWN: "Không hoạt động",
  NOT_CHECKED: "Chưa kiểm tra",
};

export function HealthStatus() {
  const [state, setState] = useState<HealthState>({ kind: "loading" });
  const pendingCheck = useRef<PendingCheck | null>(null);

  const runCheck = useCallback(async () => {
    // Khóa ngay khi bắt đầu để các lần bấm nhanh không tạo thêm yêu cầu.
    if (pendingCheck.current !== null) {
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
      if (pendingCheck.current?.controller === controller) {
        pendingCheck.current = null;
        controller.abort();
        setState({ kind: "unreachable" });
      }
    }, HEALTH_CHECK_TIMEOUT_MS);

    pendingCheck.current = { controller, timeoutId };
    setState({ kind: "loading" });

    const result = await checkHealth(controller.signal);
    window.clearTimeout(timeoutId);

    // Kết quả cũ không được cập nhật màn hình sau khi đã hủy yêu cầu.
    if (pendingCheck.current?.controller === controller) {
      pendingCheck.current = null;
      setState(result);
    }
  }, []);

  useEffect(() => {
    void runCheck();

    return () => {
      const activeCheck = pendingCheck.current;
      if (activeCheck !== null) {
        pendingCheck.current = null;
        window.clearTimeout(activeCheck.timeoutId);
        activeCheck.controller.abort();
      }
    };
  }, [runCheck]);

  const checking = state.kind === "loading";
  const unconfirmedStatus = checking ? "Đang kiểm tra" : "Chưa xác minh";
  const report = state.kind === "healthy" || state.kind === "degraded" ? state.report : undefined;

  return (
    <section className="health-panel" aria-labelledby="health-title">
      <h2 id="health-title">Trạng thái hệ thống</h2>
      <div role="status" aria-atomic="true">
        <p className="health-summary" data-state={state.kind}>
          {summaryByState[state.kind]}
        </p>
        <dl className="health-status-list">
          <div>
            <dt>Backend</dt>
            <dd data-status={report?.backend}>
              {report ? componentStatusLabels[report.backend] : unconfirmedStatus}
            </dd>
          </div>
          <div>
            <dt>PostgreSQL</dt>
            <dd data-status={report?.database}>
              {report ? componentStatusLabels[report.database] : unconfirmedStatus}
            </dd>
          </div>
          <div>
            <dt>PostGIS</dt>
            <dd data-status={report?.postgis}>
              {report ? componentStatusLabels[report.postgis] : unconfirmedStatus}
            </dd>
          </div>
        </dl>
      </div>
      <button
        className="health-retry"
        type="button"
        disabled={checking}
        onClick={() => void runCheck()}
      >
        Kiểm tra lại kết nối
      </button>
    </section>
  );
}
