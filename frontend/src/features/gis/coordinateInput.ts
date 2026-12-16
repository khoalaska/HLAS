export type CoordinateRow = { line: number; point: [number, number] };
export type ProjectedOrder = "NORTH_EAST" | "EAST_NORTH";

export const projectedOrders: ProjectedOrder[] = ["EAST_NORTH", "NORTH_EAST"];
export const projectedOrderLabel: Record<ProjectedOrder, string> = {
  EAST_NORTH: "Cột 1 là Y, cột 2 là X",
  NORTH_EAST: "Cột 1 là X, cột 2 là Y",
};

export function orderFromHeader(header: string): ProjectedOrder | undefined {
  const columns = header.toUpperCase().match(/\b[XY]\b/g);
  if (columns?.length !== 2 || columns[0] === columns[1]) return undefined;
  return columns[0] === "X" ? "NORTH_EAST" : "EAST_NORTH";
}

const decimal = /^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/;
const csvDecimal = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const quotedCsv = /^"([^"]+)"\s*,\s*"([^"]+)"$/;

function fieldsFor(line: string) {
  const quoted = quotedCsv.exec(line);
  if (quoted) return [quoted[1], quoted[2]];
  for (const separator of ["\t", ";"]) {
    if (line.includes(separator)) return line.split(separator).map(cell => cell.trim());
  }
  const whitespace = line.split(/\s+/);
  if (whitespace.length === 2 && whitespace.every(value => decimal.test(value))) return whitespace;

  // CSV dùng dấu chấm thập phân; dùng tab, dấu cách hoặc chấm phẩy cho số dùng dấu phẩy.
  const csv = line.split(",").map(cell => cell.trim());
  if (csv.length === 2 && csv.every(value => csvDecimal.test(value))) return csv;
  return [];
}

export function parseCoordinateRows(text: string, limit: number): CoordinateRow[] {
  const rows: CoordinateRow[] = [];
  for (const [index, raw] of text.split(/\r\n|\n|\r/).entries()) {
    const value = raw.trim();
    if (!value) continue;
    const line = index + 1;
    if (rows.length >= limit) throw new Error("Dòng " + line + " vượt giới hạn " + limit + " điểm.");
    const fields = fieldsFor(value);
    if (fields.length !== 2 || fields.some(field => !decimal.test(field))) {
      throw new Error("Dòng " + line + " cần đúng hai tọa độ. Với dấu phẩy thập phân, tách cột bằng tab, khoảng trắng hoặc chấm phẩy.");
    }
    const first = Number(fields[0].replace(",", "."));
    const second = Number(fields[1].replace(",", "."));
    if (!Number.isFinite(first) || !Number.isFinite(second)) {
      throw new Error("Dòng " + line + " có tọa độ ngoài phạm vi số.");
    }
    rows.push({ line, point: [first, second] });
  }
  if (rows.length < 3) throw new Error("Nhập ít nhất ba điểm tọa độ.");
  return rows;
}

export function parseCoordinatePoints(text: string, limit = 2000): [number, number][] {
  const points = parseCoordinateRows(text, limit).map(row => row.point);
  const last = points.at(-1)!;
  if (points.length > 3 && points[0][0] === last[0] && points[0][1] === last[1]) points.pop();
  return points;
}

// Keep the source precision and column order until the map can validate the CRS.
export function reviewedCoordinateText(text: string, expectedPoints?: number): string {
  const points = parseCoordinatePoints(text);
  if (new Set(points.map(point => point.join(","))).size !== points.length) {
    throw new Error("Bảng có điểm trùng. Đối chiếu lại các dòng trước khi xác nhận.");
  }
  if (expectedPoints !== undefined && expectedPoints !== points.length) {
    throw new Error("Bảng có " + points.length + " điểm, cần " + expectedPoints + " điểm theo bảng gốc.");
  }
  const rows = text.split(/\r\n|\n|\r/).map(line => line.trim()).filter(Boolean).slice(0, points.length);
  const draft = rows.map((row, index) => {
    const fields = fieldsFor(row);
    if (fields.some(cell => cell.length > 26)) throw new Error("Dòng " + (index + 1) + " có tọa độ dài quá 26 ký tự.");
    return fields.map(cell => cell.replace(",", ".")).join(" ");
  }).join("\n");
  if (draft.length > 96000) throw new Error("Bảng tọa độ vượt giới hạn 96.000 ký tự.");
  return draft;
}
