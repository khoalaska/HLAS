import { jsonBody, requestCore } from "../../coreApi";
import type { Geometry } from "geojson";

export interface MapOriginal {
  id: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
}

export async function readUnverifiedOriginals(group: string, signal: AbortSignal): Promise<MapOriginal[]> {
  const response = await requestCore("/api/map-originals?group=" + encodeURIComponent(group), { signal });
  return response.json();
}

export function mapOriginalPath(id: string) {
  return "/api/map-originals/" + encodeURIComponent(id) + "/content";
}

type Extent4326 = [number, number, number, number];
export type CoordinatePair = [number, number];
export type AxisOrder = "NORTH_EAST" | "EAST_NORTH" | "LONGITUDE_LATITUDE";
export type MapAvailability = "READY" | "SCAN_ONLY" | "PUBLISHED_NO_DISPLAY";

export interface SourceRaster {
  id: string;
  projection: "EPSG:3857";
  extent: [number, number, number, number];
  contentUrl: string;
}

export interface MapVersion {
  id: string;
  versionNumber: number;
  publishedAt: string;
  sourceCrs: string | null;
  srid: number | null;
  crsKind: "PROJECTED" | "GEOGRAPHIC" | "UNSUPPORTED";
  availability: MapAvailability;
  hasAnalysisGeometry: boolean;
  sourceRasters: SourceRaster[];
}

export interface MapGroup {
  code: string;
  label: string;
  defaultVersionId: string | null;
  publishedVersions: MapVersion[];
}

export interface MapFeature {
  type: "Feature";
  id: string;
  geometry: Geometry;
  properties: {
    kind: "PARCEL" | "PLANNING_ZONE" | "SURVEY_PARCEL" | "ROAD" | "WATER" | "ADMIN" | "BUILDING" | "SHEET_FRAME" | "MARK" | "LABEL" | "BOUNDARY_REFERENCE" | "OTHER";
    state?: "CORROBORATED" | "CANDIDATE" | "REFERENCE";
    landCode?: string;
    cadLandCode?: string;
    recordedAreaM2?: number;
    label?: string;
    sheetNumber?: string;
    parcelNumber?: string;
    semanticClass?: string;
    semanticStatus?: "SOURCE_CHECKED" | "REVIEW";
    geometryRole?: string;
    technicalDetail?: boolean;
    cadSource?: {
      source: string;
      layer?: string;
      handle?: string;
      handles?: string[];
      labelHandle?: string;
      labelHandles?: string[];
      attributeHandles?: string[];
      sheetHandles?: string[];
    };
    zoneCode?: string;
    zoneName?: string;
    landUseCode?: string;
  };
}

export interface ViewportFeatures {
  type: "FeatureCollection";
  features: MapFeature[];
  nextCursor: string | null;
}

export interface MapScan {
  sheetId: string;
  sheetNumber: string;
  originalName: string;
  mimeType: string;
  contentUrl: string;
}

export interface Parcel {
  id: string;
  sheetNumber: string;
  parcelNumber: string;
  geometryStatus: "VERIFIED" | "NOT_DIGITIZED";
  computedAreaM2: number | null;
  geometry: Geometry | null;
}

export interface ParcelAttribute {
  id: string | null;
  code: string;
  label: string;
  unit: string | null;
  state: "VERIFIED" | "UNVERIFIED" | "NO_DATA";
  value: unknown;
  assertionType: string | null;
  validFrom: string | null;
  validTo: string | null;
  evidence: { id: string; relationType: string }[];
}

export interface ParcelAttributes {
  computedAreaM2: number | null;
  attributes: ParcelAttribute[];
  cadBoundary?: { originalName: string; locator: { entity_handles?: string[] } } | null;
}

export interface CoordinateInput {
  datasetVersionId: string;
  srid: number;
  axisOrder: AxisOrder;
  points: CoordinatePair[];
  sourceRegionId?: string | null;
}

export interface GeometryCheck {
  valid: boolean;
  areaM2?: number | null;
  reasonCode: string | null;
  geometry: Geometry | null;
}

export async function listMaps(signal?: AbortSignal): Promise<MapGroup[]> {
  const response = await requestCore("/api/maps", { signal });
  return response.json();
}

export function versionPath(versionId: string) {
  return "/api/map-versions/" + encodeURIComponent(versionId);
}

export async function findParcel(versionId: string, sheetNumber: string, parcelNumber: string, signal?: AbortSignal): Promise<Parcel> {
  const params = new URLSearchParams({ sheetNumber, parcelNumber });
  const response = await requestCore(versionPath(versionId) + "/parcels?" + params, { signal });
  return response.json();
}

export async function readAttributes(versionId: string, parcelId: string, signal?: AbortSignal): Promise<ParcelAttributes> {
  const response = await requestCore(versionPath(versionId) + "/parcels/" + encodeURIComponent(parcelId) + "/attributes", { signal });
  return response.json();
}

export async function readViewport(versionId: string, extent: Extent4326, signal?: AbortSignal,
  options?: { cadSha256?: string; cursor?: string }): Promise<ViewportFeatures> {
  const params = new URLSearchParams({ bbox: extent.join(",") });
  if (options?.cadSha256) params.set("cadSha256", options.cadSha256);
  if (options?.cursor) params.set("cursor", options.cursor);
  const response = await requestCore(versionPath(versionId) + "/features?" + params, { signal });
  return response.json();
}

export interface IlisComparison {
  source: { date: string; archive: string; sha256: string };
  status: "SURVEY_ONLY";
  records: {
    relation: "BOUNDARY_MATCH" | "BOUNDARY_DIFFERS" | "AMBIGUOUS" | "POSSIBLE_SPLIT" | "POSSIBLE_MERGE" | "NO_SPATIAL_MATCH";
    recordId: string | null;
    xmlEntry: string;
    recordNumber: number;
  }[];
}

export interface SurveyParcel {
  id: string;
  year?: 1997 | 2014;
  sheet: string | null;
  parcel: string;
  geometryStatus?: "CORROBORATED" | "CANDIDATE" | "NOT_DIGITIZED";
  geometryAreaNative?: number;
  ilisComparison?: IlisComparison;
  reviewPilot?: boolean;
  reviewReasons?: string[];
  fields: { code: string; label: string; value: string; unit: string | null;
    source: string; worksheet?: string; cell?: string; handle?: string; page?: number; printedPage?: number; bbox?: [number, number, number, number] }[];
  boundary?: { source: string; handles: string[]; labels: string[]; sheetHandles?: string[]; attributeHandles?: string[] };
  scan?: { id: string; page: number; width: number; height: number; bbox?: [number, number, number, number] };
}

export function cadastralCadAttribute(parcel: SurveyParcel, code: string) {
  const boundary = parcel.boundary;
  if (!boundary || !/^[a-f0-9]{64}$/.test(boundary.source) || !boundary.handles.length || boundary.labels.length !== 1
      || parcel.reviewReasons?.some(reason => reason === "PARTIAL_BOUNDARY_TRACE" || reason === "REGISTER_CONFLICT")) return undefined;
  const fields = parcel.fields.filter(field => field.code === code && field.value.trim() && field.source === boundary.source
    && /^[a-f0-9]+$/i.test(field.handle ?? "") && (!boundary.attributeHandles || boundary.attributeHandles.includes(field.handle!)));
  return fields.length === 1 ? fields[0] : undefined;
}

export function surveyPreviewPath(field: SurveyParcel["fields"][number]) {
  const params = new URLSearchParams();
  if (field.page) params.set("page", String(field.page));
  else if (field.worksheet && field.cell) {
    params.set("worksheet", field.worksheet);
    params.set("cell", field.cell);
  } else return null;
  return surveyOriginalPath(field.source) + "?" + params;
}

export interface CadastralSymbol {
  label: string;
  stroke: string;
  dash?: number[];
}

export interface CadastralSearchHit {
  id: string;
  mapId: string;
  year: 1997 | 2014;
  sheet: string | null;
  parcel: string;
  owner?: string;
  state: "CORROBORATED" | "CANDIDATE" | "NOT_DIGITIZED";
  extent?: Extent4326;
}

export async function searchCadastral(year: 1997 | 2014, sheet: string, parcel: string, owner: string,
  signal: AbortSignal): Promise<CadastralSearchHit[]> {
  const params = new URLSearchParams({ sheet, parcel, owner });
  return (await requestCore("/api/map-library/vector/" + year + "/search?" + params, { signal })).json();
}

export interface CadastralVectorMap {
  year: 1997 | 2014;
  mapId: string;
  label: string;
  extent?: Extent4326;
  overviewExtent?: Extent4326;
  reviewPilot?: boolean;
  source?: string;
  datasetVersion?: string;
  report: { corroborated: number; candidate_polygons?: number; deepReview?: Record<string, { cadExtent: Extent4326 }> };
  symbols?: Record<string, CadastralSymbol>;
}

export async function readCadastralVectorMaps(year: 1997 | 2014, signal: AbortSignal): Promise<CadastralVectorMap[]> {
  return (await requestCore("/api/map-library/vector/" + year, { signal })).json();
}

export async function readCadastralVectorFeatures(year: 1997 | 2014, mapId: string, extent: Extent4326,
  overview: boolean, signal: AbortSignal, review = false, technical = false): Promise<ViewportFeatures> {
  const params = new URLSearchParams({ bbox: extent.join(","), overview: String(overview), review: String(review),
    technical: String(technical) });
  const path = "/api/map-library/vector/" + year + "/" + encodeURIComponent(mapId) + "/features?";
  const features: MapFeature[] = [];
  while (true) {
    const response: ViewportFeatures = await (await requestCore(path + params, { signal })).json();
    features.push(...response.features);
    if (!response.nextCursor) return { ...response, features };
    // Một backend chưa cập nhật vẫn trả tín hiệu thu hẹp vùng xem.
    if (response.nextCursor === "zoom") return { ...response, features };
    if (response.nextCursor === params.get("after")) throw new Error("Trang bản đồ bị lặp.");
    params.set("after", response.nextCursor);
  }
}

export async function readCadastralVectorParcel(year: 1997 | 2014, mapId: string, id: string,
  signal: AbortSignal): Promise<SurveyParcel> {
  const path = "/api/map-library/vector/" + year + "/" + encodeURIComponent(mapId) + "/parcels/" + encodeURIComponent(id);
  return (await requestCore(path, { signal })).json();
}

export interface CadastralOverlapHit extends CadastralSearchHit {
  areaCad2: number;
  percent: number;
  intersectionGeometry?: Geometry;
}

export async function readCadastralOverlap(points: [number, number][],
  signal: AbortSignal): Promise<CadastralOverlapHit[]> {
  return (await requestCore("/api/map-library/survey/intersection", {
    ...jsonBody("POST", { group: "CADASTRAL_2014", points }), signal,
  })).json();
}

export interface SurveyHistoryLine {
  source: string;
  page: number;
  text: string;
  bbox: [number, number, number, number];
}

export async function readSurveyViewport(sha256: string, extent: Extent4326, signal: AbortSignal): Promise<ViewportFeatures> {
  const params = new URLSearchParams({ sha256, bbox: extent.join(",") });
  return (await requestCore("/api/map-library/survey/features?" + params, { signal })).json();
}

export async function readSurveyParcel(id: string, signal: AbortSignal): Promise<SurveyParcel> {
  return (await requestCore("/api/map-library/survey/parcels/" + encodeURIComponent(id), { signal })).json();
}

export async function findSurveyParcel(sheet: string, parcel: string, signal: AbortSignal): Promise<SurveyParcel> {
  const params = new URLSearchParams({ sheet, parcel });
  return (await requestCore("/api/map-library/survey/parcels?" + params, { signal })).json();
}

export interface SurveyIntersection {
  status: "CANDIDATE" | "INSUFFICIENT_DATA";
  reason?: "ALIGNMENT_NOT_ESTABLISHED" | "OUTSIDE_ALIGNMENT_AREA" | "SOURCE_MISSING"
    | "SOURCE_VERSION_MISMATCH" | "SOURCE_DATA_UNAVAILABLE" | "NO_OBSERVED_INTERSECTION" | "INVALID_GEOMETRY" | null;
  geometry: Geometry | null;
  areaCad2: number | null;
  handles: string[];
  parcelAreaCad2?: number | null;
  classifiedAreaCad2?: number | null;
  outsideObservedCad2?: number | null;
  overlap?: boolean;
  sourceId?: string | null;
  road?: { areaCad2: number; ratioPercent: number; complete: boolean; sourceId: string; handles: string[] } | null;
  zones?: { handle: string; code: string | null; name: string | null; areaCad2: number;
    ratioPercent: number; geometry: Geometry }[] | null;
}

export async function intersectSurveyParcel(group: string, points: [number, number][], signal: AbortSignal): Promise<SurveyIntersection> {
  return (await requestCore("/api/map-library/survey/intersection", {
    ...jsonBody("POST", { group, points }), signal,
  })).json();
}

export async function searchSurveyHistory(query: string, signal: AbortSignal): Promise<SurveyHistoryLine[]> {
  const params = new URLSearchParams({ q: query });
  return (await requestCore("/api/map-library/survey/history?" + params, { signal })).json();
}

export function surveyOriginalPath(id: string) {
  return "/api/map-library/survey/sources/" + encodeURIComponent(id);
}

export async function readScans(versionId: string, signal?: AbortSignal): Promise<MapScan[]> {
  const response = await requestCore(versionPath(versionId) + "/scans", { signal });
  return response.json();
}

export async function validateCoordinates(coordinates: CoordinateInput, signal?: AbortSignal): Promise<GeometryCheck> {
  const { datasetVersionId, srid, axisOrder, points } = coordinates;
  const response = await requestCore("/api/geometries/validate", {
    ...jsonBody("POST", { datasetVersionId, srid, axisOrder, points }),
    signal,
  }, 422);
  return response.json();
}
