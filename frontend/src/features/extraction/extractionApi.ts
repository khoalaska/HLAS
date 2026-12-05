import { CoreApiError, jsonBody, requestCore } from "../../coreApi";
import type { Bbox } from "../document/documentApi";

export type ExtractionField = "SHEET_NUMBER" | "PARCEL_NUMBER" | "LAND_USER" | "LAND_TYPE" | "DECLARED_AREA_M2";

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

const extractionErrors: Record<number, string> = {
  400: "Chọn từ 1 đến 4 trang hợp lệ và không trùng nhau.",
  413: "Tài liệu vượt giới hạn xử lý.",
  422: "Không đọc được tài liệu. Hãy kiểm tra lại tệp gốc.",
  429: "Hệ thống đang xử lý tài liệu khác. Vui lòng thử lại.",
  502: "Tesseract không đọc được trang đã chọn.",
  503: "Tesseract hoặc bộ chữ tiếng Việt chưa được cấu hình.",
  504: "Xử lý tài liệu vượt quá thời gian cho phép. Hãy thử với ít trang hơn.",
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
