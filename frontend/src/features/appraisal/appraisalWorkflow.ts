import type { WorkingField, WorkingPdf, WorkingReview } from "../extraction/extractionApi";
import { intakeComparisonKey, proposedReviewValue, validateReviewValue } from "../extraction/extractionReview";
import type { CaseDetail, CaseForm, IntakeDetails, LandTypeArea } from "./appraisalApi";

export interface ParcelReference {
  sheetNumber: string;
  parcelNumber: string;
}

export interface ManualDraft {
  title: string;
  applicantName: string;
  applicantAddress: string;
  sheetNumber: string;
  parcelNumber: string;
  sharedUsers: string;
  parcels1997: ParcelReference[];
  parcels2014: ParcelReference[];
  parcelAddress: string;
  declaredArea: string;
  landType: string;
  landTypeRows?: LandTypeArea[];
  landUser: string;
  landOrigin: string;
  firstUse: string;
  landHistory: string;
  dwelling: string;
  structures: string;
  buildingArea: string;
  floors: string;
  propertyDetails: string;
  notes: string;
}

const emptyDraft: ManualDraft = {
  title: "", applicantName: "", applicantAddress: "", sheetNumber: "", parcelNumber: "", sharedUsers: "",
  parcels1997: [], parcels2014: [], parcelAddress: "", declaredArea: "", landType: "", landUser: "",
  landOrigin: "", firstUse: "", landHistory: "", dwelling: "", structures: "",
  buildingArea: "", floors: "", propertyDetails: "", notes: "",
};

type Stage = "EARTH_ARRIVAL" | "WELCOME" | "INTAKE_METHOD" | "DOCUMENT_UPLOAD" | "DOCUMENT_EXTRACTION" | "FIELD_REVIEW"
  | "COORDINATE_REVIEW" | "SPATIAL_ANALYSIS" | "APPRAISAL_WORKSPACE" | "CASE_LIBRARY" | "MAP_EXPLORE";
interface Workflow {
  stage: Stage;
  caseId: string | null;
  draft: ManualDraft;
  method: "PDF" | "MANUAL" | null;
}
type Action =
  | { type: "WELCOME" | "START" | "MANUAL" | "PDF" | "REVIEW" | "COORDINATES" | "ANALYZED" | "BACK" | "LIBRARY" | "CLOSE" | "EXPLORE" }
  | { type: "DRAFT"; draft: ManualDraft }
  | { type: "PDF_READY"; draft: ManualDraft }
  | { type: "FROM_MAP"; draft: ManualDraft }
  | { type: "RESUME"; item: CaseDetail; draft: ManualDraft }
  | { type: "DRAFT_STORED"; id: string | null }
  | { type: "DOCUMENT_BUSY"; busy: boolean }
  | { type: "OPEN_CASE"; id: string | null }
  | { type: "SAVED"; id: string; analyze: boolean };

export function initialWorkflow(caseId: string | null, welcome: boolean): Workflow {
  let stage: Stage = "MAP_EXPLORE";
  if (caseId) stage = "APPRAISAL_WORKSPACE";
  else if (welcome) stage = "EARTH_ARRIVAL";
  return { stage, caseId, draft: emptyDraft, method: null };
}

export function appraisalWorkflow(state: Workflow, action: Action): Workflow {
  switch (action.type) {
    case "WELCOME": return { ...state, stage: "WELCOME" };
    case "FROM_MAP": return { stage: "FIELD_REVIEW", draft: action.draft, caseId: null, method: "MANUAL" };
    case "RESUME": return { caseId: action.item.id, draft: action.draft, method: "MANUAL",
      stage: action.item.resumeStep === "FIELD_REVIEW" ? "FIELD_REVIEW" : "COORDINATE_REVIEW" };
    case "DRAFT_STORED": return { ...state, caseId: action.id };
    case "START":
      if (state.stage === "WELCOME" || state.stage === "CASE_LIBRARY") {
        return { stage: "INTAKE_METHOD", caseId: null, draft: emptyDraft, method: null };
      }
      return state;
    case "MANUAL":
      return state.stage === "INTAKE_METHOD" ? { ...state, stage: "FIELD_REVIEW", method: "MANUAL" } : state;
    case "PDF":
      return state.stage === "INTAKE_METHOD" ? { ...state, stage: "DOCUMENT_UPLOAD", method: "PDF" } : state;
    case "DOCUMENT_BUSY":
      if (state.stage !== "DOCUMENT_UPLOAD" && state.stage !== "DOCUMENT_EXTRACTION") return state;
      return { ...state, stage: action.busy ? "DOCUMENT_EXTRACTION" : "DOCUMENT_UPLOAD" };
    case "REVIEW":
      return state.stage === "DOCUMENT_UPLOAD" ? { ...state, stage: "FIELD_REVIEW" } : state;
    case "PDF_READY":
      return state.stage === "DOCUMENT_UPLOAD" || state.stage === "DOCUMENT_EXTRACTION"
        ? { ...state, stage: "FIELD_REVIEW", draft: action.draft } : state;
    case "COORDINATES":
      return state.stage === "FIELD_REVIEW" ? { ...state, stage: "COORDINATE_REVIEW" } : state;
    case "ANALYZED":
      return state.stage === "SPATIAL_ANALYSIS" ? { ...state, stage: "APPRAISAL_WORKSPACE" } : state;
    case "DRAFT":
      return state.stage === "FIELD_REVIEW" || state.stage === "DOCUMENT_UPLOAD" || state.stage === "DOCUMENT_EXTRACTION"
        ? { ...state, draft: action.draft } : state;
    case "BACK":
      if (state.stage === "COORDINATE_REVIEW") return { ...state, stage: "FIELD_REVIEW" };
      if (state.stage === "FIELD_REVIEW") {
        return { ...state, stage: state.method === "PDF" ? "DOCUMENT_UPLOAD" : "INTAKE_METHOD" };
      }
      if (state.stage === "DOCUMENT_UPLOAD") return { ...state, stage: "INTAKE_METHOD" };
      if (state.stage === "INTAKE_METHOD") return { ...state, stage: "WELCOME" };
      return state;
    case "LIBRARY": return { ...state, stage: "CASE_LIBRARY" };
    case "CLOSE": return { ...state, stage: state.caseId ? "APPRAISAL_WORKSPACE" : "MAP_EXPLORE" };
    case "EXPLORE": return { ...state, stage: "MAP_EXPLORE", caseId: null };
    case "OPEN_CASE":
      return { ...state, caseId: action.id, stage: action.id ? "APPRAISAL_WORKSPACE" : "MAP_EXPLORE" };
    case "SAVED":
      return { stage: action.analyze ? "SPATIAL_ANALYSIS" : "APPRAISAL_WORKSPACE",
        caseId: action.id, draft: emptyDraft, method: null };
  }
}

function optional(value: string) {
  return value.trim() || null;
}

function parcelReferences(rows: ParcelReference[], year: number) {
  const complete: ParcelReference[] = [];
  const keys = new Set<string>();
  for (const row of rows) {
    const sheetNumber = row.sheetNumber.trim();
    const parcelNumber = row.parcelNumber.trim();
    if (!sheetNumber && !parcelNumber) continue;
    if (!sheetNumber || !parcelNumber) throw new Error("Nhập đủ số tờ và số thửa năm " + year + ".");
    const key = JSON.stringify([sheetNumber, parcelNumber]);
    if (keys.has(key)) throw new Error("Tờ và thửa bị trùng trong năm " + year + ".");
    keys.add(key);
    complete.push({ sheetNumber, parcelNumber });
  }
  return complete;
}

function area(value: string, label: string) {
  const text = optional(value);
  if (!text) return null;
  const normalized = text.replace(",", ".");
  if (!/^\d{1,12}(\.\d{1,4})?$/.test(normalized) || Number(normalized) <= 0) {
    throw new Error(label + " phải lớn hơn 0 và có tối đa 4 chữ số thập phân.");
  }
  return normalized;
}

export function intakeLandTypeRows(draft: ManualDraft): LandTypeArea[] {
  const [first, ...remaining] = draft.landTypeRows ?? [];
  return [{ landType: draft.landType, areaM2: first?.areaM2 ?? null }, ...remaining];
}

function landTypesFromProposal(text: string): LandTypeArea[] {
  const number = String.raw`\d{1,12}(?:[.,]\s*\d{1,4})?`;
  const squareMetres = String.raw`\s*m\s*(?:\^?2|[²'’°?"”ĩộỷ])`;
  const land = String.raw`đất\s+\p{L}.*`;
  const areaFirst = new RegExp(String.raw`^(${number})${squareMetres}\s*(${land})$`, "iu");
  const typeFirst = new RegExp(String.raw`^(.+?)\s+(${number})${squareMetres}$`, "iu");
  const measuredType = String.raw`${number}${squareMetres}\s*đất\s`;
  const separator = new RegExp([
    String.raw`[;,]\s*(?:và\s+)?(?=đất\s)`,
    String.raw`(?:;|(?<!\d),|(?<=m\s*\^?2),)\s*(?:và\s+)?(?=${measuredType})`,
    String.raw`\s+và\s+(?=đất\s|${measuredType})`,
  ].join("|"), "iu");
  const declaration = text.split(/[;,]\s*(?:từ\s+thời\b|thời\s+điểm\b)/iu, 1)[0];
  return declaration.split(separator).map(part => {
    const entry = part.trim().replace(/[;,\s]+$/u, "");
    const leadingArea = areaFirst.exec(entry);
    const trailingArea = typeFirst.exec(entry);
    const rawArea = leadingArea?.[1] ?? trailingArea?.[2];
    const rawLand = leadingArea?.[2] ?? trailingArea?.[1] ?? entry;
    const landType = rawLand.trim().replace(/^(đất\s+ở)\s+tại(?=\s+(?:đô thị|nông thôn)(?:\s|$|[;,]))/iu, "$1");
    if (!rawArea) return { landType, areaM2: null };
    const checked = validateReviewValue("DECLARED_AREA_M2", rawArea.replace(/\s/gu, ""));
    return { landType, areaM2: "value" in checked ? checked.value : null };
  }).filter(row => row.landType.length > 0);
}

export function intakeLandAreaDiffers(draft: ManualDraft) {
  const rows = intakeLandTypeRows(draft).filter(row => row.landType.trim() || row.areaM2?.trim());
  if (rows.length === 0 || rows.some(row => !row.landType.trim() || !row.areaM2?.trim())) return false;
  try {
    const total = area(draft.declaredArea, "Tổng diện tích");
    if (!total) return false;
    // Compare decimal areas at the same precision to avoid floating-point rounding.
    const units = (value: string) => {
      const [whole, fraction = ""] = value.split(".");
      return BigInt(whole + fraction.padEnd(4, "0"));
    };
    const sum = rows.reduce((value, row) => value + units(area(row.areaM2 ?? "", "Diện tích từng loại đất") ?? "0"), 0n);
    return sum !== units(total);
  } catch {
    return false;
  }
}

export function draftFromCase(item: CaseDetail): ManualDraft {
  const intake = item.intake;
  const identifiers = { sheetNumber: item.sheetNumber ?? "", parcelNumber: item.parcelNumber ?? "" };
  if (intake?.pendingReview) return { ...emptyDraft, ...identifiers, ...intake.pendingReview };
  const declaredArea = item.declarations?.DECLARED_AREA_M2?.value ?? "";
  const legacyLandType = item.declarations?.LAND_TYPE?.value ?? "";
  const landTypeRows = intake?.landTypes ?? (legacyLandType ? [{ landType: legacyLandType, areaM2: declaredArea || null }] : []);
  return {
    ...emptyDraft, ...identifiers, title: item.title, notes: item.notes ?? "",
    applicantName: intake?.applicantName ?? "", applicantAddress: intake?.applicantAddress ?? "",
    sharedUsers: intake?.sharedUsers?.join("\n") ?? "", parcels1997: intake?.parcels1997 ?? [],
    parcels2014: intake?.parcels2014 ?? [], parcelAddress: intake?.parcelAddress ?? "",
    landOrigin: intake?.landOrigin ?? "", firstUse: intake?.firstUse ?? "", landHistory: intake?.landHistory ?? "",
    dwelling: intake?.dwelling ?? "", structures: intake?.structures ?? "",
    buildingArea: intake?.buildingAreaM2?.toString() ?? "", floors: intake?.floors?.toString() ?? "",
    propertyDetails: intake?.propertyDetails ?? "",
    declaredArea, landTypeRows, landType: landTypeRows[0]?.landType ?? "",
    landUser: item.declarations?.LAND_USER?.value ?? "",
  };
}

export function draftFromMap(sheet: string | null, parcel: string | null, historic: boolean): ManualDraft {
  const draft = { ...emptyDraft };
  if (sheet && parcel) {
    const row = { sheetNumber: sheet, parcelNumber: parcel };
    if (historic) draft.parcels1997 = [row];
    else draft.parcels2014 = [row];
  }
  return draft;
}

export function manualCaseForm(draft: ManualDraft): CaseForm {
  const name = optional(draft.applicantName);
  if (!name) throw new Error("Nhập họ và tên người đăng ký.");
  const title = optional(draft.title) ?? ("Hồ sơ " + name).slice(0, 255);
  const areaValue = area(draft.declaredArea, "Tổng diện tích");
  const landTypes = intakeLandTypeRows(draft).flatMap((row, index) => {
    const landType = optional(row.landType);
    const areaM2 = area(row.areaM2 ?? "", "Diện tích loại đất dòng " + (index + 1));
    if (!landType && areaM2) throw new Error("Nhập loại đất ở dòng " + (index + 1) + ".");
    if (!landType) return [];
    return [{ landType, areaM2 }];
  });
  const buildingArea = area(draft.buildingArea, "Diện tích xây dựng");
  const floors = optional(draft.floors);
  if (floors && (!/^\d{1,4}$/.test(floors) || Number(floors) <= 0)) {
    throw new Error("Số tầng phải là số nguyên dương, tối đa 4 chữ số.");
  }
  const sharedUsers = draft.sharedUsers.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (sharedUsers.length > 40 || sharedUsers.some(name => name.length > 255)) {
    throw new Error("Nhập tối đa 40 người sử dụng chung và tối đa 255 ký tự mỗi dòng.");
  }
  const intake: IntakeDetails = {
    applicantName: name, applicantAddress: optional(draft.applicantAddress), sharedUsers,
    parcels1997: parcelReferences(draft.parcels1997, 1997),
    parcels2014: parcelReferences(draft.parcels2014, 2014),
    parcelAddress: optional(draft.parcelAddress), landOrigin: optional(draft.landOrigin),
    firstUse: optional(draft.firstUse), landHistory: optional(draft.landHistory),
    dwelling: optional(draft.dwelling), structures: optional(draft.structures),
    buildingAreaM2: buildingArea === null ? null : Number(buildingArea),
    floors: floors === null ? null : Number(floors), propertyDetails: optional(draft.propertyDetails), landTypes,
  };
  const declarations: CaseForm["declarations"] = {};
  if (landTypes.length === 1) declarations.LAND_TYPE = { value: landTypes[0].landType };
  const landUser = optional(draft.landUser);
  if (landUser) declarations.LAND_USER = { value: landUser };
  if (areaValue) declarations.DECLARED_AREA_M2 = { value: areaValue };
  return {
    title, notes: optional(draft.notes), status: "DRAFT", intake, declarations,
    sheetNumber: optional(draft.sheetNumber), parcelNumber: optional(draft.parcelNumber),
    activeMapVersionId: null, selectedParcelVersionId: null, coordinates: null,
  };
}

export const intakeReviewFields: Partial<Record<WorkingField, keyof Omit<ManualDraft, "parcels1997" | "parcels2014" | "landTypeRows">>> = {
  APPLICANT_NAME: "applicantName", APPLICANT_ADDRESS: "applicantAddress", SHARED_USER: "sharedUsers",
  SHEET_NUMBER: "sheetNumber", PARCEL_NUMBER: "parcelNumber",
  PARCEL_ADDRESS: "parcelAddress", DECLARED_AREA_M2: "declaredArea", LAND_TYPE: "landType", LAND_USER: "landUser",
  LAND_ORIGIN: "landOrigin", FIRST_USE: "firstUse", LAND_HISTORY: "landHistory", DWELLING: "dwelling",
  STRUCTURES: "structures", BUILDING_AREA_M2: "buildingArea", FLOORS: "floors", PROPERTY_DETAILS: "propertyDetails",
};

export function clearIntakeField(draft: ManualDraft, field: WorkingField) {
  const key = intakeReviewFields[field];
  if (key) draft[key] = "";
  if (field === "LAND_TYPE") draft.landTypeRows = [];
}

function rowsKey(year: 1997 | 2014) {
  return year === 1997 ? "parcels1997" : "parcels2014";
}

export function parcelReviewColumn(field: WorkingReview["field"]) {
  if (field === "SHEET_NUMBER") return "sheetNumber";
  if (field === "PARCEL_NUMBER") return "parcelNumber";
  return null;
}

export function applyIntakeReview(draft: ManualDraft, review: WorkingReview): ManualDraft {
  const column = parcelReviewColumn(review.field);
  if (column && review.intakeYear && review.intakeRow !== undefined) {
    const key = rowsKey(review.intakeYear);
    const rows = [...draft[key]];
    const index = review.intakeRow;
    if (index > rows.length || index >= 50) return draft;
    rows[index] = { ...(rows[index] ?? { sheetNumber: "", parcelNumber: "" }), [column]: review.value };
    return { ...draft, [key]: rows };
  }
  if (review.field === "COORDINATES") return draft;
  if (review.field === "LAND_TYPE") {
    const rows = landTypesFromProposal(review.value);
    const first = rows[0];
    if (!first) return draft;
    return { ...draft, landType: first.landType, landTypeRows: rows };
  }
  const name = intakeReviewFields[review.field];
  if (!name) return draft;
  if (name !== "sharedUsers") return { ...draft, [name]: review.value };
  const values = draft.sharedUsers.split("\n").filter(line => line.trim());
  if (!values.includes(review.value)) values.push(review.value);
  return { ...draft, sharedUsers: values.join("\n") };
}

export function reviewMatchesDraft(review: WorkingReview, draft: ManualDraft) {
  const column = parcelReviewColumn(review.field);
  if (column && review.intakeYear && review.intakeRow !== undefined) {
    return draft[rowsKey(review.intakeYear)][review.intakeRow]?.[column].trim() === review.value;
  }
  if (review.field === "COORDINATES") return true;
  if (review.field === "LAND_TYPE") {
    const expected = landTypesFromProposal(review.value);
    const actual = intakeLandTypeRows(draft);
    return expected.length === actual.length && expected.every((row, index) => row.landType === actual[index].landType.trim()
      && (row.areaM2 === null || row.areaM2 === actual[index].areaM2));
  }
  const name = intakeReviewFields[review.field];
  if (!name) return false;
  if (name === "sharedUsers") return draft.sharedUsers.split("\n").some(line => line.trim() === review.value);
  return draft[name].trim() === review.value;
}

export function linkedIntakeReviews(reviews: WorkingReview[], draft: ManualDraft): WorkingReview[] {
  const singleLandType = intakeLandTypeRows(draft).filter(row => row.landType.trim()).length === 1;
  return reviews.filter(review => (review.field !== "LAND_TYPE"
    || singleLandType && intakeComparisonKey("LAND_TYPE", review.value) === intakeComparisonKey("LAND_TYPE", draft.landType))
    && reviewMatchesDraft(review, draft)).map(review => {
    if (!review.intakeYear || review.intakeRow === undefined) return review;
    const preceding = draft[rowsKey(review.intakeYear)].slice(0, review.intakeRow);
    const index = preceding.filter(row => row.sheetNumber.trim() && row.parcelNumber.trim()).length;
    return { ...review, intakeRow: index };
  });
}

export interface IntakeSuggestion {
  review: WorkingReview;
  documentName: string;
  page: number;
  originalValue: string;
  value: string | null;
  pageCategory?: string;
  bounds?: number[] | null;
}

const registrationPages = new Set(["REGISTRATION", "FORM_15A"]);
const mapPages = new Set(["MEASUREMENT", "MAP_EXTRACT"]);
const registrationFields = new Set<WorkingField>([
  "APPLICANT_NAME", "APPLICANT_ADDRESS", "SHARED_USER", "LAND_USER", "PARCEL_ADDRESS", "LAND_TYPE",
  "DECLARED_AREA_M2", "LAND_ORIGIN", "FIRST_USE", "LAND_HISTORY", "DWELLING", "STRUCTURES",
  "BUILDING_AREA_M2", "FLOORS", "PROPERTY_DETAILS",
]);
const originFields = new Set<WorkingField>(["LAND_ORIGIN", "FIRST_USE", "LAND_HISTORY"]);
const assetFields = new Set<WorkingField>(["DWELLING", "STRUCTURES", "BUILDING_AREA_M2", "FLOORS", "PROPERTY_DETAILS"]);

const feeFields = new Set<WorkingField>(["PARCEL_ADDRESS", "DECLARED_AREA_M2", "LAND_TYPE"]);

function isRegistrationSource(suggestion: IntakeSuggestion) {
  return registrationPages.has(suggestion.pageCategory ?? "");
}

function sourceCanPrefill(suggestion: IntakeSuggestion) {
  const field = suggestion.review.field;
  if (field === "COORDINATES") return false;
  if (field === "LAND_ORIGIN") return isRegistrationSource(suggestion);
  // Older sessions did not return page classification.
  const category = suggestion.pageCategory;
  if (!category) return true;
  if (category === "REGISTRATION_FEE") return feeFields.has(field);
  if (parcelReviewColumn(field)) return registrationPages.has(category) || mapPages.has(category);
  if (registrationPages.has(category)) return registrationFields.has(field);
  if (category === "LAND_ORIGIN") return originFields.has(field);
  if (category === "LAND_ASSETS") return assetFields.has(field);
  return false;
}

export function intakeSuggestions(documents: WorkingPdf[]): IntakeSuggestion[] {
  const suggestions: IntakeSuggestion[] = [];
  for (const document of documents) {
    const pageCategories = new Map<number, string>();
    for (const batch of document.batches) {
      for (const reading of batch.pageReadings ?? []) {
        if (!pageCategories.has(reading.page) || pageCategories.get(reading.page) === "UNDETERMINED") {
          pageCategories.set(reading.page, reading.category);
        }
      }
    }
    document.batches.forEach((batch, batchIndex) => batch.fields.forEach(finding => {
      if (!intakeReviewFields[finding.field] && !parcelReviewColumn(finding.field)) return;
      finding.candidates.forEach((candidate, item) => {
        if (candidate.documentId !== document.id || candidate.evidence.locatorType !== "PDF_REGION"
            || candidate.page !== candidate.evidence.locator.page || !Number.isInteger(candidate.page)
            || candidate.page < 1 || candidate.page > document.pageCount) return;
        const validation = validateReviewValue(finding.field, proposedReviewValue(finding.field, candidate));
        const value = "value" in validation ? validation.value : null;
        suggestions.push({
          review: { documentId: document.id, batch: batchIndex, item, field: finding.field,
            value: value ?? "", sourceRevision: document.sourceRevision },
          documentName: document.name, page: candidate.page, originalValue: candidate.originalValue,
          value, pageCategory: pageCategories.get(candidate.page), bounds: candidate.evidence.locator.bbox,
        });
      });
    }));
  }
  const registrationOrigins = suggestions.filter(item => item.review.field === "LAND_ORIGIN" && item.value
    && sourceCanPrefill(item));
  return suggestions.filter(item => {
    if (item.review.field !== "LAND_HISTORY" || !item.value) return true;
    const history = intakeComparisonKey("LAND_HISTORY", item.value);
    return !registrationOrigins.some(origin => origin.review.documentId === item.review.documentId
      && origin.page === item.page && intakeComparisonKey("LAND_ORIGIN", origin.value ?? "").includes(history));
  });
}

export function intakeFieldValues(field: WorkingField, suggestions: IntakeSuggestion[]) {
  const grouped = new Map<string, IntakeSuggestion[]>();
  for (const item of suggestions) {
    if (item.review.field !== field || item.value === null) continue;
    const key = intakeComparisonKey(field, item.value);
    if (!key) continue;
    const sameValue = grouped.get(key) ?? [];
    sameValue.push(item);
    grouped.set(key, sameValue);
  }
  return [...grouped.values()];
}

export type IntakeParcelPair = [sheet: IntakeSuggestion, parcel: IntakeSuggestion];

function sameParcelRow(left: IntakeSuggestion, right: IntakeSuggestion) {
  if (left.bounds?.length !== 4 || right.bounds?.length !== 4) return false;
  const [, leftTop, , leftBottom] = left.bounds;
  const [, rightTop, , rightBottom] = right.bounds;
  const overlap = Math.min(leftBottom, rightBottom) - Math.max(leftTop, rightTop);
  return overlap > 0 && overlap * 2 >= Math.min(leftBottom - leftTop, rightBottom - rightTop);
}

export function intakeParcelPairs(suggestions: IntakeSuggestion[]): IntakeParcelPair[] {
  const pages = new Map<string, IntakeSuggestion[]>();
  for (const suggestion of suggestions) {
    if (!suggestion.value || !parcelReviewColumn(suggestion.review.field)) continue;
    if (!sourceCanPrefill(suggestion) && suggestion.pageCategory !== "REGISTRATION_FEE") continue;
    const key = JSON.stringify([suggestion.review.documentId, suggestion.page]);
    const page = pages.get(key) ?? [];
    page.push(suggestion);
    pages.set(key, page);
  }
  const pairs: IntakeParcelPair[] = [];
  for (const page of pages.values()) {
    const sheets = intakeFieldValues("SHEET_NUMBER", page);
    const parcels = intakeFieldValues("PARCEL_NUMBER", page);
    if (sheets.length === 1 && parcels.length === 1) {
      pairs.push([sheets[0][0], parcels[0][0]]);
      continue;
    }
    const sheetChoices = sheets.flat();
    const parcelChoices = parcels.flat();
    for (const sheet of sheetChoices) {
      const matches = parcelChoices.filter(parcel => sameParcelRow(sheet, parcel));
      if (matches.length !== 1) continue;
      const [parcel] = matches;
      if (sheetChoices.filter(other => sameParcelRow(other, parcel)).length === 1
          && !pairs.some(([before, after]) => before.page === sheet.page && before.review.documentId === sheet.review.documentId
            && before.value === sheet.value && after.value === parcel.value)) {
        pairs.push([sheet, parcel]);
      }
    }
  }
  const classified = pairs.filter(([sheet]) => sheet.pageCategory && sheet.pageCategory !== "UNDETERMINED");
  return classified.length ? classified : pairs;
}

function isApplicantOrIdentifier(field: WorkingReview["field"]) {
  return field === "APPLICANT_NAME" || field === "APPLICANT_ADDRESS" || parcelReviewColumn(field) !== null;
}

export function scopedIntakeSuggestions(draft: ManualDraft, suggestions: IntakeSuggestion[]) {
  const pairs = intakeParcelPairs(suggestions);
  const pageKey = (source: IntakeSuggestion) => JSON.stringify([source.review.documentId, source.page]);
  const subjectsByPage = new Map<string, Set<string>>();
  const subjectsByDocument = new Map<string, Set<string>>();
  const subjects = new Set<string>();
  const registrationSubjects = new Set<string>();
  for (const [sheet, parcel] of pairs) {
    const identity = JSON.stringify([sheet.value, parcel.value]);
    const key = pageKey(sheet);
    const pageSubjects = subjectsByPage.get(key) ?? new Set<string>();
    pageSubjects.add(identity);
    subjectsByPage.set(key, pageSubjects);
    if (sheet.pageCategory === "REGISTRATION_FEE") continue;
    const documentSubjects = subjectsByDocument.get(sheet.review.documentId) ?? new Set<string>();
    documentSubjects.add(identity);
    subjectsByDocument.set(sheet.review.documentId, documentSubjects);
    subjects.add(identity);
    if (isRegistrationSource(sheet)) registrationSubjects.add(identity);
  }

  const registrationPropertyPages = new Set(suggestions.filter(item => item.value && isRegistrationSource(item)
    && !isApplicantOrIdentifier(item.review.field)).map(pageKey));
  const propertyDocs = new Set(suggestions.filter(item => item.value && !isApplicantOrIdentifier(item.review.field)
    && item.pageCategory !== "REGISTRATION_FEE").map(item => item.review.documentId));
  const selected = draft.sheetNumber.trim() && draft.parcelNumber.trim()
    ? JSON.stringify([draft.sheetNumber.trim(), draft.parcelNumber.trim()]) : null;
  const preferredSubjects = registrationSubjects.size ? registrationSubjects : subjects;
  const target = selected ?? (preferredSubjects.size === 1 ? [...preferredSubjects][0] : null);
  return suggestions.filter(item => {
    if (isApplicantOrIdentifier(item.review.field)) return true;
    const page = subjectsByPage.get(pageKey(item));
    if (item.pageCategory === "REGISTRATION_FEE") return target !== null && page?.size === 1 && page.has(target);
    if (page && target !== null) return page.size === 1 && page.has(target);
    // Preserve the declaration on the only registration page while other documents disagree.
    if (isRegistrationSource(item) && registrationPropertyPages.size === 1 && !selected) return true;
    if (!subjects.size && propertyDocs.size <= 1) return true;
    if (target === null || page) return false;
    const document = subjectsByDocument.get(item.review.documentId);
    return document?.size === 1 && document.has(target);
  });
}

export function prefillIntake(draft: ManualDraft, suggestions: IntakeSuggestion[]) {
  const relevant = scopedIntakeSuggestions(draft, suggestions);
  const parcelPairs = intakeParcelPairs(relevant);
  const hasRegistrationPair = parcelPairs.some(([sheet]) => isRegistrationSource(sheet));
  const currentPairs = hasRegistrationPair
    ? parcelPairs.filter(([sheet]) => isRegistrationSource(sheet) || sheet.pageCategory === "REGISTRATION_FEE")
    : parcelPairs;
  const identifierSources = new Set(currentPairs.flat());
  const unmatchedRegistrationIds = !hasRegistrationPair
    ? relevant.filter(item => item.value && isRegistrationSource(item) && parcelReviewColumn(item.review.field))
    : [];
  const groups = new Map<WorkingField, IntakeSuggestion[][]>();
  for (const field of Object.keys(intakeReviewFields) as WorkingField[]) {
    const identifiers = parcelReviewColumn(field) !== null;
    const registered = !identifiers && relevant.filter(item =>
      item.review.field === field && item.value !== null && isRegistrationSource(item));
    let sources = relevant;
    if (identifiers && unmatchedRegistrationIds.length) sources = unmatchedRegistrationIds;
    else if (identifiers && parcelPairs.length) sources = relevant.filter(item => identifierSources.has(item));
    else if (registered && registered.length) sources = registered;
    groups.set(field, intakeFieldValues(field, sources));
  }
  const reviews: WorkingReview[] = [];
  let proposed = draft;
  for (const [field, choices] of groups) {
    const key = intakeReviewFields[field];
    let values = choices;
    if (field === "LAND_TYPE" && choices.length > 1 && !draft.declaredArea.trim()) {
      const totals = groups.get("DECLARED_AREA_M2");
      if (totals?.length === 1) {
        values = choices.filter(([candidate]) => {
          const declared = totals[0].find(item => item.review.documentId === candidate.review.documentId
            && item.page === candidate.page && isRegistrationSource(item));
          if (!declared?.value || !candidate.value) return false;
          const rows = landTypesFromProposal(candidate.value);
          return rows.length > 1 && rows.every(row => row.areaM2 && /^đất\s/iu.test(row.landType))
            && !intakeLandAreaDiffers({ ...proposed, declaredArea: declared.value,
              landType: rows[0].landType, landTypeRows: rows });
        });
      }
    }
    if (!key || values.length !== 1) continue;
    let [sources] = values;
    sources = sources.filter(sourceCanPrefill);
    if (field === "SHEET_NUMBER" || field === "PARCEL_NUMBER") {
      const otherField = field === "SHEET_NUMBER" ? "PARCEL_NUMBER" : "SHEET_NUMBER";
      const other = groups.get(otherField);
      // Require the two identifiers on the same page for newly classified sources.
      sources = sources.filter(item => {
        if (other?.length !== 1) {
          const otherDraft = field === "SHEET_NUMBER" ? draft.parcelNumber : draft.sheetNumber;
          const competing = relevant.some(candidate => candidate.review.field === field && candidate.value
            && candidate.value !== item.value && (sourceCanPrefill(candidate) || candidate.pageCategory === "REGISTRATION_FEE"));
          return !item.pageCategory || (other?.length === 0 && !otherDraft.trim()
            && isRegistrationSource(item) && !competing);
        }
        return other[0].some(reference => sourceCanPrefill(reference) &&
          reference.review.documentId === item.review.documentId && reference.page === item.page);
      });
    }
    const first = sources[0];
    if (!first?.value) continue;
    if (field === "LAND_TYPE") {
      if (!intakeLandTypeRows(proposed).some(row => row.landType.trim() || row.areaM2?.trim())) {
        proposed = applyIntakeReview(proposed, first.review);
      }
      if (reviewMatchesDraft(first.review, proposed)) reviews.push(...sources.map(item => item.review));
      continue;
    }
    const canonical = intakeComparisonKey(field, first.value);
    if (proposed[key].trim()) {
      if (intakeComparisonKey(field, proposed[key]) !== canonical) continue;
    } else {
      proposed = applyIntakeReview(proposed, first.review);
    }
    for (const suggestion of sources) {
      reviews.push({ ...suggestion.review, value: proposed[key].trim() });
    }
  }
  return { draft: proposed, reviews };
}
