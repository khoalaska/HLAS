import type { Geometry } from "geojson";
import type { PlanningResults } from "../assessment/AssessmentSummary";
import { jsonBody, requestCore } from "../../coreApi";
import type { CoordinateInput } from "../gis/mapApi";
import type { WorkingPdf } from "../extraction/extractionApi";
import type { ManualDraft } from "./appraisalWorkflow";

export type ResumeStep = "FIELD_REVIEW" | "COORDINATE_REVIEW" | "WORKSPACE";

export type CaseStatus = "DRAFT" | "IN_PROGRESS" | "COMPLETED";

export const caseStatusLabel: Record<CaseStatus, string> = {
  DRAFT: "Nháp",
  IN_PROGRESS: "Đang xử lý",
  COMPLETED: "Hoàn tất",
};

export type DeclarationField = "LAND_USER" | "LAND_TYPE" | "DECLARED_AREA_M2";

export interface DeclarationChange {
  value: string;
  sourceRegionId?: string;
  confirmEvidence?: boolean;
}

export interface SavedDeclaration {
  value: string;
  sourceRegionId: string | null;
  documentId: string | null;
}

export type DeclarationChanges = Partial<Record<DeclarationField, DeclarationChange | null>>;

export interface LandTypeArea {
  landType: string;
  areaM2: string | null;
}

export interface IntakeDetails {
  applicantName: string | null;
  pendingReview?: ManualDraft | null;
  applicantAddress: string | null;
  sharedUsers: string[] | null;
  parcels1997: { sheetNumber: string; parcelNumber: string }[] | null;
  parcels2014: { sheetNumber: string; parcelNumber: string }[] | null;
  parcelAddress: string | null;
  landOrigin: string | null;
  firstUse: string | null;
  landHistory: string | null;
  dwelling: string | null;
  structures: string | null;
  buildingAreaM2: number | null;
  floors: number | null;
  propertyDetails: string | null;
  landTypes?: LandTypeArea[] | null;
}

export interface CaseForm {
  title: string;
  notes: string | null;
  sheetNumber: string | null;
  parcelNumber: string | null;
  status: CaseStatus;
  activeMapVersionId: string | null;
  selectedParcelVersionId: string | null;
  coordinates: CoordinateInput | null;
  declarations?: DeclarationChanges;
  intake?: IntakeDetails | null;
  resumeStep?: ResumeStep | null;
  coordinateDraft?: string | null;
}

export interface CaseSummary extends Omit<CaseForm, "coordinates" | "declarations" | "intake"> {
  id: string;
  code: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  applicantName?: string | null;
}

export interface CaseDetail extends CaseSummary {
  intake?: IntakeDetails | null;
  reviewDocuments?: WorkingPdf[];
  selectedParcelMapVersionId: string | null;
  selectedParcelSheetNumber: string | null;
  selectedParcelNumber: string | null;
  mapAvailability: "PUBLISHED" | "ARCHIVED" | "UNAVAILABLE" | null;
  coordinates: (CoordinateInput & { id: string; version: number; geometry: Geometry | null }) | null;
  declarations?: Partial<Record<DeclarationField, SavedDeclaration>>;
}

interface CasePage {
  items: CaseSummary[];
  nextCursor: string | null;
}

const basePath = "/api/appraisal/cases";

export const planningGroups = [
  { code: "GENERAL_PLANNING", label: "Quy hoạch chung" },
  { code: "ZONING_PLANNING", label: "Quy hoạch phân khu" },
  { code: "LAND_USE_PLANNING", label: "Quy hoạch sử dụng đất" },
] as const;
export type PlanningGroup = typeof planningGroups[number]["code"];
export type PlanningVersions = Partial<Record<PlanningGroup, string | null>>;

export interface PlanningMapPosition {
  datasetVersionId: string;
  featureId: string;
  geometry: Geometry;
  cadSource: { sourceFileId: string; sourceRegionId: string; entityHandles: string[] } | null;
}

export interface PlanningAnalysis {
  caseId: string | null;
  revision: number;
  inputId: string | null;
  planningResults: PlanningResults;
  warnings: {
    group: PlanningGroup;
    firstLandUseCode: string;
    secondLandUseCode: string;
    overlapAreaM2: number;
  }[];
  mapPositions: PlanningMapPosition[];
}

export async function analyzePlanning(
  saved: CaseDetail, versions: PlanningVersions, signal: AbortSignal,
): Promise<PlanningAnalysis> {
  const path = basePath + "/" + encodeURIComponent(saved.id) + "/planning-analysis";
  const body = { revision: saved.revision, inputId: saved.coordinates?.id ?? null, versions };
  const response = await requestCore(path, { ...jsonBody("POST", body), signal });
  return response.json();
}


export async function analyzeWorkingPlanning(session: import("../extraction/extractionApi").WorkingSession,
  coordinates: CoordinateInput, versions: PlanningVersions, signal: AbortSignal): Promise<PlanningAnalysis> {
  const response = await requestCore("/api/appraisal/working-sessions/" + session.id + "/planning-analysis", {
    ...jsonBody("POST", { sessionRevision: session.revision, coordinates, versions }),
    signal,
  });
  return response.json();
}

export interface CaseFilters {
  query: string;
  status: "" | Exclude<CaseStatus, "COMPLETED">;
  updatedFrom: string;
  updatedThrough: string;
}

export const emptyCaseFilters: CaseFilters = { query: "", status: "", updatedFrom: "", updatedThrough: "" };

export async function listCases({ query, status, updatedFrom, updatedThrough }: CaseFilters,
  cursor: string | null, signal?: AbortSignal): Promise<CasePage> {
  const params = new URLSearchParams();
  if (updatedFrom) params.set("updatedFrom", new Date(updatedFrom + "T00:00:00").toISOString());
  if (updatedThrough) {
    const end = new Date(updatedThrough + "T00:00:00");
    end.setDate(end.getDate() + 1);
    params.set("updatedBefore", end.toISOString());
  }
  if (query) params.set("query", query);
  if (status) params.set("status", status);
  if (cursor) params.set("cursor", cursor);
  const response = await requestCore(basePath + "?" + params, { signal });
  return response.json();
}

export async function archiveCase(item: Pick<CaseSummary, "id" | "revision">, signal: AbortSignal) {
  await requestCore(basePath + "/" + encodeURIComponent(item.id) + "?revision=" + item.revision,
    { method: "DELETE", signal });
}

export interface SpatialPreviewGroup {
  status: "ANALYZED" | "PARTIAL" | "INSUFFICIENT_DATA" | "LIMIT_EXCEEDED";
  versionId?: string;
  items: Array<{ id: string; sheetNumber: string | null; parcelNumber: string | null;
    landCode: string | null; areaM2: number; percent: number; geometry: Geometry; state: "VERIFIED" | "REVIEW" }>;
}

export async function previewSpatial(input: CoordinateInput, signal: AbortSignal) {
  const response = await requestCore("/api/appraisal/spatial-preview", { ...jsonBody("POST", input), signal });
  const result: { groups: Record<string, SpatialPreviewGroup> } = await response.json();
  return result.groups;
}

export async function readCase(id: string, signal?: AbortSignal): Promise<CaseDetail> {
  const response = await requestCore(basePath + "/" + encodeURIComponent(id), { signal });
  return response.json();
}

export interface ArchivedReview {
  revision: number;
  field: string;
  previousValue: string | null;
  confirmedValue: string;
  filename: string;
  documentId: string;
  regionId: string;
  previousEvidence: boolean;
  locator: { v: 1; page: number; bbox?: [number, number, number, number] };
}

export async function readReviewHistory(id: string, signal: AbortSignal): Promise<ArchivedReview[]> {
  const response = await requestCore(basePath + "/" + encodeURIComponent(id) + "/review-history", { signal });
  return response.json();
}

export async function saveWorkingCase(form: CaseForm, current: CaseDetail | null,
  session: import("../extraction/extractionApi").WorkingSession,
  reviews: import("../extraction/extractionApi").WorkingReview[], signal: AbortSignal): Promise<CaseDetail> {
  const path = "/api/appraisal/working-sessions/" + session.id + "/save";
  const response = await requestCore(path, {
    ...jsonBody("POST", { caseId: current?.id ?? null, sessionRevision: session.revision,
      form: { ...form, revision: current?.revision ?? null }, reviews }),
    signal,
  });
  return response.json();
}

export async function saveCase(form: CaseForm, current: CaseDetail | null, signal?: AbortSignal): Promise<CaseDetail> {
  const path = current ? basePath + "/" + encodeURIComponent(current.id) : basePath;
  const body = current ? { ...form, revision: current.revision } : form;
  const response = await requestCore(path, {
    ...jsonBody(current ? "PATCH" : "POST", body),
    signal,
  });
  return response.json();
}
