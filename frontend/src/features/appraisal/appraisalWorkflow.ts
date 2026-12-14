import type { WorkingField, WorkingPdf, WorkingReview } from "../extraction/extractionApi";
import { intakeComparisonKey, proposedReviewValue, validateReviewValue } from "../extraction/extractionReview";
import type { CaseDetail, CaseForm, IntakeDetails } from "./appraisalApi";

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
      if (state.stage === "WELCOME" || state.stage === "CASE_LIBRARY") return { ...state, caseId: null, draft: emptyDraft, stage: "INTAKE_METHOD" };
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
      return state.stage === "FIELD_REVIEW" || state.stage === "DOCUMENT_UPLOAD"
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

export function draftFromCase(item: CaseDetail): ManualDraft {
  const intake = item.intake;
  const identifiers = { sheetNumber: item.sheetNumber ?? "", parcelNumber: item.parcelNumber ?? "" };
  if (intake?.pendingReview) return { ...emptyDraft, ...identifiers, ...intake.pendingReview };
  return {
    ...emptyDraft, ...identifiers, title: item.title, notes: item.notes ?? "",
    applicantName: intake?.applicantName ?? "", applicantAddress: intake?.applicantAddress ?? "",
    sharedUsers: intake?.sharedUsers?.join("\n") ?? "", parcels1997: intake?.parcels1997 ?? [],
    parcels2014: intake?.parcels2014 ?? [], parcelAddress: intake?.parcelAddress ?? "",
    landOrigin: intake?.landOrigin ?? "", firstUse: intake?.firstUse ?? "", landHistory: intake?.landHistory ?? "",
    dwelling: intake?.dwelling ?? "", structures: intake?.structures ?? "",
    buildingArea: intake?.buildingAreaM2?.toString() ?? "", floors: intake?.floors?.toString() ?? "",
    propertyDetails: intake?.propertyDetails ?? "",
    declaredArea: item.declarations?.DECLARED_AREA_M2?.value ?? "",
    landType: item.declarations?.LAND_TYPE?.value ?? "", landUser: item.declarations?.LAND_USER?.value ?? "",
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
  const areaValue = area(draft.declaredArea, "Diện tích kê khai");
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
    floors: floors === null ? null : Number(floors), propertyDetails: optional(draft.propertyDetails),
  };
  const declarations: CaseForm["declarations"] = {};
  const landType = optional(draft.landType);
  if (landType) declarations.LAND_TYPE = { value: landType };
  const landUser = optional(draft.landUser);
  if (landUser) declarations.LAND_USER = { value: landUser };
  if (areaValue) declarations.DECLARED_AREA_M2 = { value: areaValue };
  return {
    title, notes: optional(draft.notes), status: "DRAFT", intake, declarations,
    sheetNumber: optional(draft.sheetNumber), parcelNumber: optional(draft.parcelNumber),
    activeMapVersionId: null, selectedParcelVersionId: null, coordinates: null,
  };
}

export const intakeReviewFields: Partial<Record<WorkingField, keyof Omit<ManualDraft, "parcels1997" | "parcels2014">>> = {
  APPLICANT_NAME: "applicantName", APPLICANT_ADDRESS: "applicantAddress", SHARED_USER: "sharedUsers",
  SHEET_NUMBER: "sheetNumber", PARCEL_NUMBER: "parcelNumber",
  PARCEL_ADDRESS: "parcelAddress", DECLARED_AREA_M2: "declaredArea", LAND_TYPE: "landType", LAND_USER: "landUser",
  LAND_ORIGIN: "landOrigin", FIRST_USE: "firstUse", LAND_HISTORY: "landHistory", DWELLING: "dwelling",
  STRUCTURES: "structures", BUILDING_AREA_M2: "buildingArea", FLOORS: "floors", PROPERTY_DETAILS: "propertyDetails",
};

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
  const name = intakeReviewFields[review.field];
  if (!name) return false;
  if (name === "sharedUsers") return draft.sharedUsers.split("\n").some(line => line.trim() === review.value);
  return draft[name].trim() === review.value;
}

export function linkedIntakeReviews(reviews: WorkingReview[], draft: ManualDraft): WorkingReview[] {
  return reviews.filter(review => reviewMatchesDraft(review, draft)).map(review => {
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
}

export function intakeSuggestions(documents: WorkingPdf[]): IntakeSuggestion[] {
  const suggestions: IntakeSuggestion[] = [];
  for (const document of documents) {
    document.batches.forEach((batch, batchIndex) => batch.fields.forEach(finding => {
      if (!intakeReviewFields[finding.field] && !parcelReviewColumn(finding.field)) return;
      finding.candidates.forEach((candidate, item) => {
        if (candidate.documentId !== document.id) return;
        const validation = validateReviewValue(finding.field, proposedReviewValue(finding.field, candidate));
        const value = "value" in validation ? validation.value : null;
        suggestions.push({
          review: { documentId: document.id, batch: batchIndex, item, field: finding.field,
            value: value ?? "", sourceRevision: document.sourceRevision },
          documentName: document.name, page: candidate.page, originalValue: candidate.originalValue,
          value,
        });
      });
    }));
  }
  return suggestions;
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

function isApplicantOrIdentifier(field: WorkingReview["field"]) {
  return field === "APPLICANT_NAME" || field === "APPLICANT_ADDRESS" || parcelReviewColumn(field) !== null;
}

export function scopedIntakeSuggestions(draft: ManualDraft, suggestions: IntakeSuggestion[]) {
  const identifiersByPage = new Map<string, { documentId: string; sheets: Set<string>; parcels: Set<string> }>();
  for (const item of suggestions) {
    const field = item.review.field;
    if ((field !== "SHEET_NUMBER" && field !== "PARCEL_NUMBER") || !item.value) continue;
    const key = JSON.stringify([item.review.documentId, item.page]);
    const page = identifiersByPage.get(key) ?? { documentId: item.review.documentId, sheets: new Set(), parcels: new Set() };
    if (field === "SHEET_NUMBER") page.sheets.add(item.value);
    else page.parcels.add(item.value);
    identifiersByPage.set(key, page);
  }

  const subjectsByDocument = new Map<string, Set<string>>();
  const subjectByPage = new Map<string, string>();
  const subjects = new Set<string>();
  for (const [pageKey, page] of identifiersByPage) {
    if (page.sheets.size !== 1 || page.parcels.size !== 1) continue;
    const identity = JSON.stringify([[...page.sheets][0], [...page.parcels][0]]);
    const documentSubjects = subjectsByDocument.get(page.documentId) ?? new Set<string>();
    documentSubjects.add(identity);
    subjectsByDocument.set(page.documentId, documentSubjects);
    subjectByPage.set(pageKey, identity);
    subjects.add(identity);
  }

  const propertyDocs = new Set(suggestions.filter(item => !isApplicantOrIdentifier(item.review.field) && item.value)
    .map(item => item.review.documentId));
  if (!subjects.size && propertyDocs.size <= 1) return suggestions;

  const selected = draft.sheetNumber.trim() && draft.parcelNumber.trim()
    ? JSON.stringify([draft.sheetNumber.trim(), draft.parcelNumber.trim()]) : null;
  // Một PDF có thể chứa nhiều thửa. Chỉ đối chiếu tự động các nguồn xác định được cùng một thửa.
  const target = selected && subjects.has(selected) ? selected
    : !selected && subjects.size === 1 ? [...subjects][0] : null;
  return suggestions.filter(item => {
    if (isApplicantOrIdentifier(item.review.field)) return true;
    if (target === null) return false;
    const page = subjectByPage.get(JSON.stringify([item.review.documentId, item.page]));
    if (page) return page === target;
    const document = subjectsByDocument.get(item.review.documentId);
    return document?.size === 1 && document.has(target);
  });
}

export function prefillIntake(draft: ManualDraft, suggestions: IntakeSuggestion[]) {
  const relevant = scopedIntakeSuggestions(draft, suggestions);
  const groups = new Map<WorkingField, IntakeSuggestion[][]>();
  for (const field of Object.keys(intakeReviewFields) as WorkingField[]) {
    groups.set(field, intakeFieldValues(field, relevant));
  }
  const reviews: WorkingReview[] = [];
  let proposed = draft;
  for (const [field, values] of groups) {
    const key = intakeReviewFields[field];
    if (!key || values.length !== 1) continue;
    let [sources] = values;
    if (field === "SHEET_NUMBER" || field === "PARCEL_NUMBER") {
      const other = groups.get(field === "SHEET_NUMBER" ? "PARCEL_NUMBER" : "SHEET_NUMBER");
      if (other?.length === 1) {
        // Hai số hiệu phải xuất hiện cùng trang của cùng tài liệu để tự điền thành cặp.
        sources = sources.filter(item => other[0].some(reference =>
          reference.review.documentId === item.review.documentId && reference.page === item.page));
      }
    }
    const first = sources[0];
    if (!first?.value) continue;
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
