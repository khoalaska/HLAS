import type { Geometry } from "geojson";
import { jsonBody, requestCore } from "../../coreApi";
import type { CoordinateInput } from "../gis/mapApi";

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
}

export interface CaseSummary extends Omit<CaseForm, "coordinates" | "declarations"> {
  id: string;
  code: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CaseDetail extends CaseSummary {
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

export async function listCases(query: string, status: string, cursor: string | null, signal?: AbortSignal): Promise<CasePage> {
  const params = new URLSearchParams();
  if (query) params.set("query", query);
  if (status) params.set("status", status);
  if (cursor) params.set("cursor", cursor);
  const response = await requestCore(basePath + "?" + params, { signal });
  return response.json();
}

export async function readCase(id: string, signal?: AbortSignal): Promise<CaseDetail> {
  const response = await requestCore(basePath + "/" + encodeURIComponent(id), { signal });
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
