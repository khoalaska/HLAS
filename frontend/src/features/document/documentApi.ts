import { jsonBody, requestCore } from "../../coreApi";

export type Bbox = [number, number, number, number];
export type Locator =
  | { v: 1; page: number; bbox?: Bbox }
  | { v: 1; bbox: Bbox }
  | { v: 1; sheet: string; range: string }
  | { v: 1; entity_handles: string[] }
  | { v: 1 };

export type LocatorType = "PDF_REGION" | "IMAGE_REGION" | "EXCEL_CELL" | "CAD_ENTITY" | "FILE";

export interface DocumentRegion {
  id: string;
  locatorType: LocatorType;
  locator: Locator;
}

export interface CaseDocument {
  id: string;
  originalName: string;
  mediaType: string;
  sizeBytes: number;
  documentType: string;
  provider: string;
  pageCount: number | null;
  createdAt: string;
}

export interface Evidence {
  id: string;
  attributeId: string;
  parcelVersionId: string;
  datasetVersionId: string;
  originalName: string;
  mediaType: string;
  sizeBytes: number;
  locatorType: LocatorType;
  locator: Locator;
  relationType: string;
  workbookPreviewAvailable: boolean;
}

export interface WorkbookPreview {
  sheet: string;
  range: string;
  rows: { row: number; cells: { address: string; value: string | number | boolean | null }[] }[];
}

const evidencePath = (linkId: string) => "/api/evidence/" + encodeURIComponent(linkId);
export const evidenceContentPath = (linkId: string) => evidencePath(linkId) + "/content";

function documentsPath(caseId: string) {
  return "/api/appraisal/cases/" + encodeURIComponent(caseId) + "/documents";
}

export function documentContentPath(caseId: string, docId: string) {
  return documentsPath(caseId) + "/" + encodeURIComponent(docId) + "/content";
}

function regionsPath(caseId: string, docId: string) {
  return documentsPath(caseId) + "/" + encodeURIComponent(docId) + "/regions";
}

export async function listDocuments(caseId: string, signal?: AbortSignal): Promise<CaseDocument[]> {
  return (await requestCore(documentsPath(caseId), { signal })).json();
}

export async function uploadDocument(caseId: string, form: FormData, signal?: AbortSignal): Promise<CaseDocument> {
  return (await requestCore(documentsPath(caseId), { method: "POST", body: form, signal })).json();
}

export async function listRegions(caseId: string, docId: string, signal?: AbortSignal): Promise<DocumentRegion[]> {
  return (await requestCore(regionsPath(caseId, docId), { signal })).json();
}

export async function addRegion(caseId: string, docId: string, region: Omit<DocumentRegion, "id">, signal?: AbortSignal): Promise<DocumentRegion> {
  return (await requestCore(regionsPath(caseId, docId), {
    ...jsonBody("POST", region),
    signal,
  })).json();
}

export async function readEvidence(linkId: string, signal?: AbortSignal): Promise<Evidence> {
  return (await requestCore(evidencePath(linkId), { signal })).json();
}

export async function readWorkbookPreview(linkId: string, signal?: AbortSignal): Promise<WorkbookPreview> {
  return (await requestCore(evidencePath(linkId) + "/preview", { signal })).json();
}

export const bboxIsValid = (bbox: Bbox) =>
  bbox.every(Number.isFinite) && bbox[0] >= 0 && bbox[1] >= 0 &&
  bbox[2] <= 1 && bbox[3] <= 1 && bbox[0] < bbox[2] && bbox[1] < bbox[3];
