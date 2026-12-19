import type { CaseDetail, SavedDeclaration } from "../appraisal/appraisalApi";
import type { CaseDocumentRegion } from "../document/CaseDocumentsPanel";
import type { EvidenceSelection } from "../document/EvidenceViewer";
import type { Parcel, ParcelAttribute, ParcelAttributes, SurveyParcel } from "../gis/mapApi";

export type ReconciliationStatus = "MATCH" | "MISMATCH" | "MISSING" | "UNVERIFIED";

export const historicalPeriods = [
  { code: "CADASTRAL_1997", label: "Năm 1997" },
  { code: "CADASTRAL_2014", label: "Năm 2014" },
] as const;

type HistoricalPeriod = typeof historicalPeriods[number]["code"];
type AttributeField = "landUser" | "landType" | "ledgerArea";
type IdentifierField = "sheetNumber" | "parcelNumber";
type Value = string | number | null;

export type HistoricalSource =
  | { caseId: string; correspondence: "UNVERIFIED" }
  | {
    caseId: string;
    correspondence: "CONFIRMED";
    datasetVersionId: string;
    parcel: Pick<Parcel, "id" | "sheetNumber" | "parcelNumber">;
    // Truyền dữ liệu thuộc tính của đúng phiên bản và ID thửa ở trên.
    attributes?: ParcelAttributes;
    attributeCodes?: Partial<Record<AttributeField, ParcelAttribute["code"]>>;
  };

export interface ReconciliationInput {
  caseDetail: Pick<CaseDetail, "id" | "revision" | "notes" | "sheetNumber" | "parcelNumber" | "declarations">;
  surveySources?: Partial<Record<HistoricalPeriod, SurveyParcel>>;
  historicalSources?: Partial<Record<HistoricalPeriod, HistoricalSource>>;
  // Dùng phiên bản của định danh khai báo đã xác nhận.
  declaredIdentifierVersionId?: string;
  declaredLandTypeCodes?: ReadonlySet<string>;
}

export interface Comparison {
  value: Value;
  status: ReconciliationStatus;
  evidence?: EvidenceSelection[];
  note?: string;
  surveyField?: SurveyParcel["fields"][number];
  difference?: { squareMeters: number; percent: number | null };
}

const fields = [
  { key: "sheetNumber", label: "Số tờ bản đồ" },
  { key: "parcelNumber", label: "Số thửa đất" },
  { key: "landUser", label: "Người sử dụng đất", declaration: "LAND_USER" },
  { key: "landType", label: "Mã loại đất", declaration: "LAND_TYPE" },
  { key: "ledgerArea", label: "Diện tích khai báo / sổ mục kê (m²)", declaration: "DECLARED_AREA_M2" },
] as const;

type ConfirmedSource = Extract<HistoricalSource, { correspondence: "CONFIRMED" }>;

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() || null;
}

function normalizeName(value: string) {
  return value.replace(/\s+/gu, " ").toLocaleLowerCase("vi").normalize("NFC");
}

function positiveArea(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function declaredArea(value: string | null): number | null {
  if (value === null || !/^\d+(?:\.\d+)?$/u.test(value)) return null;
  return positiveArea(Number(value));
}

function declarationRegion(declaration: SavedDeclaration | undefined): CaseDocumentRegion | null {
  if (!declaration?.documentId || !declaration.sourceRegionId) return null;
  return { documentId: declaration.documentId, regionId: declaration.sourceRegionId };
}

function compareIdentifier(
  field: IdentifierField, declared: string | null, source: ConfirmedSource, declaredVersionId?: string,
): Comparison {
  const value = cleanText(source.parcel[field]);
  if (declared === null || value === null) return { value, status: "MISSING" };
  if (source.datasetVersionId !== declaredVersionId) {
    return { value, status: "UNVERIFIED", note: "Chưa có định danh khai báo được xác nhận cho phiên bản này." };
  }
  return { value, status: declared === value ? "MATCH" : "MISMATCH" };
}

function evidenceFor(attributes: ParcelAttribute[], source: ConfirmedSource): EvidenceSelection[] {
  return attributes.flatMap(attribute => {
    const attributeId = attribute.id;
    if (!attributeId || attribute.state !== "VERIFIED") return [];
    return attribute.evidence.map(link => ({
      linkId: link.id,
      attributeId,
      parcelVersionId: source.parcel.id,
      datasetVersionId: source.datasetVersionId,
    }));
  });
}

function compareAttribute(
  field: AttributeField, declared: string | null, source: ConfirmedSource, landTypeCodes?: ReadonlySet<string>,
): Comparison {
  const code = source.attributeCodes?.[field];
  if (!code) return { value: null, status: "MISSING", note: "Chưa xác định mã thuộc tính nguồn." };
  const candidates = source.attributes?.attributes.filter(attribute => attribute.code === code) ?? [];
  const evidence = evidenceFor(candidates, source);
  // Cần một giá trị đã xác minh để tránh tự chọn giữa nhiều bản ghi.
  const verified = candidates.filter(attribute => attribute.state === "VERIFIED");
  if (verified.length > 1 || candidates.some(attribute => attribute.state === "UNVERIFIED")) {
    return { value: null, status: "UNVERIFIED", evidence, note: "Cần xác minh giá trị nguồn áp dụng." };
  }
  const [attribute] = verified;
  if (!attribute) return { value: null, status: "MISSING" };
  if (attribute.assertionType !== "DOCUMENT_RECORDED") {
    return { value: null, status: "UNVERIFIED", note: "Chưa xác định được giá trị ghi trong tài liệu." };
  }
  if (field === "ledgerArea") {
    if (attribute.unit !== "m²" && attribute.unit !== "m2") {
      return { value: null, status: "UNVERIFIED", evidence, note: "Chưa xác nhận đơn vị nguồn là m²." };
    }
    const value = positiveArea(attribute.value);
    const baseline = declaredArea(declared);
    if (value === null || baseline === null) return { value, status: "MISSING", evidence };
    const squareMeters = Math.abs(value - baseline);
    const percent = squareMeters / baseline * 100;
    return {
      value,
      status: value === baseline ? "MATCH" : "MISMATCH",
      evidence,
      difference: { squareMeters, percent: Number.isFinite(percent) ? percent : null },
    };
  }
  const value = cleanText(attribute.value);
  if (value === null || declared === null) return { value, status: "MISSING", evidence };
  if (field === "landType" && !landTypeCodes?.has(declared)) {
    return { value, status: "UNVERIFIED", evidence, note: "Chưa xác nhận khai báo là mã loại đất." };
  }
  const matches = field === "landUser" ? normalizeName(value) === normalizeName(declared) : value === declared;
  return { value, status: matches ? "MATCH" : "MISMATCH", evidence };
}

const surveyCodes = {
  sheetNumber: ["REGISTER_SHEET_NUMBER"],
  parcelNumber: ["REGISTER_PARCEL_NUMBER", "PARCEL_NUMBER"],
  landUser: ["REGISTER_LAND_USER", "LAND_USER"],
  landType: ["REGISTER_CURRENT_LAND_TYPE", "LAND_TYPE"],
  ledgerArea: ["REGISTER_CURRENT_AREA_M2", "RECORDED_AREA"],
} as const;

export function reconcile(input: ReconciliationInput) {
  const { caseDetail, historicalSources, surveySources, declaredIdentifierVersionId, declaredLandTypeCodes } = input;
  const periods = historicalPeriods.map(period => {
    const supplied = historicalSources?.[period.code];
    const source = supplied?.caseId === caseDetail.id ? supplied : undefined;
    const geometryArea = source?.correspondence === "CONFIRMED"
      ? positiveArea(source.attributes?.computedAreaM2)
      : null;
    return { ...period, source, geometryArea };
  });
  const rows = fields.map(field => {
    let declaration: SavedDeclaration | undefined;
    let declared: string | null;
    if ("declaration" in field) {
      declaration = caseDetail.declarations?.[field.declaration];
      declared = cleanText(declaration?.value);
    } else {
      declared = cleanText(caseDetail[field.key]);
    }
    const comparisons = periods.map(({ source, code }): Comparison => {
      if (!source || source.correspondence === "UNVERIFIED") {
        const parcel = surveySources?.[code];
        if (parcel) {
          const codes: readonly string[] = surveyCodes[field.key];
          const surveyField = parcel.fields.find(item => codes.includes(item.code));
          const value = surveyField?.value ?? (field.key === "sheetNumber" ? parcel.sheet
            : field.key === "parcelNumber" ? parcel.parcel : null);
          return { value, surveyField, status: value == null || declared == null ? "MISSING" : "UNVERIFIED",
            note: value ? "Chưa xác minh liên hệ với hồ sơ." : undefined };
        }
      }
      if (!source) return { value: null, status: "MISSING", note: "Chưa có thửa tương ứng." };
      if (source.correspondence === "UNVERIFIED") {
        return { value: null, status: "UNVERIFIED", note: "Chưa xác minh thửa tương ứng." };
      }
      if ("declaration" in field) return compareAttribute(field.key, declared, source, declaredLandTypeCodes);
      return compareIdentifier(field.key, declared, source, declaredIdentifierVersionId);
    });
    return { key: field.key, label: field.label, declared, region: declarationRegion(declaration), comparisons };
  });
  return { periods, rows };
}
