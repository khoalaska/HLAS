import type { CaseDetail } from "../appraisal/appraisalApi";
import type { ExtractionCandidate, ExtractionEvidence, ExtractionField } from "./extractionApi";

export interface ExtractionReviewSelection {
  caseId: string;
  revision: number;
  field: ExtractionField;
  candidate: ExtractionCandidate;
}

export interface ExtractionReviewConfirmation {
  caseId: string;
  revision: number;
  field: ExtractionField;
  documentId: string;
  originalValue: string;
  confirmedValue: string;
  evidence: ExtractionEvidence;
  edited: boolean;
  evidenceRequiresReview: boolean;
}

export const reviewFieldLabels: Record<ExtractionField, string> = {
  SHEET_NUMBER: "Số tờ bản đồ",
  PARCEL_NUMBER: "Số thửa đất",
  LAND_USER: "Người sử dụng đất",
  LAND_TYPE: "Loại đất",
  DECLARED_AREA_M2: "Diện tích khai báo (m²)",
};

export function currentDeclaration(caseDetail: CaseDetail, field: ExtractionField): string | null {
  switch (field) {
    case "SHEET_NUMBER": return caseDetail.sheetNumber;
    case "PARCEL_NUMBER": return caseDetail.parcelNumber;
    default: return caseDetail.declarations?.[field]?.value ?? null;
  }
}

export function reviewValueLimit(field: ExtractionField): number {
  return field === "SHEET_NUMBER" || field === "PARCEL_NUMBER" ? 30 : 255;
}

export function proposedReviewValue(field: ExtractionField, candidate: ExtractionCandidate): string {
  if (candidate.normalizedValue !== null) return candidate.normalizedValue;
  // Thiếu diện tích chuẩn hóa có thể do chưa rõ đơn vị hoặc dấu phân cách.
  if (field === "DECLARED_AREA_M2") return "";
  return candidate.originalValue;
}

type ReviewValue = { value: string } | { error: string };

export function validateReviewValue(field: ExtractionField, input: string): ReviewValue {
  const value = input.trim();
  if (!value) return { error: "Nhập giá trị cần xác nhận." };
  if (value.includes("\0")) return { error: "Giá trị chứa ký tự không hợp lệ." };
  const limit = reviewValueLimit(field);
  if (value.length > limit) return { error: "Giá trị tối đa " + limit + " ký tự." };
  if (field !== "DECLARED_AREA_M2") return { value };

  // Dùng cùng định dạng và cách chuẩn hóa diện tích như CORE-03.
  if (!/^\d+(?:[.,]\d+)?$/u.test(value) || !/[1-9]/u.test(value)) {
    return { error: "Diện tích khai báo phải là số lớn hơn 0, tính bằng m²." };
  }
  const [integer, fraction] = value.split(/[.,]/u);
  const normalizedInteger = integer.replace(/^0+(?=\d)/u, "");
  const normalizedFraction = fraction?.replace(/0+$/u, "");
  return { value: normalizedFraction ? normalizedInteger + "." + normalizedFraction : normalizedInteger };
}
