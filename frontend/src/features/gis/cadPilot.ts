import type { Polygon, MultiPolygon } from "geojson";
import { requestCore } from "../../coreApi";
import { parseCoordinateRows, projectedOrders, type ProjectedOrder } from "./coordinateInput";

export const cadSources = {
  CADASTRAL_2014: "Địa chính 2014",
  GENERAL_PLANNING: "Quy hoạch chung",
  ZONING_PLANNING: "Quy hoạch phân khu",
  LAND_USE_PLANNING: "Quy hoạch sử dụng đất",
} as const;

export type CadGroup = keyof typeof cadSources;
export type CadPoint = [number, number];
export type CadExtent = [number, number, number, number];
type CadGeometry = Polygon | MultiPolygon;

interface CadCandidate {
  handle: string;
  geometry: CadGeometry;
  area: number;
}

interface CadTileGrid {
  baseUrl: string;
  span: number;
  gridWest: number;
  gridNorth: number;
  maxZoom: number;
  sha256: string;
  availableTiles?: ReadonlySet<string>;
}

interface CadSource {
  group: CadGroup;
  url: string;
  previewUrl?: string;
  extent: CadExtent;
  candidate: CadCandidate | null;
  tiles?: CadTileGrid;
}

export interface CadPilot {
  sources: CadSource[];
  target: CadPoint[];
  sheet: string;
  parcel: string;
  alignedExtent?: CadExtent;
  alignedGroups?: CadGroup[];
}

export interface CadScan {
  id: string;
  label: string;
}

export async function loadCadLibrary(signal: AbortSignal): Promise<{ pilot: CadPilot | null; scans: CadScan[] }> {
  const catalogue = record(await (await requestCore("/api/map-library", { signal })).json());
  if (!Array.isArray(catalogue.sources) || !Array.isArray(catalogue.scans)) invalid();
  const scans = catalogue.scans.map((entry: unknown) => {
    const item = record(entry);
    if (typeof item.id !== "string" || !/^[a-f0-9]{64}$/.test(item.id)
        || typeof item.label !== "string" || item.label.length > 80) invalid();
    return { id: item.id, label: item.label };
  });
  const pilot: CadPilot = { sources: [], target: [], sheet: "", parcel: "" };
  let candidates: Record<string, unknown> = {};
  if (catalogue.pilot) {
    const approved = record(catalogue.pilot);
    if (!Array.isArray(approved.target) || typeof approved.sheet !== "string" || typeof approved.parcel !== "string") invalid();
    pilot.alignedExtent = extent(approved.extent);
    pilot.target = makeRing(approved.target.map(point));
    pilot.sheet = approved.sheet;
    pilot.parcel = approved.parcel;
    candidates = record(approved.candidates);
    pilot.alignedGroups = (Object.keys(cadSources) as CadGroup[]).filter(group => Object.hasOwn(candidates, group));
  }
  for (const raw of catalogue.sources) {
    const { group, revision, span, gridWest, gridNorth, maxZoom, preview, availableTiles, extent: bounds } = record(raw);
    if (typeof group !== "string" || !Object.hasOwn(cadSources, group)
        || typeof revision !== "string" || !/^v[0-9]{1,4}-[a-f0-9]{64}$/.test(revision)
        || !ordinate(span) || span <= 0 || !ordinate(gridWest) || !ordinate(gridNorth)
        || typeof maxZoom !== "number" || !Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > 16) invalid();
    const id = group as CadGroup;
    if (pilot.sources.some(item => item.group === id)) invalid();
    const baseUrl = "/api/map-library/tiles/" + id + "/" + revision;
    const previewUrl = Array.isArray(preview) && preview.length === 3 && preview.every(value =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      ? baseUrl + "/" + preview.join("/") : undefined;
    if (availableTiles != null && (!Array.isArray(availableTiles) || availableTiles.length > 8000
        || !availableTiles.every(key => typeof key === "string" && /^\d{1,2}\/\d{1,5}\/\d{1,5}$/.test(key)))) invalid();
    pilot.sources.push({
      group: id, extent: extent(bounds), url: baseUrl + "/0/0/0", previewUrl,
      candidate: candidate({ hatch_candidates: candidates[id] ?? [] }),
      tiles: { baseUrl, span, gridWest, gridNorth, maxZoom, sha256: revision.split("-")[1],
        availableTiles: Array.isArray(availableTiles) ? new Set<string>(availableTiles) : undefined },
    });
  }
  return { pilot: pilot.sources.length ? pilot : null, scans };
}

const maxPoints = 500;
const maxReadingBytes = 1024 * 1024;
const maxImageBytes = 10 * 1024 * 1024;
const signature = [137, 80, 78, 71, 13, 10, 26, 10];

function invalid(): never {
  throw new Error("Gói CAD thiếu tệp hoặc có dữ liệu không đúng định dạng.");
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function ordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9;
}

function point(value: unknown): CadPoint {
  if (!Array.isArray(value) || value.length !== 2 || !ordinate(value[0]) || !ordinate(value[1])) invalid();
  return [value[0], value[1]];
}

function extent(value: unknown): CadExtent {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(ordinate)
      || value[0] >= value[2] || value[1] >= value[3]) invalid();
  return [value[0], value[1], value[2], value[3]];
}

function equal(first: CadPoint, second: CadPoint) {
  return first[0] === second[0] && first[1] === second[1];
}

function cross(start: CadPoint, a: CadPoint, b: CadPoint) {
  return (a[0] - start[0]) * (b[1] - start[1]) - (a[1] - start[1]) * (b[0] - start[0]);
}

function ringArea(ring: CadPoint[]) {
  const start = ring[0];
  let twiceArea = 0;
  for (let index = 1; index < ring.length - 1; index++) twiceArea += cross(start, ring[index], ring[index + 1]);
  return Math.abs(twiceArea) / 2;
}

function between(start: CadPoint, end: CadPoint, p: CadPoint) {
  return Math.min(start[0], end[0]) <= p[0] && p[0] <= Math.max(start[0], end[0])
    && Math.min(start[1], end[1]) <= p[1] && p[1] <= Math.max(start[1], end[1]);
}

function segmentsMeet(a: CadPoint, b: CadPoint, c: CadPoint, d: CadPoint) {
  const abc = cross(a, b, c);
  const abd = cross(a, b, d);
  const cda = cross(c, d, a);
  const cdb = cross(c, d, b);
  if (abc === 0 && between(a, b, c) || abd === 0 && between(a, b, d)
      || cda === 0 && between(c, d, a) || cdb === 0 && between(c, d, b)) return true;
  return abc * abd < 0 && cda * cdb < 0;
}

function makeRing(points: CadPoint[]) {
  const ring = [...points];
  if (ring.length < 3 || ring.length > maxPoints) throw new Error("Ranh cần từ 3 đến 500 điểm CAD.");
  if (!equal(ring[0], ring[ring.length - 1])) ring.push(ring[0]);
  const count = ring.length - 1;
  if (count < 3 || new Set(ring.slice(0, count).map(p => p.join(","))).size !== count) {
    throw new Error("Ranh có điểm trùng hoặc thiếu ba đỉnh phân biệt.");
  }
  for (let first = 0; first < count; first++) {
    const previous = ring[(first + count - 1) % count];
    if (cross(ring[first], previous, ring[first + 1]) === 0
        && (between(previous, ring[first], ring[first + 1]) || between(ring[first], ring[first + 1], previous))) {
      throw new Error("Ranh có hai cạnh kề chồng lên nhau.");
    }
    for (let second = first + 2; second < count; second++) {
      if (first === 0 && second === count - 1) continue;
      if (segmentsMeet(ring[first], ring[first + 1], ring[second], ring[second + 1])) {
        throw new Error("Ranh tự cắt hoặc tự chạm.");
      }
    }
  }
  if (ringArea(ring) === 0) throw new Error("Ranh CAD có diện tích bằng 0.");
  return ring;
}

export function parseCadCoordinates(text: string, axis: ProjectedOrder, bounds: CadExtent) {
  return cadRingForOrder(parseCoordinateRows(text, maxPoints), axis, bounds);
}

export function cadCoordinateOptions(text: string, bounds: CadExtent) {
  const rows = parseCoordinateRows(text, maxPoints);
  const options: { axis: ProjectedOrder; ring: CadPoint[] }[] = [];
  const errors: string[] = [];
  for (const axis of projectedOrders) {
    try {
      options.push({ axis, ring: cadRingForOrder(rows, axis, bounds) });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      errors.push(error.message);
    }
  }
  if (!options.length) throw new Error(errors.find(message => !message.includes("ngoài vùng")) ?? errors[0]);
  return options;
}

function cadRingForOrder(rows: ReturnType<typeof parseCoordinateRows>, axis: ProjectedOrder, bounds: CadExtent) {
  const points = rows.map(({ line, point: [first, second] }): CadPoint => {
    const [east, north] = axis === "EAST_NORTH" ? [first, second] : [second, first];
    if (!ordinate(east) || !ordinate(north) || east < bounds[0] || east > bounds[2]
        || north < bounds[1] || north > bounds[3]) throw new Error("Dòng " + line + " ngoài vùng khảo sát CAD.");
    return [east, north];
  });
  return makeRing(points);
}

export function sameCadTarget(first: CadPoint[], second: CadPoint[]) {
  if (first.length !== second.length) return false;
  const count = first.length - 1;
  const shift = second.slice(0, count).findIndex(p => equal(first[0], p));
  if (shift < 0) return false;
  return first.slice(0, count).every((p, i) => equal(p, second[(shift + i) % count]))
    || first.slice(0, count).every((p, i) => equal(p, second[(shift + count - i) % count]));
}

function polygon(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 20) invalid();
  return value.map(ring => {
    if (!Array.isArray(ring)) invalid();
    return makeRing(ring.map(point));
  });
}

function candidate(report: Record<string, unknown>): CadCandidate | null {
  const values = report.hatch_candidates;
  if (!Array.isArray(values) || values.length > 1) invalid();
  if (values.length === 0) return null;
  const item = record(values[0]);
  const shape = record(item.intersection);
  if (typeof item.handle !== "string" || !/^[0-9A-F]{1,20}$/i.test(item.handle)) invalid();
  let geometry: CadGeometry;
  if (shape.type === "Polygon") {
    geometry = { type: "Polygon", coordinates: polygon(shape.coordinates) };
  } else if (shape.type === "MultiPolygon" && Array.isArray(shape.coordinates)
      && shape.coordinates.length > 0 && shape.coordinates.length <= 20) {
    geometry = { type: "MultiPolygon", coordinates: shape.coordinates.map(polygon) };
  } else invalid();
  const parts = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const area = parts.reduce((total, [outer, ...holes]) => total + ringArea(outer as CadPoint[])
    - holes.reduce((area, ring) => area + ringArea(ring as CadPoint[]), 0), 0);
  if (!Number.isFinite(area) || area <= 0) invalid();
  return { handle: item.handle, geometry, area };
}

async function readJson(file: File | undefined) {
  if (!file || file.size > maxReadingBytes) invalid();
  return record(JSON.parse(await file.text()) as unknown);
}

async function pngUrl(file: File | undefined) {
  if (!file || file.size > maxImageBytes) invalid();
  const buffer = await file.slice(0, 24).arrayBuffer();
  if (buffer.byteLength !== 24 || !signature.every((byte, index) => new Uint8Array(buffer)[index] === byte)) invalid();
  const header = new DataView(buffer);
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 32_000_000) invalid();
  return URL.createObjectURL(file);
}

export function releaseCadPilot(pilot: CadPilot) {
  for (const source of pilot.sources) if (source.url.startsWith("blob:")) URL.revokeObjectURL(source.url);
}

export async function loadCadPilot(files: FileList | File[]): Promise<CadPilot> {
  const groups = Object.keys(cadSources) as CadGroup[];
  const allowed = new Set(["pilot_manifest.json", ...groups.flatMap(group => [group + "_native.png", group + ".json"])]);
  const scoped = new Map<string, File>();
  for (const file of Array.from(files)) {
    if (!allowed.has(file.name)) continue;
    const path = file.webkitRelativePath.split("/");
    if (path.length !== 2 || path[0] !== "HLAS_CAD_PILOT" || scoped.has(file.name)) continue;
    scoped.set(file.name, file);
  }
  const manifest = await readJson(scoped.get("pilot_manifest.json"));
  if (manifest.status !== "REVIEW_ONLY_NOT_PUBLISHED" || !Array.isArray(manifest.sources)
      || manifest.sources.length !== groups.length) invalid();
  const target = record(manifest.target);
  if (!Array.isArray(target.coordinates) || typeof target.sheet_new !== "string"
      || typeof target.parcel_new !== "string") invalid();
  const pilot: CadPilot = {
    target: makeRing(target.coordinates.map(point)), sheet: target.sheet_new, parcel: target.parcel_new, sources: [],
  };
  try {
    for (const group of groups) {
      const source = manifest.sources.map(record).find(item => item.group === group);
      if (!source || source.native !== group + "_native.png" || source.report !== group + ".json") invalid();
      const bounds = extent(source.extent);
      if (pilot.sources[0] && !bounds.every((value, index) => value === pilot.sources[0].extent[index])) invalid();
      const report = await readJson(scoped.get(group + ".json"));
      if (report.group !== group || report.coverage_verified !== false
          || report.analysis_status !== "UNVERIFIED"
          || !bounds.every((value, index) => value === extent(report.extent)[index])) invalid();
      const overlap = candidate(report);
      pilot.sources.push({
        group, extent: bounds, candidate: overlap, url: await pngUrl(scoped.get(group + "_native.png")),
      });
    }
    return pilot;
  } catch (error) {
    releaseCadPilot(pilot);
    throw error;
  }
}
