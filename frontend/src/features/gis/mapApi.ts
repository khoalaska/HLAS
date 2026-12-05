import { jsonBody, requestCore } from "../../coreApi";
import type { Geometry } from "geojson";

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
    kind: "PARCEL" | "PLANNING_ZONE";
    sheetNumber?: string;
    parcelNumber?: string;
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

export async function readViewport(versionId: string, extent: Extent4326, signal?: AbortSignal): Promise<ViewportFeatures> {
  const params = new URLSearchParams({ bbox: extent.join(",") });
  const response = await requestCore(versionPath(versionId) + "/features?" + params, { signal });
  return response.json();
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
