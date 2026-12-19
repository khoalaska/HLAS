import { CoreApiError, jsonBody, requestCore } from "../../coreApi";
import type { Bbox } from "../document/documentApi";

export type ExtractionField = "SHEET_NUMBER" | "PARCEL_NUMBER" | "LAND_USER" | "LAND_TYPE" | "DECLARED_AREA_M2";

export type IntakeExtractionField = "APPLICANT_NAME" | "APPLICANT_ADDRESS" | "SHARED_USER" | "PARCEL_ADDRESS"
  | "LAND_ORIGIN" | "FIRST_USE" | "LAND_HISTORY" | "DWELLING" | "STRUCTURES"
  | "BUILDING_AREA_M2" | "FLOORS" | "PROPERTY_DETAILS";
export type WorkingField = ExtractionField | IntakeExtractionField;

export type ExtractionEvidence = {
  method: "PDF_TEXT" | "OCR";
  excerpt: string;
} & (
  | { locatorType: "PDF_REGION"; locator: { v: 1; page: number; bbox?: Bbox } }
  | { locatorType: "IMAGE_REGION"; locator: { v: 1; bbox: Bbox } }
);

export interface ExtractionCandidate {
  originalValue: string;
  normalizedValue: string | null;
  documentId: string;
  page: number;
  evidence: ExtractionEvidence;
}

export interface ExtractionResult {
  documentId: string;
  revision: number;
  fields: {
    field: ExtractionField;
    status: "PROPOSED" | "CONFLICT" | "UNDETERMINED";
    candidates: ExtractionCandidate[];
  }[];
}

export interface WorkingPdfBatch extends Omit<ExtractionResult, "fields"> {
  fields: (Omit<ExtractionResult["fields"][number], "field"> & { field: WorkingField })[];
  pageReadings?: { page: number; category: string; method: "PDF_TEXT" | "OCR" }[];
  pageCount: number;
  coordinateTables: {
    page: number;
    points: [string, string][];
    crsText: string | null;
    expectedPointCount?: number | null;
    rows?: { ordinal: number; xRaw: string; yRaw: string; edgeRaw: string | null; bbox: Bbox | null }[];
    evidence: ExtractionEvidence;
  }[];
}

export interface WorkingPdf {
  id: string;
  name: string;
  sizeBytes?: number;
  mediaType?: string;
  pageCount: number;
  completedPages: number;
  sourceRevision?: number;
  batches: WorkingPdfBatch[];
}

export interface WorkingSession {
  id: string;
  revision: number;
  expiresAt: string;
  documents: WorkingPdf[];
}

export interface WorkingReview {
  documentId: string;
  batch: number;
  item: number;
  field: WorkingField | "COORDINATES";
  value: string;
  intakeYear?: 1997 | 2014;
  intakeRow?: number;
  sourceRevision?: number;
}

const workingSessionsPath = "/api/appraisal/working-sessions";

export async function createWorkingSession(signal: AbortSignal, caseId?: string): Promise<WorkingSession> {
  const path = caseId ? workingSessionsPath + "?caseId=" + encodeURIComponent(caseId) : workingSessionsPath;
  const response = await requestCore(path, { method: "POST", signal });
  return response.json();
}

export async function uploadWorkingPdf(session: WorkingSession, file: File, signal: AbortSignal, coordinateSource = false):
Promise<{ session: WorkingSession; documentId: string; duplicate: boolean }> {
  const form = new FormData();
  form.append("file", file);
  form.append("revision", String(session.revision));
  if (coordinateSource) form.append("coordinateSource", "true");
  const response = await requestCore(workingSessionsPath + "/" + session.id + "/documents", {
    method: "POST", body: form, signal,
  });
  return response.json();
}

export function workingPdfPath(sessionId: string, documentId: string) {
  return workingSessionsPath + "/" + sessionId + "/documents/" + documentId;
}

export async function extractWorkingBatch(session: WorkingSession, documentId: string, signal: AbortSignal):
Promise<WorkingSession> {
  const response = await requestCore(workingPdfPath(session.id, documentId) + "/next-batch?revision=" + session.revision,
    { method: "POST", signal });
  return response.json();
}

export function workingDocumentMediaType(document: Pick<WorkingPdf, "name" | "mediaType">) {
  if (document.mediaType) return document.mediaType;
  if (/\.png$/i.test(document.name)) return "image/png";
  if (/\.jpe?g$/i.test(document.name)) return "image/jpeg";
  return "application/pdf";
}

export async function extractWorkingRegion(session: WorkingSession, documentId: string, page: number, bounds: Bbox,
  signal: AbortSignal): Promise<WorkingSession> {
  const params = new URLSearchParams({ revision: String(session.revision), page: String(page), bounds: bounds.join(",") });
  const response = await requestCore(workingPdfPath(session.id, documentId) + "/next-batch?" + params, { method: "POST", signal });
  return response.json();
}

export async function removeWorkingPdf(session: WorkingSession, documentId: string, signal: AbortSignal):
Promise<WorkingSession> {
  const response = await requestCore(workingPdfPath(session.id, documentId) + "?revision=" + session.revision,
    { method: "DELETE", signal });
  return response.json();
}

const extractionErrors: Record<number, string> = {
  400: "Chọn từ 1 đến 4 trang hợp lệ và không trùng nhau.",
  413: "Tệp hoặc vùng quét quá lớn. Chọn tệp nhỏ hơn hoặc quét riêng bảng tọa độ.",
  415: "Định dạng tệp không phù hợp. Kiểm tra lại tệp gốc.",
  422: "Không đọc được tài liệu. Hãy kiểm tra lại tệp gốc.",
  429: "Hệ thống đang xử lý tài liệu khác. Vui lòng thử lại.",
  502: "Không đọc được chữ trên tệp. Thử lại với ảnh rõ hơn.",
  503: "Dịch vụ đọc tài liệu chưa sẵn sàng. Anh có thể nhập tọa độ trực tiếp.",
  504: "Đọc tài liệu mất quá nhiều thời gian. Hãy thử quét riêng vùng bảng.",
};

export function extractionError(error: unknown) {
  if (error instanceof CoreApiError) return extractionErrors[error.status] ?? error.message;
  if (error instanceof DOMException && error.name === "TimeoutError") return "Hết thời gian chờ kết quả trích xuất.";
  return "Không lấy được kết quả trích xuất. Vui lòng thử lại.";
}

export async function suggestExtraction(
  caseId: string, documentId: string, revision: number, pages: number[], signal?: AbortSignal,
): Promise<ExtractionResult> {
  const path = "/api/appraisal/cases/" + encodeURIComponent(caseId)
    + "/documents/" + encodeURIComponent(documentId) + "/extraction";
  const response = await requestCore(path, { ...jsonBody("POST", { revision, pages }), signal });
  return response.json();
}
