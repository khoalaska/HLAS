type HealthReport = {
  backend: "UP";
  database: "UP" | "DOWN";
  postgis: "UP" | "DOWN" | "NOT_CHECKED";
};

export type HealthCheckResult =
  | { kind: "healthy"; report: HealthReport }
  | { kind: "degraded"; report: HealthReport }
  | { kind: "unreachable" }
  | { kind: "invalid-response" };

export async function checkHealth(signal: AbortSignal): Promise<HealthCheckResult> {
  let response: Response;

  try {
    response = await fetch("/api/health", { signal, cache: "no-store" });
  } catch {
    return { kind: "unreachable" };
  }

  // Vite trả 502 khi không chuyển tiếp được yêu cầu sang Backend.
  if (response.status === 502) {
    return { kind: "unreachable" };
  }

  if (response.status !== 200 && response.status !== 503) {
    return { kind: "invalid-response" };
  }

  let body: unknown;

  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { kind: "invalid-response" };
    }
    return { kind: "unreachable" };
  }

  if (!isHealthReport(body)) {
    return { kind: "invalid-response" };
  }

  if (response.status === 200 && body.database === "UP" && body.postgis === "UP") {
    return { kind: "healthy", report: body };
  }

  // Với 503, kết quả PostGIS phụ thuộc vào việc PostgreSQL có trả lời hay không.
  const databaseUnavailable = body.database === "DOWN" && body.postgis === "NOT_CHECKED";
  const postgisUnavailable = body.database === "UP" && body.postgis === "DOWN";

  if (response.status === 503 && (databaseUnavailable || postgisUnavailable)) {
    return { kind: "degraded", report: body };
  }

  return { kind: "invalid-response" };
}

function isHealthReport(value: unknown): value is HealthReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  if (!("backend" in value) || !("database" in value) || !("postgis" in value)) {
    return false;
  }

  return (
    value.backend === "UP" &&
    (value.database === "UP" || value.database === "DOWN") &&
    (value.postgis === "UP" || value.postgis === "DOWN" || value.postgis === "NOT_CHECKED")
  );
}
