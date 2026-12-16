import { useCallback, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState, type FormEvent } from "react";
import type { Geometry } from "geojson";
import { AssessmentSummary, type MapEvidencePosition } from "../assessment/AssessmentSummary";
import type { HistoricalSource } from "../assessment/reconcile";
import { CoreApiError, isExpiredSession, requestError } from "../../coreApi";
import { CaseDocumentsPanel, type CaseDocumentRegion } from "../document/CaseDocumentsPanel";
import { EvidenceViewer, MediaPreview, type EvidenceFit, type EvidenceSelection } from "../document/EvidenceViewer";
import { WorkingPdfPanel } from "../extraction/ExtractionPanel";
import { createWorkingSession, workingPdfPath, type WorkingPdf, type WorkingPdfBatch, type WorkingReview, type WorkingSession } from "../extraction/extractionApi";
import { reviewFieldLabels } from "../extraction/extractionReview";
import { MapCanvas } from "../gis/MapCanvas";
import { CadPilotMap, LocalScanVectorMap } from "../gis/CadPilotMap";
import { orderFromHeader, parseCoordinatePoints, projectedOrderLabel, reviewedCoordinateText } from "../gis/coordinateInput";
import { cadSources, loadCadLibrary, cadCoordinateOptions, parseCadCoordinates, sameCadTarget, type CadScan,
  type CadGroup, type CadPilot, type CadPoint } from "../gis/cadPilot";
import {
  findParcel, listMaps, mapOriginalPath, readAttributes, readScans, readSurveyParcel, readUnverifiedOriginals,
  readCadastralVectorMaps, readCadastralVectorParcel, readCadastralOverlap, intersectSurveyParcel,
  searchCadastral, searchSurveyHistory, surveyOriginalPath, surveyPreviewPath,
  type CadastralSearchHit, type CadastralOverlapHit, type CadastralVectorMap, type SurveyHistoryLine,
  type SurveyParcel, type SurveyIntersection,
  type CoordinateInput, type MapFeature, type MapOriginal,
  type MapGroup, type MapScan, type MapVersion, type Parcel, type ParcelAttributes,
} from "../gis/mapApi";
import { configuredCoordinateVersion, ParcelPanel, validateCoordinateOrders, type ParcelSelection } from "../gis/ParcelPanel";
import { AppraisalCaseList } from "./AppraisalCaseList";
import {
  analyzePlanning, analyzeWorkingPlanning, planningGroups, previewSpatial, readCase, readReviewHistory, saveCase, saveWorkingCase,
  type ArchivedReview, type SpatialPreviewGroup,
  type CaseDetail, type CaseForm, type DeclarationChanges,
  type DeclarationField, type PlanningAnalysis, type PlanningMapPosition, type PlanningVersions,
} from "./appraisalApi";
import { AtlasIcon } from "./AtlasIcons";
import { AtlasLayerPanel, AtlasSourceGlyph } from "./AtlasLayerPanel";
import { AtlasToolbar, type AtlasTask } from "./AtlasToolbar";
import "./appraisal.css";
import "./atlas.css";
import "./rebuild.css";
import { WorkspaceWelcome } from "./WorkspaceWelcome";
import { EarthArrival } from "./EarthArrival";
import { AppraisalIntake, IntakeSteps, SavedIntakeDetails } from "./AppraisalIntake";
import { applyIntakeReview, appraisalWorkflow, initialWorkflow, intakeReviewFields, intakeSuggestions, linkedIntakeReviews, prefillIntake, scopedIntakeSuggestions,
  clearIntakeField, draftFromCase, draftFromMap, manualCaseForm, reviewMatchesDraft, type ManualDraft } from "./appraisalWorkflow";
import { IntakeEvidenceDialog, type IntakeEvidenceSource } from "./IntakeEvidenceDialog";
import { IntakeCoordinateReview } from "./IntakeCoordinateReview";
import { CaseSpatialPanel } from "./CaseSpatialPanel";

const newCaseForm: CaseForm = {
  title: "", notes: null, sheetNumber: null, parcelNumber: null, status: "DRAFT",
  activeMapVersionId: null, selectedParcelVersionId: null, coordinates: null,
};

const declarationFields: readonly { key: DeclarationField; label: string }[] = [
  { key: "LAND_USER", label: "Người sử dụng đất" },
  { key: "LAND_TYPE", label: "Loại đất khai báo" },
  { key: "DECLARED_AREA_M2", label: "Diện tích khai báo (m²)" },
];

interface DeclarationDraft {
  value: string;
  source?: CaseDocumentRegion & { label: string };
  confirmed?: boolean;
}

type DeclarationDrafts = Partial<Record<DeclarationField, DeclarationDraft | null>>;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function caseFromUrl() {
  const id = new URLSearchParams(window.location.search).get("case");
  return id && uuid.test(id) ? id : null;
}

interface WorkspaceProps {
  busy: boolean;
  notice: string;
  onLogout: () => void;
  onSessionExpired: () => void;
  showWelcome?: boolean;
}

export function AppraisalWorkspace({ busy, notice, onLogout, onSessionExpired, showWelcome = false }: WorkspaceProps) {
  const [workflow, dispatch] = useReducer(appraisalWorkflow, showWelcome,
    welcome => initialWorkflow(caseFromUrl(), welcome));
  const [intakeCase, setIntakeCase] = useState<CaseDetail | null>(null);
  const [intakeSources, setIntakeSources] = useState<ArchivedReview[]>([]);
  const intakeCaseId = workflow.stage === "COORDINATE_REVIEW" ? intakeCase?.id : undefined;
  const intakeCaseRevision = intakeCase?.revision;
  useEffect(() => {
    if (!intakeCaseId) {
      setIntakeSources([]);
      return;
    }
    const abort = new AbortController();
    void readReviewHistory(intakeCaseId, abort.signal).then(entries => {
      if (!abort.signal.aborted && Array.isArray(entries)) setIntakeSources(entries);
    }).catch(error => {
      if (!abort.signal.aborted) {
        setIntakeSources([]);
        if (isExpiredSession(error)) onSessionExpired();
      }
    });
    return () => abort.abort();
  }, [intakeCaseId, intakeCaseRevision, onSessionExpired]);
  const [mapIntake, setMapIntake] = useState<Pick<CaseForm, "coordinates" | "activeMapVersionId" | "selectedParcelVersionId"> | null>(null);
  const [dark, setDark] = useState(false);
  const [intakePending, setIntakePending] = useState(false);
  const [intakeError, setIntakeError] = useState("");
  const intakeSave = useRef<AbortController | null>(null);
  const [intakeSession, setIntakeSession] = useState<WorkingSession | null>(null);
  const [intakeReviews, setIntakeReviews] = useState<WorkingReview[]>([]);
  const autoFilledFields = useRef(new Set<keyof typeof intakeReviewFields>());
  const reviewDocuments = useMemo(() => [...intakeCase?.reviewDocuments ?? [], ...intakeSession?.documents ?? []],
    [intakeCase?.reviewDocuments, intakeSession?.documents]);
  const reviewing = workflow.stage === "FIELD_REVIEW" || workflow.stage === "COORDINATE_REVIEW";
  const suggestions = useMemo(() => reviewing ? intakeSuggestions(reviewDocuments) : [], [reviewDocuments, reviewing]);
  const coordinateTables = useMemo(() => reviewing ? reviewDocuments.flatMap(document =>
    document.batches.flatMap((batch, batchIndex) => batch.coordinateTables.map((table, item) => ({
      table, documentName: document.name,
      review: { documentId: document.id, batch: batchIndex, item, field: "COORDINATES" as const, value: "",
        sourceRevision: document.sourceRevision },
    })).filter(({ table }) => table.evidence.locatorType === "PDF_REGION" && table.page === table.evidence.locator.page
      && table.page >= 1 && table.page <= document.pageCount))) : [], [reviewDocuments, reviewing]);
  const [intakeSource, setIntakeSource] = useState<IntakeEvidenceSource | null>(null);
  const [intakeEvidenceOpen, setIntakeEvidenceOpen] = useState(false);
  const [intakeRaw, setIntakeRaw] = useState("");
  const [intakeCoordinate, setIntakeCoordinate] = useState<{
    table: WorkingPdfBatch["coordinateTables"][number];
    review: WorkingReview;
  } | null>(null);

  function openIntakeSource(source: IntakeEvidenceSource) {
    setIntakeSource(source);
    setIntakeEvidenceOpen(true);
  }

  function intakePdfSource(document: WorkingPdf): IntakeEvidenceSource | null {
    if (document.sourceRevision && intakeCase) {
      return { path: "/api/appraisal/cases/" + intakeCase.id + "/documents/" + document.id + "/content",
        name: document.name, page: 1, bbox: null };
    }
    if (!intakeSession) return null;
    return { path: workingPdfPath(intakeSession.id, document.id) + "/content", name: document.name, page: 1, bbox: null };
  }

  function openIntakeReview(review: WorkingReview) {
    const document = reviewDocuments.find(item => item.id === review.documentId && item.sourceRevision === review.sourceRevision);
    if (!document) return;
    const candidate = document.batches[review.batch]?.fields.find(item => item.field === review.field)?.candidates[review.item];
    const source = intakePdfSource(document);
    if (source && candidate?.evidence.locatorType === "PDF_REGION") {
      openIntakeSource({ ...source, page: candidate.page, bbox: candidate.evidence.locator.bbox ?? null });
    }
  }

  function updateIntakeDraft(draft: ManualDraft) {
    if ((workflow.draft.sheetNumber.trim() && workflow.draft.sheetNumber !== draft.sheetNumber)
        || (workflow.draft.parcelNumber.trim() && workflow.draft.parcelNumber !== draft.parcelNumber)) {
      resetParcelProposals(draft);
    }
    for (const field of autoFilledFields.current) {
      const key = intakeReviewFields[field];
      if (key && draft[key] !== workflow.draft[key]
          || field === "LAND_TYPE" && draft.landTypeRows !== workflow.draft.landTypeRows) {
        autoFilledFields.current.delete(field);
      }
    }
    setIntakeReviews(current => current.filter(review => {
      if (review.intakeYear && review.intakeRow !== undefined) {
        const key = review.intakeYear === 1997 ? "parcels1997" : "parcels2014";
        const old = workflow.draft[key][review.intakeRow];
        const next = draft[key][review.intakeRow];
        if (workflow.draft[key].length > draft[key].length || old?.sheetNumber !== next?.sheetNumber
            || old?.parcelNumber !== next?.parcelNumber) return false;
      }
      return reviewMatchesDraft(review, draft);
    }));
    dispatch({ type: "DRAFT", draft });
  }

  function resetParcelProposals(draft: ManualDraft) {
    for (const field of autoFilledFields.current) {
      if (field === "SHEET_NUMBER" || field === "PARCEL_NUMBER" || field === "APPLICANT_NAME" || field === "APPLICANT_ADDRESS") continue;
      clearIntakeField(draft, field);
      autoFilledFields.current.delete(field);
    }
    if (intakeCoordinate) {
      setIntakeCoordinate(null);
      setIntakeRaw("");
    }
  }

  function confirmIntakeReview(review: WorkingReview) {
    confirmIntakeReviews([review]);
  }

  function confirmIntakeReviews(reviews: WorkingReview[]) {
    let draft = workflow.draft;
    for (const review of reviews) {
      if (review.field !== "COORDINATES") autoFilledFields.current.delete(review.field);
      draft = applyIntakeReview(draft, review);
    }
    if (draft === workflow.draft) return;
    const identifierChanged = draft.sheetNumber !== workflow.draft.sheetNumber || draft.parcelNumber !== workflow.draft.parcelNumber;
    const base = { ...draft };
    if (identifierChanged) resetParcelProposals(base);
    const proposed = identifierChanged ? prefillIntake(base, suggestions) : { draft, reviews: [] };
    for (const added of proposed.reviews) {
      if (added.field === "COORDINATES") continue;
      const key = intakeReviewFields[added.field];
      if (key && !base[key].trim() && proposed.draft[key]) autoFilledFields.current.add(added.field);
    }
    setIntakeReviews(current => {
      const selected = current.filter(item => {
        const review = reviews.find(candidate => item.field === candidate.field && item.intakeYear === candidate.intakeYear
          && item.intakeRow === candidate.intakeRow);
        if (!review) return reviewMatchesDraft(item, proposed.draft);
        if (item.value !== review.value && item.field !== "SHARED_USER") return false;
        return item.documentId !== review.documentId || item.batch !== review.batch || item.item !== review.item;
      });
      selected.push(...reviews);
      const scoped = scopedIntakeSuggestions(proposed.draft, suggestions);
      return [...selected, ...proposed.reviews].filter((item, index, all) =>
        (!identifierChanged || item.intakeYear || scoped.some(option =>
          option.review.documentId === item.documentId && option.review.batch === item.batch
          && option.review.item === item.item && option.review.field === item.field))
        && all.findIndex(other => other.documentId === item.documentId && other.batch === item.batch
          && other.item === item.item && other.field === item.field) === index);
    });
    dispatch({ type: "DRAFT", draft: proposed.draft });
  }

  function removeIntakePdf(documentId: string) {
    const removed = intakeReviews.filter(review => review.documentId === documentId);
    const next = { ...workflow.draft };
    for (const review of removed) {
      if (review.field === "COORDINATES") continue;
      const key = intakeReviewFields[review.field];
      if (key && autoFilledFields.current.has(review.field) && reviewMatchesDraft(review, next) && !intakeReviews.some(other =>
        other.documentId !== documentId && other.field === review.field && reviewMatchesDraft(other, next))) {
        clearIntakeField(next, review.field);
      }
    }
    dispatch({ type: "DRAFT", draft: next });
    setIntakeReviews(current => current.filter(review => review.documentId !== documentId));
    if (intakeCoordinate?.review.documentId === documentId) {
      setIntakeCoordinate(null);
      setIntakeRaw("");
    }
    if (intakeSource?.path.includes("/" + documentId + "/")) {
      setIntakeSource(null);
      setIntakeEvidenceOpen(false);
    }
  }

  const resetIntakeSources = useCallback(() => {
    autoFilledFields.current.clear();
    setIntakeSession(null);
    setIntakeReviews([]);
    setIntakeCoordinate(null);
    setIntakeSource(null);
    setIntakeEvidenceOpen(false);
    setIntakeRaw("");
    setIntakeError("");
  }, []);

  useEffect(() => {
    const sync = () => {
      intakeSave.current?.abort();
      intakeSave.current = null;
      setIntakePending(false);
      resetIntakeSources();
      setIntakeCase(null);
      setMapIntake(null);
      dispatch({ type: "OPEN_CASE", id: caseFromUrl() });
    };
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      intakeSave.current?.abort();
    };
  }, [resetIntakeSources]);

  function setCaseUrl(id: string | null, replace = false) {
    const link = new URL(window.location.href);
    if (id) link.searchParams.set("case", id);
    else link.searchParams.delete("case");
    if (replace) window.history.replaceState(null, "", link);
    else window.history.pushState(null, "", link);
  }

  function goTo(id: string | null, replace = false) {
    resetIntakeSources();
    setCaseUrl(id, replace);
    setIntakeCase(null);
    setMapIntake(null);
    dispatch({ type: "OPEN_CASE", id });
  }

  const resumeIntake = useCallback((item: CaseDetail, editFields = false) => {
    resetIntakeSources();
    setIntakeCase(item);
    const storedDraft = draftFromCase(item);
    setIntakeReviews(prefillIntake(storedDraft, intakeSuggestions(item.reviewDocuments ?? [])).reviews);
    setIntakeRaw(item.coordinateDraft ?? item.coordinates?.points.map(point => point.join(" ")).join("\n") ?? "");
    dispatch({ type: "RESUME", item: editFields ? { ...item, resumeStep: "FIELD_REVIEW" } : item,
      draft: storedDraft });
  }, [resetIntakeSources]);

  function createFromMap(draft: ManualDraft, origin: NonNullable<typeof mapIntake>) {
    resetIntakeSources();
    setMapIntake(origin);
    setIntakeCase(null);
    if (origin.coordinates) setIntakeRaw(origin.coordinates.points.map(point => point.join(" ")).join("\n"));
    dispatch({ type: "FROM_MAP", draft });
  }

  function startIntake() {
    resetIntakeSources();
    setCaseUrl(null);
    setIntakeCase(null);
    setMapIntake(null);
    dispatch({ type: "START" });
  }

  function explore() {
    if (workflow.caseId) setCaseUrl(null);
    dispatch({ type: "EXPLORE" });
  }

  function nextIntakeStep(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIntakeError("");
    try {
      manualCaseForm(workflow.draft);
    } catch (error) {
      setIntakeError(error instanceof Error ? error.message : requestError(error));
      return;
    }
    if (!intakeCoordinate && !intakeRaw && coordinateTables.length) {
      const [first] = coordinateTables;
      const key = JSON.stringify([intakeCoordinateText(first.table), first.table.crsText]);
      if (coordinateTables.every(item => JSON.stringify([intakeCoordinateText(item.table), item.table.crsText]) === key)) {
        setIntakeCoordinate(first);
        setIntakeRaw(intakeCoordinateText(first.table));
      }
    }
    dispatch({ type: "COORDINATES" });
  }

  async function saveIntake(text: string) {
    if (intakeSave.current || workflow.stage !== "COORDINATE_REVIEW") return;
    setIntakeError("");
    let form: CaseForm;
    try {
      form = manualCaseForm(workflow.draft);
    } catch (error) {
      setIntakeError(error instanceof Error ? error.message : requestError(error));
      return;
    }

    const abort = new AbortController();
    intakeSave.current = abort;
    setIntakePending(true);
    try {
      const previous = intakeCase ?? mapIntake;
      const validated = previous?.coordinates;
      if (validated && JSON.stringify(parseCoordinatePoints(text)) !== JSON.stringify(validated.points)) {
        setIntakeError("Hồ sơ đã có ranh. Hãy thay đổi tọa độ trong mục Xác định thửa để kiểm tra lại ranh.");
        return;
      }
      // The map still has to establish the CRS and validate the geometry.
      form.resumeStep = validated ? "WORKSPACE" : "COORDINATE_REVIEW";
      form.coordinateDraft = validated ? null : text;
      form.coordinates = validated ? {
        datasetVersionId: validated.datasetVersionId, srid: validated.srid, axisOrder: validated.axisOrder,
        points: validated.points, sourceRegionId: validated.sourceRegionId,
      } : null;
      form.activeMapVersionId = previous?.activeMapVersionId ?? null;
      form.selectedParcelVersionId = previous?.selectedParcelVersionId ?? null;
      form.status = "IN_PROGRESS";
      const existing = intakeCase?.declarations;
      for (const field of declarationFields) {
        const value = form.declarations?.[field.key]?.value;
        const old = existing?.[field.key];
        if (!old || !form.declarations) continue;
        if (!value && (field.key === "LAND_TYPE" || field.key === "DECLARED_AREA_M2")) {
          form.declarations[field.key] = null;
          continue;
        }
        if (!value || value === old.value) delete form.declarations[field.key];
      }
      const stored = intakeCase && draftFromCase(intakeCase);
      const reviews = linkedIntakeReviews(intakeReviews, workflow.draft).filter(review =>
        !stored || !review.sourceRevision || !reviewMatchesDraft(review, stored));
      if (!validated && intakeCoordinate && matchesCoordinateTable(intakeCoordinate.table, text)) {
        reviews.push({ ...intakeCoordinate.review, value: "Tọa độ đã đối chiếu" });
      }
      let sessionToSave = intakeSession;
      if (!sessionToSave && reviews.some(review => review.sourceRevision !== undefined)) {
        sessionToSave = await createWorkingSession(abort.signal, intakeCase?.id);
        if (abort.signal.aborted) return;
        setIntakeSession(sessionToSave);
      }
      const created = sessionToSave
        ? await saveWorkingCase(form, intakeCase, sessionToSave, reviews, abort.signal)
        : await saveCase(form, intakeCase, abort.signal);
      if (abort.signal.aborted) return;
      setCaseUrl(created.id, Boolean(intakeCase));
      setIntakeCase(created);
      resetIntakeSources();
      setMapIntake(null);
      dispatch({ type: "SAVED", id: created.id, analyze: false });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else if (error instanceof CoreApiError && error.status === 503 && intakeSession) {
        setIntakeError("Chưa lưu được hồ sơ. Kiểm tra dịch vụ và thư mục lưu PDF (HLAS_DOCUMENT_STORAGE_ROOT) rồi thử lại.");
      } else setIntakeError(requestError(error));
    } finally {
      if (intakeSave.current === abort) {
        intakeSave.current = null;
        setIntakePending(false);
      }
    }
  }

  const documentsVisible = workflow.stage === "DOCUMENT_UPLOAD" || workflow.stage === "DOCUMENT_EXTRACTION";
  const extracting = workflow.stage === "DOCUMENT_EXTRACTION";
  const canReviewDocuments = Boolean(intakeSession?.documents.length && intakeSession.documents.every(item => item.pageCount > 0));

  function showIntakeForm(session: WorkingSession) {
    const base = { ...workflow.draft };
    const previousAuto = new Set(autoFilledFields.current);
    for (const field of previousAuto) clearIntakeField(base, field);
    const proposed = prefillIntake(base, intakeSuggestions([...intakeCase?.reviewDocuments ?? [], ...session.documents]));
    autoFilledFields.current.clear();
    for (const review of proposed.reviews) {
      if (review.field === "COORDINATES") continue;
      const key = intakeReviewFields[review.field];
      if (key && !base[key].trim() && proposed.draft[key]) autoFilledFields.current.add(review.field);
    }
    setIntakeReviews(current => {
      const selected = current.filter(review => review.field !== "COORDINATES"
        && !previousAuto.has(review.field) && reviewMatchesDraft(review, proposed.draft));
      const ids = new Set(selected.map(review => [review.documentId, review.batch, review.field, review.item].join(":")));
      return [...selected, ...proposed.reviews.filter(review =>
        !ids.has([review.documentId, review.batch, review.field, review.item].join(":")))];
    });
    dispatch({ type: "PDF_READY", draft: proposed.draft });
  }
  const analyzing = workflow.stage === "SPATIAL_ANALYSIS";
  const mapVisible = analyzing || workflow.stage === "MAP_EXPLORE" || workflow.stage === "APPRAISAL_WORKSPACE";
  const mapBehindDialog = documentsVisible || workflow.stage === "FIELD_REVIEW"
    || workflow.stage === "COORDINATE_REVIEW" || workflow.stage === "CASE_LIBRARY";
  return (
    <main className="core-workspace atlas-workspace" data-theme={dark ? "dark" : "light"}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !mapVisible && !intakePending && !extracting
            && !intakeEvidenceOpen) dispatch({ type: "CLOSE" });
      }}>
      <div className="intake-map-shell" data-dialog-backdrop={mapBehindDialog} inert={!mapVisible}>
        <header className="atlas-brand atlas-surface">
          <span className="atlas-logo"><AtlasIcon name="logo" /></span>
          <span><strong>HLAS</strong><small>Hà An · Quảng Yên</small></span>
          <div className="atlas-brand-actions">
            <button type="button" onClick={() => dispatch({ type: "WELCOME" })}><AtlasIcon name="arrival" />Trợ lý</button>
            <button type="button" onClick={() => dispatch({ type: "LIBRARY" })}><AtlasIcon name="cases" />Hồ sơ</button>
            <details className="atlas-account">
              <summary aria-label="Tài khoản"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7">
                <circle cx="12" cy="8" r="3" /><path d="M5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2" />
              </svg></summary>
              <div className="rebuild-account-menu">
                <button type="button" disabled={busy} onClick={onLogout}>Đăng xuất</button>
              </div>
            </details>
          </div>
        </header>
        {notice && <p role="status" className="atlas-notice atlas-surface">{notice}</p>}
        <CaseRoute key={workflow.caseId ?? "draft"} id={workflow.caseId}
          freshCase={intakeCase?.id === workflow.caseId ? intakeCase : null} dark={dark}
          onTheme={() => setDark(value => !value)} onOpenCases={() => dispatch({ type: "LIBRARY" })}
          onCreated={id => goTo(id, true)} onBack={() => dispatch({ type: "LIBRARY" })}
          onCreateFromMap={createFromMap} onResume={resumeIntake} allowResume={workflow.stage === "APPRAISAL_WORKSPACE" && intakeCase?.id !== workflow.caseId}
          analyzeOnOpen={analyzing} onAnalysisComplete={() => dispatch({ type: "ANALYZED" })}
          onSessionExpired={onSessionExpired} />
      </div>
      {workflow.stage === "EARTH_ARRIVAL" && <EarthArrival onDone={() => dispatch({ type: "WELCOME" })} />}
      {(workflow.stage === "WELCOME" || workflow.stage === "INTAKE_METHOD") &&
        <WorkspaceWelcome key={workflow.stage} onClose={explore} onLogout={onLogout} busy={busy} notice={notice ?? ""}
          onStart={startIntake} onFind={() => dispatch({ type: "LIBRARY" })}
          intake={workflow.stage === "INTAKE_METHOD" ? {
            onManual: () => dispatch({ type: "MANUAL" }),
            onPdf: () => dispatch({ type: "PDF" }),
            onBack: () => dispatch({ type: "BACK" }),
          } : undefined} />}
      {documentsVisible && <div className="intake-overlay">
        <section className="intake-dialog intake-upload-content" role="dialog" aria-modal="true" aria-labelledby="intake-pdf-title">
          <header className="intake-dialog-header">
            <h1 id="intake-pdf-title">Tiếp nhận tài liệu PDF</h1>
            <button type="button" className="intake-dialog-close" aria-label="Đóng tiếp nhận tài liệu" disabled={extracting}
              onClick={() => dispatch({ type: "BACK" })}><AtlasIcon name="close" /></button>
          </header>
          <div className="intake-dialog-body">
            <IntakeSteps current={1} />
            <WorkingPdfPanel caseId={intakeCase?.id} session={intakeSession} onSession={setIntakeSession} current={{}}
              uploadOnly onProcessed={showIntakeForm}
              reviews={intakeReviews} onReview={confirmIntakeReview} onRemove={removeIntakePdf}
              onCoordinates={(table, review) => {
                setIntakeCoordinate({ table, review });
                setIntakeRaw(intakeCoordinateText(table));
              }}
              onSourcePreview={openIntakeSource} onSessionExpired={onSessionExpired} disabled={intakePending}
              onBusy={busy => dispatch({ type: "DOCUMENT_BUSY", busy })} />
          </div>
          <footer className="intake-dialog-footer intake-actions">
            <button className="intake-back" type="button" disabled={extracting}
              onClick={() => dispatch({ type: "BACK" })}>Quay lại</button>
            <button className="core-primary" type="button" disabled={extracting || !canReviewDocuments || !intakeSession}
              onClick={() => { if (intakeSession) showIntakeForm(intakeSession); }}>Tiếp tục nhập thông tin</button>
          </footer>
        </section>
      </div>}
      {workflow.stage === "FIELD_REVIEW" && <AppraisalIntake draft={workflow.draft} error={intakeError}
        pending={intakePending} onDraft={updateIntakeDraft} reviews={intakeReviews} onEvidence={openIntakeReview}
        suggestions={scopedIntakeSuggestions(workflow.draft, suggestions)} onSelect={confirmIntakeReview}
        onSelectParcelPair={([sheet, parcel]) => confirmIntakeReviews([sheet.review, parcel.review])}
        onBack={() => { setIntakeError(""); dispatch({ type: "BACK" }); }} onSave={nextIntakeStep} />}
      {workflow.stage === "COORDINATE_REVIEW" && <IntakeCoordinateReview key={intakeCoordinate
        ? [intakeCoordinate.review.documentId, intakeCoordinate.review.batch, intakeCoordinate.review.item].join(":") : "manual"} raw={intakeRaw} onRaw={setIntakeRaw}
        tables={coordinateTables} selected={intakeCoordinate?.review}
        onSelect={selected => {
          setIntakeCoordinate(selected);
          setIntakeRaw(intakeCoordinateText(selected.table));
        }}
        hasPdfTable={Boolean(intakeCoordinate)} expectedPoints={intakeCoordinate?.table.expectedPointCount ?? undefined}
        pending={intakePending} saveError={intakeError}
        onPreviewOriginal={() => {
          const found = reviewDocuments.find(item => item.id === intakeCoordinate?.review.documentId
            && item.sourceRevision === intakeCoordinate?.review.sourceRevision);
          const evidence = intakeCoordinate?.table.evidence;
          const source = found ? intakePdfSource(found) : null;
          if (source && evidence?.locatorType === "PDF_REGION") openIntakeSource({
            ...source, page: evidence.locator.page, bbox: evidence.locator.bbox ?? null, initialZoom: 2.2,
          });
        }} onBack={() => dispatch({ type: "BACK" })}
        onSave={text => void saveIntake(text)}
        savedEvidence={intakeCase && <div className="intake-persist">
          {intakeSources.length > 0 && <details className="resume-evidence">
            <summary>Chứng cứ đã lưu</summary>
            <ul>{intakeSources.filter(item => !item.previousEvidence).map(item => <li key={item.revision + ":" + item.regionId + ":" + item.field}>
              <button type="button" onClick={() => openIntakeSource({
                path: "/api/appraisal/cases/" + intakeCase.id + "/documents/" + item.documentId + "/content",
                name: item.filename, page: item.locator.page, bbox: item.locator.bbox ?? null,
              })}>{item.filename} · trang {item.locator.page}</button>
            </li>)}</ul>
          </details>}
          <button type="button" disabled={intakePending} onClick={() => dispatch({ type: "LIBRARY" })}>Danh sách hồ sơ</button>
        </div>} />}
      {intakeSource && <IntakeEvidenceDialog source={intakeSource} open={intakeEvidenceOpen}
        onClose={() => setIntakeEvidenceOpen(false)} onSessionExpired={onSessionExpired} />}
      {workflow.stage === "CASE_LIBRARY" && <AppraisalCaseList onOpen={goTo} onCreate={startIntake}
        onBack={() => dispatch({ type: "CLOSE" })} onSessionExpired={onSessionExpired}
        onArchived={id => {
          if (id === workflow.caseId) {
            setCaseUrl(null, true);
            setIntakeCase(null);
            dispatch({ type: "DRAFT_STORED", id: null });
          }
        }} />}
    </main>
  );
}

function intakeCoordinateText(table: WorkingPdfBatch["coordinateTables"][number]) {
  const points = table.rows?.length ? table.rows.map(row => [row.xRaw, row.yRaw]) : table.points;
  return points.map(point => point.join("\t")).join("\n");
}

function matchesCoordinateTable(table: WorkingPdfBatch["coordinateTables"][number], text: string) {
  if (table.rows?.some(row => !row.xRaw || !row.yRaw)) return false;
  try {
    return reviewedCoordinateText(intakeCoordinateText(table), table.expectedPointCount ?? undefined) === text;
  } catch {
    return false;
  }
}

function coordinatesForMap(item: CaseDetail | null) {
  if (item?.resumeStep !== "COORDINATE_REVIEW" || item.status !== "IN_PROGRESS"
      || !item.coordinateDraft || item.coordinates) return "";
  try {
    return reviewedCoordinateText(item.coordinateDraft);
  } catch {
    // Older drafts may still contain incomplete rows.
    return "";
  }
}

type MapIntake = Pick<CaseForm, "coordinates" | "activeMapVersionId" | "selectedParcelVersionId">;

function CaseRoute({ id, freshCase, dark, onTheme, onOpenCases, onCreated, onBack, onCreateFromMap, onResume, allowResume,
  analyzeOnOpen, onAnalysisComplete, onSessionExpired }: {
  id: string | null;
  freshCase: CaseDetail | null;
  dark: boolean;
  onTheme: () => void;
  onOpenCases: () => void;
  onCreated: (id: string) => void;
  onBack: () => void;
  onCreateFromMap: (draft: ManualDraft, origin: MapIntake) => void;
  onResume: (item: CaseDetail, editFields?: boolean) => void;
  allowResume: boolean;
  analyzeOnOpen: boolean;
  onAnalysisComplete: () => void;
  onSessionExpired: () => void;
}) {
  const [loaded, setLoaded] = useState<CaseDetail | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const resumed = useRef(false);

  useEffect(() => {
    if (!allowResume || resumed.current || !loaded?.resumeStep || loaded.resumeStep === "WORKSPACE" || coordinatesForMap(loaded)) return;
    resumed.current = true;
    onResume(loaded);
  }, [allowResume, loaded, onResume]);

  useEffect(() => {
    if (!id || freshCase && reload === 0) return;
    const abort = new AbortController();
    void readCase(id, abort.signal).then(item => {
      if (!abort.signal.aborted) setLoaded(item);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    });
    return () => abort.abort();
  }, [id, freshCase, onSessionExpired, reload]);

  function reloadCase() {
    setError("");
    setLoaded(null);
    setReload(value => value + 1);
  }

  const active = reload === 0 && freshCase ? freshCase : loaded;
  if (id && !active) {
    return (
      <section className="core-list intake-loading">
        <button type="button" onClick={onBack}>Danh sách hồ sơ</button>
        <p role="status">{error || "Đang mở hồ sơ…"}</p>
        {error && <button type="button" onClick={reloadCase}>Thử lại</button>}
      </section>
    );
  }

  return <CaseEditor key={freshCase?.revision ?? "opened"} initial={active} dark={dark} onTheme={onTheme}
    onOpenCases={onOpenCases} onCreated={onCreated} onReload={reloadCase} onCreateFromMap={onCreateFromMap} onEditIntake={item => onResume(item, true)}
    analyzeOnOpen={analyzeOnOpen} onAnalysisComplete={onAnalysisComplete} onSessionExpired={onSessionExpired} />;
}

interface MapSelection {
  groupCode: string;
  versionId: string | null;
}

type PlanningRun =
  | { key: string; state: "loading" }
  | { key: string; state: "error"; message: string }
  | { key: string; state: "ready"; result: PlanningAnalysis };

function coordinateKey(input: CoordinateInput | null) {
  if (!input) return "";
  return JSON.stringify([input.datasetVersionId, input.srid, input.axisOrder, input.points]);
}

function CaseEditor({ initial, dark, onTheme, onOpenCases, onCreated, onReload, onCreateFromMap, onEditIntake, analyzeOnOpen, onAnalysisComplete, onSessionExpired }: {
  initial: CaseDetail | null;
  dark: boolean;
  onTheme: () => void;
  onOpenCases: () => void;
  onCreated: (id: string) => void;
  onReload: () => void;
  onCreateFromMap: (draft: ManualDraft, origin: MapIntake) => void;
  onEditIntake: (item: CaseDetail) => void;
  analyzeOnOpen: boolean;
  onAnalysisComplete: () => void;
  onSessionExpired: () => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [rightTab, setRightTab] = useState<"summary" | "documents" | "result" | "edit">("summary");
  const [leftTab, setLeftTab] = useState<"source" | "spatial">("source");
  const [preview, setPreview] = useState<Record<string, SpatialPreviewGroup> | null>(null);
  const [previewMessage, setPreviewMessage] = useState("");
  const previewRequest = useRef<AbortController | null>(null);
  useEffect(() => () => previewRequest.current?.abort(), []);
  const [form, setForm] = useState<CaseForm>(() => initial ? toForm(initial) : { ...newCaseForm });
  const [groups, setGroups] = useState<MapGroup[]>([]);
  const [mapError, setMapError] = useState("");
  const [mapReload, setMapReload] = useState(0);
  const [selection, setSelection] = useState<MapSelection | null>(null);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [opacity, setOpacity] = useState(1);
  const [layersOpen, setLayersOpen] = useState(false);
  const [task, setTask] = useState<AtlasTask | null>(initial ? "case" : null);
  const [arrivalRequest, setArrivalRequest] = useState(0);
  const [spatialFocus, setSpatialFocus] = useState<{ versionId: string; geometry: Geometry } | null>(null);
  const [cadPilot, setCadPilot] = useState<CadPilot | null>(null);
  const [cadRing, setCadRing] = useState<CadPoint[] | null>(null);
  const cadRingEdited = useRef(false);
  const [cadConnections, setCadConnections] = useState<{ ring: CadPoint[];
    parcels?: CadastralOverlapHit[]; planning: Partial<Record<CadGroup, SurveyIntersection | "error">> } | null>(null);
  const [cadQueryError, setCadQueryError] = useState<CadPoint[] | null>(null);
  const [cadZone, setCadZone] = useState<{ ring: CadPoint[]; group: CadGroup; index: number } | null>(null);
  const cadResults = cadConnections?.ring === cadRing ? cadConnections : null;
  const [cadGroup, setCadGroup] = useState<CadGroup>("CADASTRAL_2014");
  const [vector2014, setVector2014] = useState<CadastralVectorMap>();
  const [vector1997, setVector1997] = useState<CadastralVectorMap[]>([]);
  const [scanSheet, setScanSheet] = useState("");
  const [showCadReview, setShowCadReview] = useState(false);
  const [hiddenContext, setHiddenContext] = useState<string[]>(["MARK", "TECHNICAL"]);
  const [lookupResults, setLookupResults] = useState<CadastralSearchHit[]>([]);
  const [lookupMessage, setLookupMessage] = useState("");
  const [parcelFocus, setParcelFocus] = useState<{ extent: number[] }>();
  const lookupRequest = useRef<AbortController | null>(null);
  const [referenceCompare, setReferenceCompare] = useState(false);
  const [cadIntersection, setCadIntersection] = useState(true);
  const [cadNotice, setCadNotice] = useState("");
  const reportedMapExpiration = useRef(false);
  const [scans, setScans] = useState<CadScan[]>([]);
  const [mapMode, setMapMode] = useState<"CAD" | "SCAN" | "PUBLISHED">(
    initial?.activeMapVersionId ? "PUBLISHED" : "CAD",
  );
  const [cadPreviewRing, setCadPreviewRing] = useState<CadPoint[] | null>(null);
  const [cadOcrReview, setCadOcrReview] = useState<WorkingReview | null>(null);
  const [cadText, setCadText] = useState(() => coordinatesForMap(initial));
  const [cadAxisOptions, setCadAxisOptions] = useState<ReturnType<typeof cadCoordinateOptions>>([]);
  const [cadHeader, setCadHeader] = useState("");
  const [anchorLeft, setAnchorLeft] = useState<number>();
  const [findTop, setFindTop] = useState<number>();
  const [surveyMode, setSurveyMode] = useState<boolean | null>(null);
  const [cadOcrPage, setCadOcrPage] = useState<number | null>(null);
  const [cadReviewed, setCadReviewed] = useState(false);
  const [cadExpectedPoints, setCadExpectedPoints] = useState("");
  const rightTaskBeforeFind = useRef<AtlasTask | null>(null);
  const [cadCoordinateError, setCadCoordinateError] = useState("");
  const inspector = useRef<HTMLElement>(null);
  const focusFrame = useRef<number | null>(null);
  const panelTrigger = useRef<HTMLElement | null>(null);
  const [evidence, setEvidence] = useState<EvidenceSelection | null>(null);
  const [surveyEvidence, setSurveyEvidence] = useState<SurveyParcel["fields"][number] | null>(null);
  const [uploadedEvidence, setUploadedEvidence] = useState<UploadedEvidence | null>(null);
  const [declarationDrafts, setDeclarationDrafts] = useState<DeclarationDrafts>({});
  const [declarationTarget, setDeclarationTarget] = useState<DeclarationField | null>(null);
  const [openRegion, setOpenRegion] = useState<CaseDocumentRegion | null>(null);
  const [coordinateSource, setCoordinateSource] = useState(
    initial?.coordinates?.sourceRegionId ? { id: initial.coordinates.sourceRegionId, label: "Vùng đã gắn trong hồ sơ" } : null,
  );
  const [selected, setSelected] = useState<ParcelSelection | null>(() => savedParcel(initial));
  const [discovered, setDiscovered] = useState(false);
  const [landPanelCollapsed, setLandPanelCollapsed] = useState(false);
  const [caseAnalysisOpen, setCaseAnalysisOpen] = useState(false);
  const [surveyParcel, setSurveyParcel] = useState<SurveyParcel | null>(null);
  const [surveyComparison, setSurveyComparison] = useState<Partial<Record<"CADASTRAL_1997" | "CADASTRAL_2014", SurveyParcel>>>({});
  const [surveyPending, setSurveyPending] = useState("");
  const surveyRequest = useRef<AbortController | null>(null);
  const [comparisonSources, setComparisonSources] = useState<Partial<Record<"CADASTRAL_1997" | "CADASTRAL_2014", HistoricalSource>>>({});
  const [sourceReviewStatus, setSourceReviewStatus] = useState("");
  const sourceReview = useRef<AbortController | null>(null);
  const [coordinateGeometry, setCoordinateGeometry] = useState<Geometry | null>(initial?.coordinates?.geometry ?? null);
  const [workingSession, setWorkingSession] = useState<WorkingSession | null>(null);
  const [workingReviews, setWorkingReviews] = useState<WorkingReview[]>([]);
  const reviewedFields = new Map(workingReviews.map(review => [review.field, review]));
  const currentSheetNumber = reviewedFields.get("SHEET_NUMBER")?.value ?? form.sheetNumber;
  const currentParcelNumber = reviewedFields.get("PARCEL_NUMBER")?.value ?? form.parcelNumber;
  const [pdfBusy, setPdfBusy] = useState(false);
  const [coordinateCandidate, setCoordinateCandidate] = useState<{
    table: WorkingPdfBatch["coordinateTables"][number]; review: WorkingReview;
  } | null>(null);
  const [candidateGeometry, setCandidateGeometry] = useState<Geometry | null>(null);
  const [reviewHistory, setReviewHistory] = useState<ArchivedReview[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [saveState, setSaveState] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const saveRequest = useRef<AbortController | null>(null);
  const [planningRetry, retryPlanning] = useState(0);
  const [planningRun, setPlanningRun] = useState<PlanningRun | null>(null);
  const [mapFocus, setMapFocus] = useState<PlanningMapPosition | null>(null);
  const planningRequest = useRef<AbortController | null>(null);
  const readOnly = saved?.status === "COMPLETED";
  const pinnedGroup = groups.find(item => item.publishedVersions.some(version => version.id === form.activeMapVersionId));
  const defaultGroup = groups.find(item => item.code === "CADASTRAL_2014")
    ?? groups.find(item => item.defaultVersionId) ?? null;
  const group = selection ? groups.find(item => item.code === selection.groupCode) ?? null : pinnedGroup ?? defaultGroup;
  const versionId = selection ? selection.versionId : initial || form.activeMapVersionId
    ? form.activeMapVersionId : defaultGroup?.defaultVersionId;
  const version = group?.publishedVersions.find(item => item.id === versionId) ?? null;
  const pinnedMissing = Boolean(form.activeMapVersionId && groups.length && !pinnedGroup);
  const currentLookup = selected && selected.versionId === version?.id ? selected : null;
  const summaryDeclarations: NonNullable<CaseDetail["declarations"]> = { ...saved?.declarations };
  for (const { key } of declarationFields) {
    const reviewed = reviewedFields.get(key);
    if (reviewed) {
      summaryDeclarations[key] = { value: reviewed.value, sourceRegionId: null, documentId: null };
      continue;
    }
    const draft = declarationDrafts[key];
    if (draft === undefined) continue;
    if (draft === null) {
      delete summaryDeclarations[key];
    } else {
      summaryDeclarations[key] = { value: draft.value, sourceRegionId: draft.confirmed ? draft.source?.regionId ?? null : null,
        documentId: draft.confirmed ? draft.source?.documentId ?? null : null };
    }
  }
  const cadastral2014 = groups.find(item => item.code === "CADASTRAL_2014");
  const nativeVersionId = group?.code === "CADASTRAL_2014" ? version?.id : cadastral2014?.defaultVersionId;
  const nativeParcelVersion = cadastral2014?.publishedVersions.find(item =>
    item.id === nativeVersionId && item.hasAnalysisGeometry && item.crsKind === "PROJECTED");
  const nativeMap = mapMode === "CAD" ? cadPilot : null;
  const coordinateVersion = configuredCoordinateVersion(groups, form.coordinates?.datasetVersionId);
  const canSurvey = Boolean(cadPilot?.sources.some(source => source.group === "CADASTRAL_2014"));
  const useSurvey = canSurvey && (!coordinateVersion || (surveyMode ?? mapMode === "CAD"));
  const compactTask = task === "coordinates" || task === "find";
  const occupyMapSide = task !== null && !compactTask;

  function cancelPanelFocus() {
    if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = null;
  }

  useEffect(() => cancelPanelFocus, []);

  const reportMapExpiration = useCallback(() => {
    if (reportedMapExpiration.current) return;
    reportedMapExpiration.current = true;
    onSessionExpired();
  }, [onSessionExpired]);

  useEffect(() => {
    const abort = new AbortController();
    void loadCadLibrary(abort.signal).then(({ pilot, scans: originalScans }) => {
      if (abort.signal.aborted) return;
      setCadPilot(pilot);
      setScans(originalScans);
      setCadNotice(pilot ? "" : "Chưa có thư viện CAD. Kiểm tra cấu hình khởi chạy.");
      if (pilot && !pilot.sources.some(source => source.group === "CADASTRAL_2014")) {
        setCadGroup(pilot.sources[0].group);
      }
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) reportMapExpiration();
      else if (error instanceof CoreApiError && error.status === 403) {
        setCadNotice("Backend từ chối thư viện bản đồ. Kiểm tra phiên đăng nhập và checkout đang chạy.");
      } else setCadNotice("Chưa mở được thư viện CAD. Kiểm tra backend và cấu hình khởi chạy.");
    });
    return () => abort.abort();
  }, [reportMapExpiration]);

  useEffect(() => {
    const abort = new AbortController();
    void Promise.all([readCadastralVectorMaps(2014, abort.signal), readCadastralVectorMaps(1997, abort.signal)])
      .then(([current, historic]) => {
        if (abort.signal.aborted) return;
        setVector2014(current.find(item => item.mapId === "native"));
        setVector1997(historic);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted && isExpiredSession(error)) reportMapExpiration();
      });
    return () => abort.abort();
  }, [reportMapExpiration]);

  useEffect(() => () => lookupRequest.current?.abort(), []);

  useEffect(() => {
    if (!cadRing || !cadPilot) return;
    const ring = cadRing;
    const abort = new AbortController();
    const update = (updateResult: (result: NonNullable<typeof cadConnections>) => NonNullable<typeof cadConnections>) => {
      if (abort.signal.aborted) return;
      setCadConnections(previous => updateResult(previous?.ring === ring ? previous : { ring, planning: {} }));
    };
    void readCadastralOverlap(ring, abort.signal).then(parcels => update(result => ({ ...result, parcels })))
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        if (isExpiredSession(error)) reportMapExpiration();
        else setCadQueryError(ring);
      });
    void (async () => {
      for (const { code } of planningGroups) {
        if (abort.signal.aborted) break;
        let item: SurveyIntersection | "error";
        try {
          item = await intersectSurveyParcel(code, ring, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) break;
          if (isExpiredSession(error)) {
            reportMapExpiration();
            break;
          }
          item = "error";
        }
        const resultForGroup = item;
        update(result => ({ ...result, planning: { ...result.planning, [code]: resultForGroup } }));
      }
    })();
    return () => abort.abort();
  }, [cadRing, cadPilot, reportMapExpiration]);

  function useCadSource(source: CadGroup) {
    lookupRequest.current?.abort();
    setLookupResults([]);
    setLookupMessage("");
    setParcelFocus(undefined);
    surveyRequest.current?.abort();
    setSurveyParcel(null);
    setSurveyPending("");
    setMapMode("CAD");
    setCadGroup(source);
    setReferenceCompare(false);
    sourceReview.current?.abort();
    const verified = groups.find(group => group.code === source);
    setSelection(verified ? { groupCode: source, versionId: verified.defaultVersionId } : null);
  }

  function acceptCadRing(ring: CadPoint[]) {
    cadRingEdited.current = true;
    setCadRing(ring);
    setCadPreviewRing(null);
    // Cất bản rà soát kèm chứng cứ, không gán CRS cho ranh CAD.
    const source = cadPilot?.sources.find(item => item.group === "CADASTRAL_2014")?.tiles?.sha256;
    if (cadOcrReview && source) {
      addWorkingReview({ ...cadOcrReview, value: "CAD_NATIVE:" + JSON.stringify({ source, points: ring }) });
      setCoordinateCandidate(null);
    } else removeWorkingReview("COORDINATES");
    setCadOcrPage(null);
    setCadOcrReview(null);
    setCadHeader("");
    setArrivalRequest(value => value + 1);
    if (cadOcrReview) openTask("case");
    else closeTask();
  }

  function selectCadRing(ring: CadPoint[]) {
    setCadAxisOptions([]);
    setCadCoordinateError("");
    useCadSource("CADASTRAL_2014");
    if (cadRing && cadOcrReview && !sameCadTarget(ring, cadRing)) {
      setCadPreviewRing(ring);
    } else {
      acceptCadRing(ring);
    }
  }

  function applyCadCoordinates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cadastral = cadPilot?.sources.find(source => source.group === "CADASTRAL_2014");
    if (!cadastral || readOnly || saveBusy) return;
    if (cadOcrPage !== null && !cadReviewed) {
      setCadCoordinateError("Xác nhận đã đối chiếu bảng trong tài liệu gốc.");
      return;
    }
    try {
      if (cadOcrPage !== null && !matchesPointCount(parseCoordinatePoints(cadText), cadExpectedPoints)) {
        setCadCoordinateError("Số điểm chưa khớp bảng gốc. Bổ sung các dòng còn thiếu trước khi dựng ranh.");
        return;
      }
      const options = cadCoordinateOptions(cadText, cadastral.extent);
      const suggested = orderFromHeader(cadHeader);
      const chosen = suggested ? options.find(option => option.axis === suggested) : undefined;
      if (chosen || (options.length === 1 && !suggested)) {
        selectCadRing((chosen ?? options[0]).ring);
      } else {
        setCadAxisOptions(options);
        setCadCoordinateError(suggested && !chosen ? "Tiêu đề và phạm vi bản đồ chưa khớp. Kiểm tra thứ tự theo PDF."
          : "Hai cách đọc đều hợp lệ. Xác nhận thứ tự theo tài liệu.");
      }
    } catch (error) {
      setCadCoordinateError(error instanceof Error ? error.message : "Tọa độ khảo sát không hợp lệ.");
    }
  }

  function openTask(next: AtlasTask) {
    const focused = document.activeElement;
    if (next === "coordinates" || next === "find") {
      const stage = inspector.current?.closest(".atlas-stage");
      const selector = next === "find" ? "[data-atlas-find]" : "[data-atlas-identify]";
      const trigger = stage?.querySelector(selector);
      setLayersOpen(false);
      const point = trigger?.getBoundingClientRect();
      if (point) {
        setAnchorLeft(Math.round(point.left - (stage?.getBoundingClientRect().left ?? 0)));
        setFindTop(Math.round(point.bottom - (stage?.getBoundingClientRect().top ?? 0)) + 7);
      }
    }
    if (focused instanceof HTMLElement && !inspector.current?.contains(focused)) panelTrigger.current = focused;
    if (next === "find") {
      if (task !== "find") rightTaskBeforeFind.current = task;
      lookupRequest.current?.abort();
      surveyRequest.current?.abort();
      setSurveyPending("");
      setLookupResults([]);
      setLookupMessage("");
    }
    setTask(next);
    if (next !== "documents" && next !== "upload" && next !== "coordinates") {
      setEvidence(null);
      setOpenRegion(null);
    }
    cancelPanelFocus();
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      inspector.current?.focus({ preventScroll: true });
    });
  }

  function closeTask() {
    cancelPanelFocus();
    lookupRequest.current?.abort();
    setTask(task === "find" ? rightTaskBeforeFind.current : null);
    panelTrigger.current?.focus();
  }
  const versions: PlanningVersions = {};
  for (const item of planningGroups) {
    const available = groups.find(candidate => candidate.code === item.code);
    const configured = available?.publishedVersions.find(version => version.id === available.defaultVersionId);
    versions[item.code] = configured?.hasAnalysisGeometry && configured.srid !== null ? configured.id : null;
  }
  const hasPlanningSources = Object.values(versions).some(Boolean);
  const savedCoordinates = saved?.coordinates ?? null;
  const inputChanged = coordinateKey(form.coordinates) !== coordinateKey(savedCoordinates);
  const canUseSavedPlanningInput = Boolean(saved && savedCoordinates && !inputChanged);
  const planningKey = form.coordinates && coordinateGeometry && hasPlanningSources
    ? JSON.stringify([saved?.id, saved?.revision, coordinateKey(form.coordinates), versions])
    : null;
  const currentPlanning = planningRun?.key === planningKey ? planningRun : null;
  const planningResult = currentPlanning?.state === "ready" ? currentPlanning.result : undefined;
  const intersectionGeometry = useMemo(() => planningResult?.mapPositions.map(item => item.geometry), [planningResult]);

  const runPlanning = useEffectEvent(async () => {
    if (!planningKey || !form.coordinates) return;
    planningRequest.current?.abort();
    const abort = new AbortController();
    planningRequest.current = abort;
    setMapFocus(null);
    setPlanningRun({ key: planningKey, state: "loading" });
    try {
      let result: PlanningAnalysis;
      let expectedRevision: number;
      let expectedCaseId: string | null;
      let expectedInputId: string | null;
      if (canUseSavedPlanningInput && saved && savedCoordinates) {
        result = await analyzePlanning(saved, versions, abort.signal);
        expectedRevision = saved.revision;
        expectedCaseId = saved.id;
        expectedInputId = savedCoordinates.id;
      } else {
        const session = workingSession ?? await createWorkingSession(abort.signal, saved?.id);
        if (abort.signal.aborted) return;
        setWorkingSession(session);
        result = await analyzeWorkingPlanning(session, form.coordinates, versions, abort.signal);
        expectedRevision = session.revision;
        expectedCaseId = null;
        expectedInputId = null;
      }
      if (abort.signal.aborted || planningRequest.current !== abort) return;
      if (result.caseId !== expectedCaseId || result.revision !== expectedRevision || result.inputId !== expectedInputId) {
        setPlanningRun({ key: planningKey, state: "error", message: "Kết quả không còn khớp hồ sơ đang mở." });
        return;
      }
      setPlanningRun({ key: planningKey, state: "ready", result });
    } catch (failure: unknown) {
      if (abort.signal.aborted || planningRequest.current !== abort) return;
      if (isExpiredSession(failure)) onSessionExpired();
      setPlanningRun({ key: planningKey, state: "error", message: requestError(failure) });
    }
  });

  const planningReady = Boolean(planningKey) && !pdfBusy && !saveBusy && !conflict;
  useEffect(() => {
    if (!planningReady) return;
    const start = window.setTimeout(() => { void runPlanning(); }, 150);
    return () => {
      window.clearTimeout(start);
      planningRequest.current?.abort();
    };
  }, [planningKey, planningReady, planningRetry]);

  function openMapPosition(position: MapEvidencePosition) {
    const sourceGroup = groups.find(item => item.publishedVersions.some(item => item.id === position.datasetVersionId));
    const focus = planningResult?.mapPositions.find(item =>
      item.datasetVersionId === position.datasetVersionId && item.featureId === position.featureId);
    if (!sourceGroup || !focus) return;
    setMapMode("PUBLISHED");
    setSelection({ groupCode: sourceGroup.code, versionId: focus.datasetVersionId });
    setMapFocus({ ...focus });
  }

  useEffect(() => {
    const abort = new AbortController();
    void listMaps(abort.signal).then(result => {
      if (!abort.signal.aborted) setGroups(result);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) reportMapExpiration();
      else setMapError(requestError(failure));
    });
    return () => abort.abort();
  }, [reportMapExpiration, mapReload]);

  useEffect(() => {
    const parcel = savedParcel(initial);
    if (!parcel || !parcel.sheetNumber || !parcel.parcelNumber) return;
    const abort = new AbortController();
    void findParcel(parcel.versionId, parcel.sheetNumber, parcel.parcelNumber, abort.signal).then(found => {
      if (!abort.signal.aborted && found.id === parcel.id) {
        setSelected(current => current?.id === found.id ? { ...current, geometry: found.geometry } : current);
      }
    }).catch((failure: unknown) => {
      if (!abort.signal.aborted && isExpiredSession(failure)) onSessionExpired();
    });
    return () => abort.abort();
  }, [initial, onSessionExpired]);

  useEffect(() => () => {
    saveRequest.current?.abort();
    sourceReview.current?.abort();
    surveyRequest.current?.abort();
  }, []);

  function browse(nextGroup: MapGroup, nextVersionId: string | null) {
    setMapMode("PUBLISHED");
    setMapFocus(null);
    sourceReview.current?.abort();
    setSelection({ groupCode: nextGroup.code, versionId: nextVersionId });
    if (nextVersionId !== version?.id) setEvidence(null);
    if (nextVersionId && !readOnly) setForm(current => ({ ...current, activeMapVersionId: nextVersionId }));
  }

  function selectParcel(parcel: Parcel, sourceVersion: string) {
    sourceReview.current?.abort();
    setSourceReviewStatus("");
    setSelected({
      id: parcel.id, versionId: sourceVersion, geometry: parcel.geometry,
      sheetNumber: parcel.sheetNumber, parcelNumber: parcel.parcelNumber,
    });
    setEvidence(null);
    setSurveyEvidence(null);
    setLandPanelCollapsed(false);
    setDiscovered(true);
    setTask(current => current === "find" ? rightTaskBeforeFind.current : current);
  }

  function openSurveyField(field: SurveyParcel["fields"][number]) {
    setEvidence(null);
    setUploadedEvidence(null);
    setSurveyEvidence(field);
  }

  function openEvidence(linkId: string, attributeId: string, parcelVersionId: string, datasetVersionId: string) {
    setDeclarationTarget(null);
    setOpenRegion(null);
    setSurveyEvidence(null);
    setUploadedEvidence(null);
    setEvidence({ linkId, attributeId, parcelVersionId, datasetVersionId });
  }

  function selectFeature(feature: MapFeature) {
    if (feature.properties.kind === "PARCEL" && feature.properties.sheetNumber && feature.properties.parcelNumber && version) {
      selectParcel({
        id: feature.id, geometry: feature.geometry, computedAreaM2: null, geometryStatus: "VERIFIED",
        sheetNumber: feature.properties.sheetNumber, parcelNumber: feature.properties.parcelNumber,
      }, version.id);
      setLandPanelCollapsed(false);
      setDiscovered(true);
    }
  }

  async function submitCadastralSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    lookupRequest.current?.abort();
    surveyRequest.current?.abort();
    const abort = new AbortController();
    lookupRequest.current = abort;
    const formValues = new FormData(event.currentTarget);
    const sheet = String(formValues.get("sheet") ?? "").trim();
    const parcel = String(formValues.get("parcel") ?? "").trim();
    const owner = String(formValues.get("owner") ?? "").trim();
    setSurveyPending("");
    setLookupResults([]);
    setLookupMessage("Đang tìm…");
    try {
      const hits = await searchCadastral(searchYear, sheet, parcel, owner, abort.signal);
      if (abort.signal.aborted) return;
      setLookupResults(hits);
      setLookupMessage(hits.length ? "" : "Chưa tìm thấy thửa có căn cứ trong nguồn này.");
      if (hits.length === 1) openCadastralSearchHit(hits[0]);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) reportMapExpiration();
      else setLookupMessage(requestError(error));
    }
  }

  function openCadastralSearchHit(hit: CadastralSearchHit) {
    if (hit.extent) {
      if (hit.year === 2014 && cadPilot) useCadSource("CADASTRAL_2014");
      if (hit.year === 1997) {
        setScanSheet(hit.mapId);
        setMapMode("SCAN");
      }
      setParcelFocus({ extent: hit.extent });
    }
    void loadSurvey(signal => readCadastralVectorParcel(hit.year, hit.mapId, hit.id, signal), hit.year);
  }

  function discoverCadParcel(feature: MapFeature) {
    if (feature.properties.kind === "SURVEY_PARCEL") {
      void loadSurvey(abort => vector2014
        ? readCadastralVectorParcel(2014, vector2014.mapId, feature.id, abort)
        : readSurveyParcel(feature.id, abort), 2014);
      return;
    }
    setSurveyParcel(null);
    if (!nativeParcelVersion || !feature.properties.sheetNumber || !feature.properties.parcelNumber) return;
    const cadastral = groups.find(item => item.code === "CADASTRAL_2014");
    if (!cadastral) return;
    setSelection({ groupCode: cadastral.code, versionId: nativeParcelVersion.id });
    selectParcel({ id: feature.id, sheetNumber: feature.properties.sheetNumber, parcelNumber: feature.properties.parcelNumber,
      geometry: null, geometryStatus: "VERIFIED", computedAreaM2: null }, nativeParcelVersion.id);
    setLandPanelCollapsed(false);
    setDiscovered(true);
  }

  function openHistoricalLine(line: SurveyHistoryLine) {
    setEvidence(null);
    setUploadedEvidence(null);
    setSurveyEvidence({ code: "HISTORY_LOOKUP", label: "Dòng sổ 1997",
      value: "Ứng viên từ bản OCR", unit: null, source: line.source, page: line.page, bbox: line.bbox });
  }

  async function loadSurvey(fetchParcel: (signal: AbortSignal) => Promise<SurveyParcel>, year: 1997 | 2014) {
    surveyRequest.current?.abort();
    const abort = new AbortController();
    surveyRequest.current = abort;
    setSurveyPending("Đang tra cứu…");
    setSurveyParcel(null);
    setSurveyEvidence(null);
    setEvidence(null);
    setLandPanelCollapsed(false);
    setDiscovered(true);
    setTask(current => current === "find" ? rightTaskBeforeFind.current : current);
    try {
      const item = await fetchParcel(abort.signal);
      if (abort.signal.aborted) return;
      setSurveyParcel({ ...item, year });
      setSurveyPending("");
      if (year === 1997 && item.sheet && item.parcel) {
        const exactRow = item.fields.find(field => field.code === "REGISTER_LAND_MANAGER" && field.page && field.bbox)
          ?? item.fields.find(field => field.code.startsWith("REGISTER_") && field.page && field.bbox);
        if (exactRow) openSurveyField(exactRow);
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setSurveyPending(requestError(error));
    }
  }

  async function confirmComparisonSource() {
    if (!saved || !currentLookup || (group?.code !== "CADASTRAL_1997" && group?.code !== "CADASTRAL_2014")) return;
    sourceReview.current?.abort();
    const abort = new AbortController();
    sourceReview.current = abort;
    const period = group.code;
    const parcel = currentLookup;
    setSourceReviewStatus("Đang đọc chứng cứ đối chiếu…");
    try {
      const attributes = await readAttributes(parcel.versionId, parcel.id, abort.signal);
      if (abort.signal.aborted) return;
      const hasEvidence = attributes.attributes.some(attribute => attribute.state === "VERIFIED" && attribute.evidence.length);
      if (!hasEvidence) {
        setSourceReviewStatus("Chưa có thuộc tính kèm chứng cứ đã xác minh.");
        return;
      }
      setComparisonSources(current => ({ ...current, [period]: {
        caseId: saved.id, correspondence: "CONFIRMED", datasetVersionId: parcel.versionId,
        parcel, attributes, attributeCodes: registerAttributeCodes(attributes),
      } }));
      setSourceReviewStatus("Đã chọn nguồn đối chiếu cho phiên làm việc này.");
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setSourceReviewStatus(requestError(failure));
    }
  }

  function bindCoordinateSource(source: { id: string; label: string } | null) {
    setCoordinateSource(source);
    setForm(current => current.coordinates
      ? { ...current, coordinates: { ...current.coordinates, sourceRegionId: source?.id ?? null } }
      : current);
  }

  useEffect(() => {
    if (!saved) return;
    const abort = new AbortController();
    void readReviewHistory(saved.id, abort.signal).then(items => {
      if (!abort.signal.aborted) setReviewHistory(Array.isArray(items) ? items : []);
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setHistoryError(requestError(error));
    });
    return () => abort.abort();
  }, [saved, onSessionExpired]);

  useEffect(() => {
    if (cadRingEdited.current || cadRing || !saved || saved.coordinates || saved.coordinateDraft) return;
    const source = cadPilot?.sources.find(item => item.group === "CADASTRAL_2014");
    const review = reviewHistory.find(item => item.field === "COORDINATES" && !item.previousEvidence);
    if (!source?.tiles || !review?.confirmedValue.startsWith("CAD_NATIVE:")) return;
    try {
      const data: { source?: unknown; points?: unknown } = JSON.parse(review.confirmedValue.slice("CAD_NATIVE:".length));
      if (data.source !== source.tiles.sha256 || !Array.isArray(data.points)
          || !data.points.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) return;
      const text = data.points.map(point => point.join(" ")).join("\n");
      setCadRing(parseCadCoordinates(text, "EAST_NORTH", source.extent));
      setArrivalRequest(value => value + 1);
    } catch {
      setHistoryError("Chưa khôi phục được ranh khảo sát đã lưu.");
    }
  }, [cadPilot, cadRing, reviewHistory, saved]);

  function removeWorkingReview(field: WorkingReview["field"]) {
    setWorkingReviews(current => current.filter(review => review.field !== field));
  }

  function addWorkingReview(review: WorkingReview) {
    if (review.field === "LAND_USER" || review.field === "LAND_TYPE" || review.field === "DECLARED_AREA_M2") {
      const field = review.field;
      setDeclarationDrafts(current => {
        const next = { ...current };
        delete next[field];
        return next;
      });
    }
    setWorkingReviews(current => {
      const retained = current.filter(item => item.field !== review.field || item.value === review.value
        && (item.documentId !== review.documentId || item.batch !== review.batch || item.item !== review.item));
      return [...retained, review];
    });
  }

  function openWorkingField(review: WorkingReview) {
    const source = workingSession?.documents.find(item => item.id === review.documentId);
    const candidate = source?.batches[review.batch]?.fields.find(item => item.field === review.field)?.candidates[review.item];
    if (!workingSession || !source || !candidate || candidate.evidence.locatorType !== "PDF_REGION") return;
    setEvidence(null);
    setSurveyEvidence(null);
    setUploadedEvidence({ path: workingPdfPath(workingSession.id, source.id) + "/content", name: source.name,
      page: candidate.page, bbox: candidate.evidence.locator.bbox ?? null });
  }

  function applyCoordinates(coordinates: CoordinateInput | null, geometry: Geometry | null) {
    if (geometry) setMapMode("PUBLISHED");
    setWorkingReviews(current => current.filter(review => review.field !== "COORDINATES"));
    setCandidateGeometry(null);
    if (coordinateKey(coordinates) !== coordinateKey(form.coordinates)) {
      planningRequest.current?.abort();
      setPlanningRun(null);
      setMapFocus(null);
      previewRequest.current?.abort();
      previewRequest.current = null;
      setPreview(null);
      setPreviewMessage("");
      setSpatialFocus(null);
    }
    if (geometry && !saved) {
      setLandPanelCollapsed(false);
      setLeftTab("spatial");
    }
    setCoordinateGeometry(geometry);
    setForm(current => ({ ...current, coordinates }));
  }

  async function analyzePreview() {
    if (saved || !form.coordinates || previewRequest.current) return;
    const abort = new AbortController();
    previewRequest.current = abort;
    setPreviewMessage("Đang phân tích…");
    try {
      const value = await previewSpatial(form.coordinates, abort.signal);
      if (!abort.signal.aborted) {
        setPreview(value);
        setPreviewMessage("");
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        if (isExpiredSession(error)) onSessionExpired();
        else setPreviewMessage(requestError(error));
      }
    } finally {
      if (previewRequest.current === abort) previewRequest.current = null;
    }
  }

  function startObservedCase() {
    const historic = mapMode === "SCAN" || group?.code === "CADASTRAL_1997";
    const draft = draftFromMap(surveyParcel?.sheet ?? currentLookup?.sheetNumber ?? null,
      surveyParcel?.parcel ?? currentLookup?.parcelNumber ?? null, historic);
    onCreateFromMap(draft, { coordinates: form.coordinates ? { ...form.coordinates, sourceRegionId: null } : null, activeMapVersionId: form.activeMapVersionId,
      selectedParcelVersionId: form.selectedParcelVersionId });
  }

  function editDeclaration(field: DeclarationField, value: string) {
    removeWorkingReview(field);
    // Giá trị vừa sửa cần chọn lại chứng cứ trước khi lưu.
    setDeclarationDrafts(current => ({ ...current, [field]: { value } }));
    setDeclarationTarget(current => current === field ? null : current);
    setOpenRegion(null);
    setSaveState("");
  }

  function clearDeclaration(field: DeclarationField) {
    removeWorkingReview(field);
    setDeclarationDrafts(current => ({ ...current, [field]: null }));
    setDeclarationTarget(current => current === field ? null : current);
    setOpenRegion(null);
    setSaveState("");
  }

  function restoreDeclaration(field: DeclarationField) {
    removeWorkingReview(field);
    setDeclarationDrafts(current => {
      const next = { ...current };
      delete next[field];
      return next;
    });
    setDeclarationTarget(current => current === field ? null : current);
    setOpenRegion(null);
    setSaveState("");
  }

  function selectDeclarationRegion(region: CaseDocumentRegion, label: string) {
    if (!declarationTarget) return;
    const field = declarationTarget;
    setDeclarationDrafts(current => {
      const draft = current[field];
      const value = draft === undefined ? saved?.declarations?.[field]?.value : draft?.value;
      if (!value?.trim()) return current;
      return { ...current, [field]: { value, source: { ...region, label } } };
    });
    setDeclarationTarget(null);
    setSaveState("");
  }

  function confirmDeclarationRegion(field: DeclarationField, confirmed: boolean) {
    setDeclarationDrafts(current => {
      const draft = current[field];
      return draft?.source ? { ...current, [field]: { ...draft, confirmed } } : current;
    });
    setSaveState("");
  }

  function openDeclarationRegion(region: CaseDocumentRegion) {
    setEvidence(null);
    setOpenRegion(region);
    setTask("documents");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveRequest.current || pdfBusy || readOnly || conflict || !form.title.trim()) return;
    const declarations = prepareDeclarations(declarationDrafts, saved?.declarations);
    if (typeof declarations === "string") {
      setSaveState(declarations);
      return;
    }
    const keepDraft = !form.coordinates && Boolean(form.coordinateDraft);
    const nextForm: CaseForm = { ...form, declarations,
      resumeStep: keepDraft ? "COORDINATE_REVIEW" : "WORKSPACE",
      coordinateDraft: keepDraft ? form.coordinateDraft : null };
    const abort = new AbortController();
    saveRequest.current = abort;
    setSaveBusy(true);
    setSaveState("Đang lưu hồ sơ…");
    try {
      const result = workingSession?.documents.length
        ? await saveWorkingCase(nextForm, saved, workingSession, workingReviews, abort.signal)
        : await saveCase(nextForm, saved, abort.signal);
      if (abort.signal.aborted) return;
      if (!saved) {
        onCreated(result.id);
        return;
      }
      setSaved(result);
      setForm(toForm(result));
      setWorkingSession(null);
      setWorkingReviews([]);
      setCoordinateCandidate(null);
      setCandidateGeometry(null);
      setDeclarationDrafts({});
      setDeclarationTarget(null);
      setSaveState("Đã lưu hồ sơ.");
      setRightTab("summary");
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else {
        setSaveState(requestError(failure));
        if (failure instanceof CoreApiError && failure.status === 409) setConflict(true);
      }
    } finally {
      if (!abort.signal.aborted) setSaveBusy(false);
      saveRequest.current = null;
    }
  }

  const historicSheets = vector1997.filter(item => item.extent && (item.reviewPilot || item.report.corroborated > 0));
  const historicOptions = new Map<string, string>();
  for (const item of scans) {
    const label = historicOptions.get(item.id);
    historicOptions.set(item.id, label ? label + " / " + item.label : item.label);
  }
  for (const item of historicSheets) {
    if (!historicOptions.has(item.mapId) || item.reviewPilot) historicOptions.set(item.mapId, item.label);
  }
  const currentScanId = historicOptions.has(scanSheet) ? scanSheet : "";
  const selectedScan = scans.find(item => item.id === currentScanId);
  const localScan = historicSheets.find(item => item.mapId === currentScanId);
  const searchYear = mapMode === "SCAN" || group?.code === "CADASTRAL_1997" ? 1997 : 2014;
  const hasCaseAnalysis = Boolean(cadRing || form.coordinates || planningResult || Object.keys(surveyComparison).length
    || Object.keys(comparisonSources).length || (saved && Object.keys(summaryDeclarations).length));
  const canCompareReference = Boolean(nativeMap && cadGroup === "CADASTRAL_2014" || mapMode === "SCAN" && localScan?.source);
  function chooseHistoricalSheet(id: string) {
    surveyRequest.current?.abort();
    setSurveyParcel(null);
    setSurveyPending("");
    setParcelFocus(undefined);
    setDiscovered(false);
    setReferenceCompare(false);
    setScanSheet(id);
  }

  function openHistoricVectors() {
    lookupRequest.current?.abort();
    setLookupResults([]);
    setLookupMessage("");
    setReferenceCompare(false);
    setParcelFocus(undefined);
    surveyRequest.current?.abort();
    setSurveyParcel(null);
    setSurveyPending("");
    const historic = groups.find(item => item.code === "CADASTRAL_1997");
    setSelection(historic ? { groupCode: historic.code, versionId: historic.defaultVersionId } : null);
    const hasPublishedGeometry = historic?.publishedVersions.some(item => item.id === historic.defaultVersionId && item.hasAnalysisGeometry);
    const pilotSheet = historicSheets.find(sheet => sheet.reviewPilot);
    setScanSheet(!hasPublishedGeometry ? pilotSheet?.mapId ?? "" : "");
    setMapMode(!hasPublishedGeometry && (historicOptions.size > 0 || historic?.defaultVersionId == null) ? "SCAN" : "PUBLISHED");
  }

  const showSpatial = hasCaseAnalysis || Boolean(!saved && form.coordinates);
  const hasLeftPanel = discovered || showSpatial;
  const showLandPanel = hasLeftPanel && !landPanelCollapsed;

  return (
    <div className="atlas-stage" data-inspector-open={occupyMapSide} data-layers-open={layersOpen} data-compact-open={compactTask}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        if (evidence || surveyEvidence || uploadedEvidence) {
          setEvidence(null);
          setSurveyEvidence(null);
          setUploadedEvidence(null);
        } else if (referenceCompare) setReferenceCompare(false);
        else if (task) closeTask();
        else setLandPanelCollapsed(true);
      }}>
      <AtlasToolbar task={task} onTask={openTask} onCases={onOpenCases} panelOpen={layersOpen}
        caseOpen={Boolean(saved)} onCreateCase={startObservedCase}
        onLayers={() => {
          if (!layersOpen && compactTask) closeTask();
          setLayersOpen(open => !open);
        }} dark={dark} onTheme={onTheme}
        onArrival={() => setArrivalRequest(value => value + 1)}
        canCompare={canCompareReference} comparing={referenceCompare}
        onCompare={() => {
          if (!canCompareReference) return;
          if (compactTask) closeTask();
          setLayersOpen(false);
          setReferenceCompare(active => !active);
        }}
        canArrive={nativeMap ? cadRing !== null : Boolean(coordinateGeometry || selected?.geometry
          || version?.sourceRasters.length)} />
      <section className="atlas-map" aria-label="Bản đồ và tọa độ">
        {nativeMap ? <CadPilotMap pilot={nativeMap} ring={cadRing} previewRing={cadPreviewRing} group={cadGroup}
          compareReference={referenceCompare && cadGroup === "CADASTRAL_2014"}
          showCandidate={cadIntersection || cadZone?.ring === cadRing && cadZone?.group === cadGroup}
          surveyOverlap={cadResults?.planning[cadGroup] || null}
          focusedZoneIndex={cadZone?.ring === cadRing && cadZone.group === cadGroup ? cadZone.index : undefined}
          arrivalRequest={arrivalRequest}
          parcelVersionId={nativeParcelVersion?.id} selectedParcelId={surveyParcel?.id ?? selected?.id}
          vectorMap={vector2014} showReview={showCadReview} parcelFocus={parcelFocus}
          hiddenContext={hiddenContext}
          onParcelSelect={discoverCadParcel} onSessionExpired={reportMapExpiration} />
          : mapMode === "SCAN" ? <>
            {localScan ? <LocalScanVectorMap sheet={localScan} parcelFocus={parcelFocus} selectedParcelId={surveyParcel?.id}
              compareReference={referenceCompare}
              onSelect={feature => void loadSurvey(signal => readCadastralVectorParcel(1997, localScan.mapId, feature.id, signal), 1997)}
              onSessionExpired={reportMapExpiration} />
              : selectedScan ? <section aria-label={"Bản quét tờ " + selectedScan.label} className="atlas-historic-scan">
                <MediaPreview key={selectedScan.id} path={"/api/map-library/scans/" + selectedScan.id}
                  mediaType="application/pdf" sizeBytes={0} page={1} bbox={null} rangeSource onSessionExpired={reportMapExpiration} />
              </section> : <AtlasScanLibrary scans={scans} vectorSheets={historicSheets} onChooseSheet={chooseHistoricalSheet}
                onSessionExpired={reportMapExpiration} onOpenParcel={openCadastralSearchHit} onOpenLine={openHistoricalLine} />}
            {(selectedScan || localScan) && <div className="atlas-vector-reference atlas-surface">
              <button type="button" onClick={() => chooseHistoricalSheet("")}>Tất cả tờ 1997</button>
              <span>{selectedScan?.label ?? localScan?.label} · Chờ căn chỉnh</span>
            </div>}
          </>
          : <MapCanvas version={version} targetGeometry={coordinateGeometry}
          selectedGeometry={selected?.geometry ?? null}
          evidenceFocus={candidateGeometry ?? (spatialFocus && spatialFocus.versionId === version?.id ? spatialFocus.geometry
              : planningResult && mapFocus && mapFocus.datasetVersionId === version?.id ? mapFocus.geometry : null)}
          intersections={intersectionGeometry}
          panelLayout={occupyMapSide ? "inspector" : "map"} showAnalysis={showAnalysis} opacity={opacity}
          arrivalRequest={arrivalRequest} onFeatureSelect={selectFeature} onSessionExpired={onSessionExpired} />}
        {!nativeMap && mapMode !== "SCAN" && <div className="atlas-map-status" aria-live="polite">
          {cadNotice && <p className="atlas-surface" role="status">{cadNotice}</p>}
          {mapError && <p className="atlas-surface">{mapError} <button type="button" onClick={() => {
            setMapError("");
            setMapReload(value => value + 1);
          }}>Thử lại</button></p>}
          {pinnedMissing && <p className="atlas-surface core-warning">Phiên bản hồ sơ hiện không khả dụng. ID đã lưu được giữ lại.</p>}
          {selected?.geometry && !currentLookup &&
            <p className="atlas-surface">Ranh thửa đã chọn thuộc phiên bản bản đồ khác.</p>}
        </div>}
      </section>
      <AtlasLayerPanel catalogue={groups} current={group} version={version} open={layersOpen} disabled={saveBusy}
        onBrowse={browse}
        compactControls={cadPilot ? <>
          <button type="button" className="atlas-compact-map" aria-label="Địa chính 1997" title="Địa chính 1997"
            aria-pressed={mapMode === "SCAN"} onClick={openHistoricVectors}>
            <AtlasSourceGlyph code="CADASTRAL_1997" /><span>Địa chính 1997</span>
          </button>
          {cadPilot.sources.map(source => <button key={source.group} type="button"
            className="atlas-compact-map" aria-label={cadSources[source.group]} title={cadSources[source.group]}
            aria-pressed={mapMode === "CAD" && cadGroup === source.group} onClick={() => useCadSource(source.group)}>
            <AtlasSourceGlyph code={source.group} />
            <span>{cadSources[source.group]}</span>
          </button>)}
        </> : undefined}
        symbols={vector2014?.symbols} hiddenContext={hiddenContext}
        onToggleContext={kind => setHiddenContext(items => items.includes(kind) ? items.filter(item => item !== kind) : [...items, kind])}
        libraryControls={cadPilot || scans.length ? <>
          {nativeMap && cadGroup === "CADASTRAL_2014" && <>
            <label className="atlas-check"><input type="checkbox" checked={showCadReview}
              onChange={event => setShowCadReview(event.currentTarget.checked)} />Lớp rà soát</label>
          </>}
          <p className="atlas-source-category">Địa chính</p>
          <button type="button" className="atlas-source" aria-pressed={mapMode === "SCAN"}
            onClick={openHistoricVectors}>
            <span className="atlas-source-thumb" aria-hidden="true">97</span>
            <span className="atlas-source-name">Địa chính 1997</span>
          </button>
          {(["CADASTRAL_2014", "GENERAL_PLANNING", "ZONING_PLANNING", "LAND_USE_PLANNING"] as const).map(source => {
            const raster = cadPilot?.sources.find(item => item.group === source);
            return <div key={source}>
              {source === "GENERAL_PLANNING" && <p className="atlas-source-category">Quy hoạch</p>}
              <button type="button" className="atlas-source" disabled={!raster}
                aria-pressed={mapMode === "CAD" && cadGroup === source}
                onClick={() => useCadSource(source)}>
                <span className="atlas-source-thumb" aria-hidden="true">
                  {raster && <AtlasSourceGlyph code={source} />}
                </span>
                <span className="atlas-source-name">{cadSources[source]}</span>
              </button>
            </div>;
          })}
          {nativeMap && cadRing && <label className="atlas-check">
            <input type="checkbox" checked={cadIntersection} onChange={event => setCadIntersection(event.currentTarget.checked)} />
            Vùng giao ứng viên
          </label>}
        </> : undefined}
        >
        {version && <>
          <label className="atlas-check"><input type="checkbox" checked={showAnalysis}
            onChange={event => setShowAnalysis(event.currentTarget.checked)} /> Ranh giới tra cứu</label>
          {version.sourceRasters.length > 0 && <label>Độ trong suốt ảnh nguồn
            <input type="range" min="0" max="1" step="0.05" value={1 - opacity}
              aria-valuetext={Math.round((1 - opacity) * 100) + "%"}
              onChange={event => setOpacity(1 - event.currentTarget.valueAsNumber)} />
          </label>}
          <ScanLinks key={version.id} versionId={version.id} onSessionExpired={onSessionExpired} />
        </>}
        {group && <MapOriginals key={group.code} group={group.code} onSessionExpired={onSessionExpired} />}
      </AtlasLayerPanel>
      {hasLeftPanel && landPanelCollapsed && <button type="button"
        className="rebuild-land-toggle atlas-surface" aria-expanded={false} aria-controls="rebuild-land-panel"
        onClick={() => setLandPanelCollapsed(false)}><AtlasIcon name="parcel" />Địa chính</button>}
      {hasLeftPanel && <aside id="rebuild-land-panel" className="atlas-inspector atlas-surface atlas-parcel-panel"
        data-land-open={showLandPanel} aria-label="Thông tin địa chính" inert={layersOpen || !showLandPanel}
        aria-hidden={layersOpen || !showLandPanel}>
        <header className="atlas-panel-heading">
          <h2>Thông tin địa chính</h2>
          <button className="atlas-close" type="button" aria-label="Thu gọn thông tin địa chính"
            aria-controls="rebuild-land-panel" aria-expanded={showLandPanel}
            onClick={() => setLandPanelCollapsed(true)}><span aria-hidden="true">−</span></button>
        </header>
        <div className="workspace-tabs" role="group" aria-label="Nội dung địa chính">
          <button type="button" aria-pressed={leftTab === "source"} onClick={() => setLeftTab("source")}>Dữ liệu nguồn</button>
          <button type="button" aria-pressed={leftTab === "spatial"} onClick={() => setLeftTab("spatial")}>Giao cắt</button>
        </div>
        <div className="atlas-inspector-body">
          <div hidden={leftTab !== "spatial"}>
          {saved && savedCoordinates && !inputChanged && <CaseSpatialPanel
            key={saved.id + ":" + savedCoordinates.id} caseId={saved.id} revision={saved.revision}
            inputId={savedCoordinates.id} analyzeOnOpen={analyzeOnOpen}
            onAnalysisComplete={onAnalysisComplete} onSessionExpired={onSessionExpired}
            onFocus={(sourceGroup, sourceVersion, geometry) => {
              const group = groups.find(item => item.code === sourceGroup && item.publishedVersions.some(v => v.id === sourceVersion));
              if (!group) return;
              browse(group, sourceVersion);
              setMapMode("PUBLISHED");
              setSpatialFocus({ versionId: sourceVersion, geometry });
            }}
            onEvidence={openEvidence} />}
          {!saved && form.coordinates && <section aria-label="Giao cắt tra cứu">
            <button type="button" disabled={Boolean(previewRequest.current)} onClick={() => void analyzePreview()}>Phân tích ranh</button>
            {previewMessage && <p role="status">{previewMessage}</p>}
            {preview && Object.entries(preview).map(([code, item]) => <details key={code}>
              <summary>{groups.find(group => group.code === code)?.label ?? cadSources[code as CadGroup] ?? code}</summary>
              {item.status === "INSUFFICIENT_DATA" || item.status === "LIMIT_EXCEEDED" ? <p>Chưa đủ dữ liệu.</p>
                : <><p>{item.status === "PARTIAL" ? "Thiếu căn cứ một phần." : item.items.length ? "Đã phân tích." : "Không có giao cắt diện tích trong vùng phủ."}</p>
                  {item.items.filter(part => part.state === "VERIFIED").map(part => <button key={part.id} type="button"
                    onClick={() => {
                      const source = groups.find(group => group.code === code);
                      if (!source || !item.versionId) return;
                      browse(source, item.versionId);
                      setMapMode("PUBLISHED");
                      setSpatialFocus({ versionId: item.versionId, geometry: part.geometry });
                    }}>{part.parcelNumber ? "Tờ " + part.sheetNumber + " · Thửa " + part.parcelNumber : part.landCode}
                    {" · "}{formatCadValue(part.areaM2)} m² · {formatCadValue(part.percent)}%</button>)}</>}
            </details>)}
          </section>}
          {!showSpatial && <p>Chưa có ranh đủ điều kiện phân tích.</p>}
          </div>
          <div hidden={leftTab !== "source"}>
          {surveyPending && <p role="status">{surveyPending}</p>}
          {surveyParcel && <>
            <SurveyParcelDetails key={surveyParcel.id} parcel={surveyParcel} onEvidence={openSurveyField}
              onScan={item => {
                setEvidence(null);
                setSurveyEvidence(null);
                setUploadedEvidence(item);
              }}
              overlap={cadResults?.parcels?.find(hit => hit.id === surveyParcel.id)} />
            <button type="button" onClick={() => {
              const period = surveyParcel.year === 1997 ? "CADASTRAL_1997" : "CADASTRAL_2014";
              setSurveyComparison(previous => ({ ...previous, [period]: surveyParcel }));
              openTask("case");
              setCaseAnalysisOpen(true);
            }}>Đưa vào đối chiếu</button>
          </>}
          {!surveyParcel && !surveyPending && currentLookup && <>
            <ParcelPanel mode="detail" group={group} version={version} mapGroups={[]} selected={currentLookup} coordinates={null}
              coordinateSource={null} readOnly={readOnly || saveBusy} onSelectParcel={selectParcel}
              onCoordinates={() => undefined} onClearCoordinateSource={() => undefined}
              onSessionExpired={onSessionExpired} onEvidence={openEvidence} />
            {saved && <button type="button" onClick={() => void confirmComparisonSource()}>Xác nhận đúng thửa đối chiếu</button>}
          </>}
          {sourceReviewStatus && <p role="status">{sourceReviewStatus}</p>}
          {saved && (currentLookup || surveyParcel) && <table className="core-table core-comparison">
            <caption>Đối chiếu số hiệu</caption>
            <tbody>
              <tr><th scope="row">Số tờ</th><td>{compareIdentifier(form.sheetNumber, surveyParcel?.sheet ?? currentLookup?.sheetNumber)}</td></tr>
              <tr><th scope="row">Số thửa</th><td>{compareIdentifier(form.parcelNumber, surveyParcel?.parcel ?? currentLookup?.parcelNumber)}</td></tr>
            </tbody>
          </table>}
          {hasCaseAnalysis && <details className="atlas-case-section" open={caseAnalysisOpen}
            onToggle={event => setCaseAnalysisOpen(event.currentTarget.open)}>
            <summary>Đối chiếu và quy hoạch</summary>
          <section aria-label="Kết quả thẩm định hồ sơ">
            {<HistoricalLookup key={JSON.stringify([currentSheetNumber, currentParcelNumber])}
              onSessionExpired={reportMapExpiration}
              currentSheet={currentSheetNumber} currentParcel={currentParcelNumber}
              canRecord={!readOnly && !conflict} onOpenParcel={openCadastralSearchHit}
              onOpenLine={openHistoricalLine}
              onRecord={(line, sheet, parcel) => {
                const locator = surveyOriginalPath(line.source) + "#page=" + line.page;
                const note = "Đã đối chiếu dòng sổ 1997"
                  + (sheet && parcel ? " · Tờ " + sheet + ", thửa " + parcel : "")
                  + " · Trang PDF " + line.page + " · Vùng " + line.bbox.join(", ")
                  + "\n" + locator;
                const combined = [form.notes?.trim(), note].filter(Boolean).join("\n\n");
                if (combined.length > 10000) return false;
                if (!form.notes?.includes(note)) setForm(current => ({ ...current, notes: combined }));
                return true;
              }} />}
            {cadRing && <section className="core-section" aria-label="Giao cắt trong hệ tọa độ CAD">
              <h3>Địa chính 2014</h3>
              {cadResults?.parcels === undefined
                ? <p role="status">{cadQueryError === cadRing ? "Chưa truy vấn được kho địa chính." : "Đang tìm thửa giao cắt…"}</p>
                : cadResults.parcels.length === 0
                  ? <p>Chưa tìm thấy giao cắt trong phần ranh đã đối chứng.</p>
                  : <ul>{cadResults.parcels.map(hit => <li key={hit.id}>
                    <button type="button" onClick={() => openCadastralSearchHit(hit)}>
                      Tờ {hit.sheet} · Thửa {hit.parcel} · {formatCadValue(hit.areaCad2)} CAD² · {formatCadValue(hit.percent)}%
                    </button>
                  </li>)}</ul>}
              <h3>Quy hoạch khảo sát</h3>
              <p>Đơn vị CAD². CRS và vùng phủ quy hoạch chưa xác minh.</p>
              {planningGroups.map(({ code, label }) => {
                const result = cadResults?.planning[code];
                return <section key={code} aria-label={label}>
                  <h4>{label}</h4>
                  {result === undefined ? <p>Đang phân tích…</p>
                    : result === "error" ? <p>Chưa truy vấn được nguồn.</p>
                    : result.status === "INSUFFICIENT_DATA" || result.areaCad2 == null
                      ? <p>Chưa đủ dữ liệu giao cắt.</p>
                      : <>
                        <p>Phần giao hợp nhất {formatCadValue(result.areaCad2)} CAD²
                          {result.parcelAreaCad2 && <> · {formatCadValue(result.areaCad2 / result.parcelAreaCad2 * 100)}%</>}</p>
                        {result.classifiedAreaCad2 != null &&
                          <p>Chưa phân loại {formatCadValue(Math.max(0, result.areaCad2 - result.classifiedAreaCad2))} CAD²</p>}
                        {result.outsideObservedCad2 != null &&
                          <p>Ngoài vùng nguồn quan sát được {formatCadValue(result.outsideObservedCad2)} CAD²</p>}
                        {result.overlap && <p className="core-warning">Các vùng nguồn có phần chồng lấn.</p>}
                        <ul>{result.zones?.map((zone, index) => <li key={zone.handle + ":" + index}>
                          <button type="button" onClick={() => {
                            useCadSource(code);
                            setCadZone({ ring: cadRing, group: code, index });
                          }}>{[zone.code, zone.name].filter(Boolean).join(" · ") || "Vùng chưa xác minh loại đất"}
                            {" · "}{formatCadValue(zone.areaCad2)} CAD² · {formatCadValue(zone.ratioPercent)}%</button>
                        </li>)}</ul>
                        {result.sourceId && <a href={surveyOriginalPath(result.sourceId)}>Mở bản vẽ nguồn</a>}
                      </>}
                </section>;
              })}
            </section>}
          <section className="core-section" aria-label="Phân tích quy hoạch hồ sơ">
            {!form.coordinates && !cadRing && <p>Chưa có ranh thửa để phân tích.</p>}
            {form.coordinates && !hasPlanningSources && <p>Chưa có nguồn quy hoạch đủ điều kiện.</p>}
            {currentPlanning?.state === "loading" && <p role="status">Đang phân tích…</p>}
            {currentPlanning?.state === "error" && <>
              <p role="alert">{currentPlanning.message}</p>
              <button type="button" onClick={() => retryPlanning(value => value + 1)}>Thử lại</button>
            </>}
            {planningResult?.warnings.map(warning => (
              <p className="core-warning" key={JSON.stringify(warning)}>
                {planningGroups.find(item => item.code === warning.group)?.label}: {warning.firstLandUseCode}
                {" và "}{warning.secondLandUseCode} chồng {new Intl.NumberFormat("vi-VN", {
                  maximumFractionDigits: 3,
                }).format(warning.overlapAreaM2)} m².
              </p>
            ))}
            <AssessmentSummary caseDetail={{
                id: saved?.id ?? "", revision: saved?.revision ?? 0,
                notes: form.notes, sheetNumber: currentSheetNumber, parcelNumber: currentParcelNumber,
                declarations: summaryDeclarations,
              }}
              historicalSources={comparisonSources} surveySources={surveyComparison} onOpenSurveyField={openSurveyField}
              planningResults={canUseSavedPlanningInput ? planningResult?.planningResults : undefined}
              onOpenEvidence={item => openEvidence(item.linkId, item.attributeId, item.parcelVersionId, item.datasetVersionId)}
              onOpenDocumentRegion={openDeclarationRegion} onOpenMapPosition={openMapPosition} />
            {!canUseSavedPlanningInput && planningResult && planningGroups.map(group => {
              const result = planningResult.planningResults[group.code];
              if (!result) return null;
              return <section key={group.code} aria-label={group.label}>
                <h4>{group.label}</h4>
                {result.status === "INSUFFICIENT_DATA" && <p>Chưa đủ dữ liệu đã xác minh.</p>}
                {result.status === "ANALYZED" && (!result.items.length || result.items.every(item => item.intersectionAreaM2 === 0))
                  && <p>Không giao diện tích trong vùng phủ đã xác minh.</p>}
                {result.status === "ANALYZED" && <ul>{result.items.map(item => {
                  if (item.intersectionAreaM2 === null || item.intersectionAreaM2 <= 0) return null;
                  return <li key={item.id}>
                    {item.landUseCode} · {item.intersectionAreaM2.toLocaleString("vi-VN")} m²
                    {item.intersectionPercent !== null && <> · {item.intersectionPercent.toLocaleString("vi-VN")}%</>}
                    {" · "}{item.sourceVersion.label}
                    {item.evidence?.map((source, index) => source.kind === "MAP" && <button type="button"
                      key={index} onClick={() => openMapPosition(source.position)}>Xem vị trí nguồn</button>)}
                  </li>;
                })}</ul>}
              </section>;
            })}
          </section>
          </section>
          </details>}
          </div>
        </div>
      </aside>}
      {saved && task === null && <button type="button" className="workspace-case-reopen atlas-surface"
        aria-controls="atlas-inspector" onClick={() => openTask("case")}><AtlasIcon name="cases" /> Hồ sơ</button>}
      <aside id="atlas-inspector" className="atlas-inspector atlas-surface" data-open={task !== null}
        data-layout={compactTask ? "popover" : "panel"} data-task={task}
        style={compactTask && anchorLeft !== undefined ? {
          marginLeft: 0,
          left: "clamp(12px, " + (anchorLeft - 102) + "px, max(12px, calc(100vw - 407px)))",
          top: findTop,
        } : undefined}
        role={compactTask ? "dialog" : undefined}
        aria-label={task === "find" ? "Tìm thửa" : compactTask ? "Xác định thửa" : "Hồ sơ đang thẩm định"}
        tabIndex={-1} ref={inspector} inert={task === null} aria-hidden={task === null}>
        <header className="atlas-panel-heading">
          {task === "coordinates" ? <div className="atlas-identify-modes" role="group" aria-label="Cách xác định thửa">
            <span>Nhập tọa độ</span>
            <button type="button" onClick={() => openTask("upload")}>Quét PDF</button>
          </div> : <h2>{task === "find" ? "Tìm thửa" : "Hồ sơ đang thẩm định"}</h2>}
          <div className="atlas-inspector-actions">
            <button className="atlas-close" type="button" aria-label={task === "find" ? "Đóng tìm thửa" : compactTask ? "Đóng xác định thửa" : "Đóng bảng thẩm định"} onClick={closeTask}>
              <AtlasIcon name="close" />
            </button>
          </div>
        </header>
        {saved && occupyMapSide && <div className="workspace-tabs" role="group" aria-label="Nội dung hồ sơ">
          <button type="button" aria-pressed={rightTab === "summary" && task === "case"} onClick={() => { setRightTab("summary"); setTask("case"); }}>Hồ sơ</button>
          <button type="button" aria-pressed={rightTab === "documents" || task === "documents" || task === "upload"}
            onClick={() => { setRightTab("documents"); setTask("documents"); }}>Tài liệu</button>
          <button type="button" aria-pressed={rightTab === "result" && task === "case"} onClick={() => { setRightTab("result"); setTask("case"); }}>Kết quả</button>
        </div>}
        <div className="atlas-inspector-body" data-task={task}>
          {saved && occupyMapSide && task === "case" && rightTab === "summary" && <section className="workspace-confirmed" aria-label="Thông tin đã xác nhận">
            <header><div><small>{saved.code}</small><h3>{saved.title}</h3></div>
              {!readOnly && <button type="button" onClick={() => setRightTab("edit")}>Chỉnh sửa</button>}</header>
            <dl>{[
              { label: "Người đăng ký", field: "APPLICANT_NAME", value: saved.intake?.applicantName },
              { label: "Số tờ ghi trong hồ sơ", field: "SHEET_NUMBER", value: saved.sheetNumber },
              { label: "Số thửa ghi trong hồ sơ", field: "PARCEL_NUMBER", value: saved.parcelNumber },
              { label: "Địa chỉ thửa đất", field: "PARCEL_ADDRESS", value: saved.intake?.parcelAddress },
              { label: "Người sử dụng đất", field: "LAND_USER", value: saved.declarations?.LAND_USER?.value },
              { label: "Loại đất khai báo", field: "LAND_TYPE", value: saved.declarations?.LAND_TYPE?.value },
              { label: "Diện tích khai báo (m²)", field: "DECLARED_AREA_M2", value: saved.declarations?.DECLARED_AREA_M2?.value },
              { label: "Nguồn gốc sử dụng", field: "LAND_ORIGIN", value: saved.intake?.landOrigin },
              { label: "Ghi chú", field: "", value: saved.notes },
            ].filter(item => item.value).map(item => {
              const proof = reviewHistory.find(entry => entry.field === item.field && !entry.previousEvidence
                && entry.confirmedValue === item.value);
              const field = declarationFields.find(entry => entry.key === item.field)?.key;
              const declaration = field ? saved.declarations?.[field] : undefined;
              return <div key={item.label}><dt>{item.label}</dt><dd>{proof
                ? <button type="button" className="core-text-button" onClick={() => {
                  setEvidence(null); setSurveyEvidence(null);
                  setUploadedEvidence({ path: "/api/appraisal/cases/" + saved.id + "/documents/" + proof.documentId + "/content",
                    name: proof.filename, page: proof.locator.page, bbox: proof.locator.bbox ?? null });
                }}>{item.value}</button>
                : declaration?.documentId && declaration.sourceRegionId
                  ? <button type="button" className="core-text-button" onClick={() => openDeclarationRegion({
                    documentId: declaration.documentId!, regionId: declaration.sourceRegionId!,
                  })}>{item.value}</button> : item.value}</dd></div>;
            })}</dl>
            {saved.intake && <SavedIntakeDetails intake={saved.intake} />}
            {saved.coordinateDraft && !form.coordinates && !cadRing && <div>
              <p>Đã nhận {saved.coordinateDraft.split("\n").length} điểm tọa độ. Chưa dựng ranh.</p>
              <button type="button" className="core-primary" onClick={() => openTask("coordinates")}>
                Mở tọa độ trên bản đồ
              </button>
            </div>}
            {!readOnly && <button type="button" className="core-text-button" onClick={() => onEditIntake(saved)}>Chỉnh sửa thông tin tiếp nhận</button>}
          </section>}
          {saved && task === "case" && rightTab === "result" && <section aria-label="Kết quả hồ sơ">
            <p>{savedCoordinates ? "Đã lưu ranh thẩm định." : "Chưa có ranh xác nhận."}</p>
            <button type="button" onClick={() => { setLeftTab("spatial"); setLandPanelCollapsed(false); }}>Mở kết quả giao cắt</button>
          </section>}
          <section aria-label="Dữ liệu địa chính" hidden={task !== "find"}>
            {!vector2014 && <ParcelPanel mode="lookup" group={group} version={version} mapGroups={[]} selected={null} coordinates={null}
              coordinateSource={null} readOnly={readOnly || saveBusy} onSelectParcel={selectParcel}
              onCoordinates={() => undefined} onClearCoordinateSource={() => undefined}
              onSessionExpired={onSessionExpired} onEvidence={openEvidence} />}
            <form className="core-form atlas-search-parcel" onSubmit={event => void submitCadastralSearch(event)}>
              <p className="atlas-search-year">Địa chính {searchYear}</p>
              <div className="core-fields-two">
                <label>Lọc theo số tờ<input name="sheet" maxLength={36} /></label>
                <label>Lọc theo số thửa<input name="parcel" inputMode="numeric" maxLength={10} /></label>
              </div>
              <label>Tìm theo tên người sử dụng<input name="owner" type="search" maxLength={100} /></label>
              <button type="submit">Tra cứu</button>
              {lookupMessage && <p role="status">{lookupMessage}</p>}
              {lookupResults.length > 1 && <ul className="atlas-parcel-results">
                {lookupResults.map(hit => <li key={hit.mapId + hit.id}>
                  <button type="button" onClick={() => openCadastralSearchHit(hit)}>
                    {hit.sheet ? "Tờ " + hit.sheet : "Chưa rõ tờ"} · Thửa {hit.parcel}
                    {hit.state === "CANDIDATE" ? " · Ứng viên" : hit.state === "NOT_DIGITIZED" ? " · Chưa có ranh" : ""}
                    {hit.owner ? " · " + hit.owner : ""}
                    {" · "}{hit.extent ? "Có ranh đối chứng" : "Chưa có ranh đủ căn cứ"}
                  </button>
                </li>)}
              </ul>}
            </form>
          </section>
          <section aria-label="Nhập tọa độ thửa" hidden={task !== "coordinates"}>
            {canSurvey && coordinateVersion && <button type="button" className="atlas-coordinate-source"
              onClick={() => setSurveyMode(!useSurvey)}>
              {useSurvey ? "Dùng nguồn đã xác minh CRS" : "Nhập theo bản CAD đang xem"}
            </button>}
            {useSurvey ? <form className="core-form" onSubmit={applyCadCoordinates}>
              <p className="atlas-coordinate-crs">Khảo sát CAD · CRS chưa xác minh</p>
              {cadOcrPage !== null && <p>Bảng OCR trang {cadOcrPage}. Đối chiếu nội dung với tài liệu gốc trước khi dùng.</p>}
              <label>Danh sách điểm CAD
                <textarea rows={5} value={cadText} onChange={event => {
                  setCadText(event.currentTarget.value);
                  setCadAxisOptions([]);
                  setCadCoordinateError("");
                  setCadPreviewRing(null);
                  setCadReviewed(false);
                }} />
              </label>
              {cadOcrPage !== null && <label>Số điểm khác nhau theo bảng gốc
                <input type="number" min={3} max={2000} value={cadExpectedPoints} onChange={event => {
                  setCadExpectedPoints(event.currentTarget.value);
                  setCadReviewed(false);
                }} />
              </label>}
              {cadOcrPage !== null && <label className="atlas-check">
                <input type="checkbox" checked={cadReviewed}
                  onChange={event => setCadReviewed(event.currentTarget.checked)} />
                Tôi đã đối chiếu bảng tọa độ với tài liệu gốc
              </label>}
              <button type="submit" className="core-primary">Dựng thửa</button>
              {cadAxisOptions.map(option => <button key={option.axis} type="button" disabled={cadOcrPage !== null && !cadReviewed}
                onClick={() => selectCadRing(option.ring)}>{projectedOrderLabel[option.axis]}</button>)}
              {cadPreviewRing && <>
                <p role="status">Ranh cam là đề xuất OCR. Ranh đang dùng vẫn được giữ nguyên.</p>
                <button type="button" disabled={!cadReviewed} onClick={() => acceptCadRing(cadPreviewRing)}>Xác nhận ranh đề xuất</button>
              </>}
              {cadCoordinateError && <p role="alert">{cadCoordinateError}</p>}
            </form> : <ParcelPanel mode="coordinates" group={null} version={null} mapGroups={groups} selected={null} coordinates={form.coordinates}
              coordinateDraft={form.coordinateDraft}
              coordinateSource={coordinateSource} readOnly={readOnly || saveBusy} onSelectParcel={selectParcel}
              onCoordinates={(input, geometry) => {
                applyCoordinates(input, geometry);
                if (geometry) closeTask();
              }} onSessionExpired={onSessionExpired}
              onClearCoordinateSource={() => bindCoordinateSource(null)} onEvidence={openEvidence} />}
          </section>
          <details className="atlas-case-section" hidden={!occupyMapSide || readOnly || Boolean(saved && task !== "upload" && task !== "documents" && rightTab !== "documents")} open={task === "upload" || undefined}>
            <summary>Quét PDF</summary>
            {!readOnly && <WorkingPdfPanel
              caseId={saved?.id} session={workingSession} onSession={setWorkingSession} onBusy={setPdfBusy}
              disabled={saveBusy || conflict} onSessionExpired={onSessionExpired}
              current={{
                SHEET_NUMBER: currentSheetNumber,
                PARCEL_NUMBER: currentParcelNumber,
                LAND_USER: summaryDeclarations.LAND_USER?.value,
                LAND_TYPE: summaryDeclarations.LAND_TYPE?.value,
                DECLARED_AREA_M2: summaryDeclarations.DECLARED_AREA_M2?.value,
              }}
              reviews={workingReviews} onReview={addWorkingReview}
              onSourcePreview={item => {
                setEvidence(null);
                setSurveyEvidence(null);
                setUploadedEvidence(item);
              }}
              onCoordinates={(table, review) => {
                setCandidateGeometry(null);
                setCoordinateCandidate({ table, review });
              }} />}
            {canSurvey && coordinateCandidate && <button type="button" onClick={() => {
              useCadSource("CADASTRAL_2014");
              setCadPreviewRing(null);
              setCadOcrReview(coordinateCandidate.review);
              setCadText(coordinateCandidate.table.points.map(point => point.join(" ")).join("\n"));
              setCadOcrPage(coordinateCandidate.table.page);
              setCadExpectedPoints(String(extractedPointCount(coordinateCandidate.table) ?? ""));
              setCadAxisOptions([]);
              setCadHeader(coordinateCandidate.table.evidence.excerpt);
              setSurveyMode(true);
              setCadReviewed(false);
              setCadCoordinateError("");
              openTask("coordinates");
            }}>Đối chiếu bảng OCR trong khảo sát CAD</button>}
            {coordinateCandidate && coordinateVersion && <ReviewCoordinates
              key={[coordinateVersion.id, coordinateCandidate.review.documentId, coordinateCandidate.review.batch, coordinateCandidate.review.item].join(":")}
              table={coordinateCandidate.table} version={coordinateVersion} onPreview={geometry => {
                setCandidateGeometry(geometry);
                if (geometry) setMapMode("PUBLISHED");
              }}
              onSessionExpired={onSessionExpired} onAccept={(input, geometry) => {
                applyCoordinates(input, geometry);
                addWorkingReview({ ...coordinateCandidate.review, value: "Tọa độ đã đối chiếu" });
                setCoordinateCandidate(null);
                openTask("case");
              }} />}
          </details>
          {saveState && occupyMapSide && <p role="status">{saveState}</p>}
          <section aria-label="Chỉnh sửa hồ sơ" hidden={!occupyMapSide || Boolean(saved && (task !== "case" || rightTab !== "edit"))}>
          <form className="core-form core-case-form" onSubmit={event => void submit(event)}>
            <fieldset className="core-fieldset" disabled={readOnly || saveBusy}>
              <legend>Thông tin khai báo</legend>
              <label>Nội dung thẩm định<input value={form.title} required maxLength={255}
                onChange={event => setForm({ ...form, title: event.currentTarget.value })} /></label>
              <div className="core-fields-two">
                <label>Số tờ hồ sơ<input value={currentSheetNumber ?? ""} maxLength={30}
                  onChange={event => {
                    removeWorkingReview("SHEET_NUMBER");
                    setForm({ ...form, sheetNumber: event.currentTarget.value });
                  }} /></label>
                <label>Số thửa hồ sơ<input value={currentParcelNumber ?? ""} maxLength={30}
                  onChange={event => {
                    removeWorkingReview("PARCEL_NUMBER");
                    setForm({ ...form, parcelNumber: event.currentTarget.value });
                  }} /></label>
              </div>
              {(reviewedFields.has("SHEET_NUMBER") || reviewedFields.has("PARCEL_NUMBER")) && <div className="core-actions">
                {(["SHEET_NUMBER", "PARCEL_NUMBER"] as const).map(field => {
                  const review = reviewedFields.get(field);
                  return review && <button type="button" key={field} onClick={() => openWorkingField(review)}>
                    {reviewFieldLabels[field]} · {review.value}
                  </button>;
                })}
              </div>}
              {declarationFields.map(({ key, label }) => {
                const stored = saved?.declarations?.[key];
                const draft = declarationDrafts[key];
                const reviewed = reviewedFields.get(key);
                const value = reviewed?.value ?? (draft === undefined ? stored?.value ?? "" : draft?.value ?? "");
                const source = draft?.source;
                return (
                  <div key={key} className="core-form">
                    <label>{label}<input value={value} maxLength={255}
                      inputMode={key === "DECLARED_AREA_M2" ? "decimal" : "text"}
                      onChange={event => editDeclaration(key, event.currentTarget.value)} /></label>
                    {draft === null && stored && <>
                      <p role="status">Sẽ xóa khi lưu hồ sơ.</p>
                      <button type="button" onClick={() => restoreDeclaration(key)}>Hoàn tác xóa {label}</button>
                    </>}
                    {draft !== null && <>
                      {reviewed ? <>
                        <p className="core-muted">Đã xác nhận từ PDF · Chờ lưu hồ sơ</p>
                        <button type="button" onClick={() => openWorkingField(reviewed)}>{reviewed.value}</button>
                      </> : source ? <>
                        <p className="core-muted">{source.label}</p>
                        <button type="button" onClick={() => openDeclarationRegion(source)}>Mở vùng đã chọn cho {label}</button>
                        <label><input type="checkbox" checked={draft.confirmed === true}
                          onChange={event => confirmDeclarationRegion(key, event.currentTarget.checked)} />
                          Xác nhận chứng cứ cho {label}
                        </label>
                      </> : <>
                        {stored?.sourceRegionId ? (
                          draft !== undefined
                            ? <p className="core-muted">Chứng cứ đã lưu thuộc giá trị trước khi sửa. Nếu đổi giá trị, cần xác nhận lại chứng cứ.</p>
                            : stored.documentId
                              ? <button type="button" onClick={() => openDeclarationRegion({
                                documentId: stored.documentId!, regionId: stored.sourceRegionId!,
                              })}>Xem chứng cứ đã lưu: {label}</button>
                              : <p className="core-muted">Chứng cứ đã lưu không còn khả dụng.</p>
                        ) : value.trim() && <p className="core-muted">Chưa có chứng cứ.</p>}
                      </>}
                      <div className="core-actions">
                        {saved && value.trim() && <button type="button"
                          aria-pressed={declarationTarget === key} onClick={() => {
                            setEvidence(null);
                            setDeclarationTarget(current => current === key ? null : key);
                            setTask("documents");
                          }}>Chọn vùng chứng cứ cho {label}</button>}
                        {(stored || value.trim()) &&
                          <button type="button" onClick={() => clearDeclaration(key)}>Xóa {label}</button>}
                        {draft !== undefined &&
                          <button type="button" onClick={() => restoreDeclaration(key)}>Hoàn tác sửa {label}</button>}
                      </div>
                    </>}
                  </div>
                );
              })}
              {(cadRing || form.coordinates) && <details>
                <summary>Bảng tọa độ đã xác nhận</summary>
                <p>{cadRing ? "Tọa độ CAD khảo sát · chưa xác minh CRS"
                  : "Tọa độ đã xác nhận · " + (form.coordinates?.axisOrder.startsWith("EAST") ? "Đông / Bắc" : "Theo thứ tự nguồn")}</p>
                <table className="core-table">
                  <thead><tr><th scope="col">Điểm</th><th scope="col">{cadRing ? "Đông" : "Cột 1"}</th>
                    <th scope="col">{cadRing ? "Bắc" : "Cột 2"}</th></tr></thead>
                  <tbody>{(cadRing ? cadRing.slice(0, -1) : form.coordinates?.points ?? []).map(([first, second], index) =>
                    <tr key={index}><th scope="row">{index + 1}</th><td>{first}</td><td>{second}</td></tr>)}</tbody>
                </table>
              </details>}
              <label>Ghi chú<textarea rows={3} value={form.notes ?? ""} maxLength={10000}
                onChange={event => setForm({ ...form, notes: event.currentTarget.value })} /></label>
              <label>Trạng thái hồ sơ<select value={form.status}
                onChange={event => setForm({ ...form, status: event.currentTarget.value === "IN_PROGRESS" ? "IN_PROGRESS" : "DRAFT" })}>
                <option value="DRAFT">Nháp</option><option value="IN_PROGRESS">Đang xử lý</option>
                {readOnly && <option value="COMPLETED">Hoàn tất</option>}
              </select></label>
              <button type="submit" className="core-primary" disabled={conflict || pdfBusy}>Lưu hồ sơ</button>
            </fieldset>
            {conflict && <button type="button" onClick={onReload}>Tải bản đã lưu mới nhất</button>}
          </form>
          </section>
          <details className="atlas-case-section" hidden={!occupyMapSide || !saved || task !== "documents" && rightTab !== "documents"} open={task === "documents" || undefined}>
            <summary>Tài liệu đã lưu</summary>
            {historyError && <p role="status">{historyError}</p>}
            {!!reviewHistory.length && <details>
              <summary>Lịch sử xác nhận và chứng cứ</summary>
              <ul>{reviewHistory.map(item => <li key={[item.revision, item.field, item.regionId].join(":")}>
                {item.field === "COORDINATES" ? "Tọa độ" : reviewFieldLabels[item.field as keyof typeof reviewFieldLabels] ?? item.field}
                {" · phiên bản "}{item.revision}{item.previousEvidence ? " · chứng cứ trước đó · " : " · "}
                <button type="button" onClick={() => openDeclarationRegion({
                  documentId: item.documentId, regionId: item.regionId,
                })}>{item.filename} · trang {item.locator.page}</button>
              </li>)}</ul>
            </details>}
            {saved && <CaseDocumentsPanel caseId={saved.id} evidence={null} readOnly={readOnly || saveBusy}
              onCloseEvidence={() => setEvidence(null)} onSessionExpired={onSessionExpired}
              openRegion={openRegion} onCloseRegion={() => setOpenRegion(null)}
              declarationTarget={declarationFields.find(item => item.key === declarationTarget)?.label ?? null}
              onSelectDeclarationRegion={selectDeclarationRegion}
              onSelectSource={(id, label) => bindCoordinateSource({ id, label })} />}
          </details>
        </div>
      </aside>
      {(surveyEvidence || evidence || uploadedEvidence) && <AtlasEvidence key={
          surveyEvidence ? surveyEvidence.source + surveyEvidence.code + (surveyEvidence.cell ?? surveyEvidence.page)
            : evidence?.linkId ?? (uploadedEvidence && uploadedEvidence.path + "#" + uploadedEvidence.page) ?? ""}
        field={surveyEvidence} selection={evidence} uploaded={uploadedEvidence} onSessionExpired={reportMapExpiration}
        onClose={() => { setSurveyEvidence(null); setEvidence(null); setUploadedEvidence(null); }} />}
    </div>
  );
}

function registerAttributeCodes(attributes: ParcelAttributes) {
  const verified = new Set(attributes.attributes.filter(item => item.state === "VERIFIED").map(item => item.code));
  return {
    landUser: verified.has("REGISTER_LAND_USER") ? "REGISTER_LAND_USER" : undefined,
    landType: verified.has("REGISTER_CURRENT_LAND_TYPE") ? "REGISTER_CURRENT_LAND_TYPE" : undefined,
    ledgerArea: verified.has("REGISTER_CURRENT_AREA_M2") ? "REGISTER_CURRENT_AREA_M2" : undefined,
  };
}

function extractedPointCount(table: WorkingPdfBatch["coordinateTables"][number]) {
  const count = "expectedPointCount" in table ? table.expectedPointCount : null;
  return typeof count === "number" && Number.isInteger(count) && count >= 3 ? count : null;
}

function matchesPointCount(points: CoordinateInput["points"], count: string) {
  const expected = Number(count);
  if (!Number.isInteger(expected) || expected < 3 || expected > 2000) return false;
  return new Set(points.map(point => point.join(","))).size === expected;
}

function ReviewCoordinates({ table, version, onPreview, onAccept, onSessionExpired }: {
  table: WorkingPdfBatch["coordinateTables"][number];
  version: MapVersion;
  onPreview: (geometry: Geometry | null) => void;
  onAccept: (input: CoordinateInput, geometry: Geometry) => void;
  onSessionExpired: () => void;
}) {
  const [text, setText] = useState(() => table.points.map(point => point.join(" ")).join("\n"));
  const geographic = version.crsKind === "GEOGRAPHIC";
  const [options, setOptions] = useState<Awaited<ReturnType<typeof validateCoordinateOrders>>>([]);
  const [crsReviewed, setCrsReviewed] = useState(false);
  const [pointCount, setPointCount] = useState(String(extractedPointCount(table) ?? ""));
  const [tableReviewed, setTableReviewed] = useState(false);
  const documentedCrs = /\bEPSG\s*:\s*(\d+)\b/i.exec(table.crsText ?? "")?.[1];
  const needsCrsReview = documentedCrs !== String(version.srid);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<{ input: CoordinateInput; geometry: Geometry } | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);
  function clearPreview() {
    inFlight.current?.abort();
    inFlight.current = null;
    setPreview(null);
    setOptions([]);
    onPreview(null);
    setNotice("");
  }

  async function validate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearPreview();
    if (!tableReviewed) {
      setNotice("Đối chiếu và xác nhận đầy đủ số điểm theo bảng gốc.");
      return;
    }
    if (version.srid === null || needsCrsReview && !crsReviewed) {
      setNotice("Hãy đối chiếu CRS của bảng với tài liệu gốc trước khi dựng ranh.");
      return;
    }
    let coordinates: CoordinateInput["points"];
    try {
      coordinates = parseCoordinatePoints(text);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Danh sách tọa độ chưa hợp lệ.");
      return;
    }
    if (!matchesPointCount(coordinates, pointCount)) {
      setNotice("Số điểm chưa khớp bảng gốc. Bổ sung các dòng còn thiếu.");
      return;
    }
    const input = { datasetVersionId: version.id, srid: version.srid, axisOrder: "EAST_NORTH" as const, points: coordinates };
    const abort = new AbortController();
    inFlight.current = abort;
    setNotice("Đang kiểm tra hình học trên PostGIS…");
    try {
      const valid = await validateCoordinateOrders(input, geographic, abort.signal);
      if (abort.signal.aborted) return;
      const header = !geographic ? orderFromHeader(table.evidence.excerpt) : undefined;
      const chosen = header ? valid.find(option => option.input.axisOrder === header) : undefined;
      const suggestion = chosen ?? (valid.length === 1 && !header ? valid[0] : undefined);
      if (suggestion) {
        setPreview(suggestion);
        onPreview(suggestion.geometry);
        setNotice("Kiểm tra ranh xem trước trước khi xác nhận.");
      } else if (valid.length) {
        setOptions(valid);
        setNotice("Xác nhận thứ tự theo bảng trong PDF.");
      } else {
        setNotice("Hình học chưa hợp lệ. Kiểm tra tọa độ và CRS.");
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice(requestError(error));
    } finally {
      if (inFlight.current === abort) inFlight.current = null;
    }
  }

  return <form className="core-form" aria-label="Đối chiếu tọa độ OCR" onSubmit={event => void validate(event)}>
    <label>Tọa độ X Y<textarea rows={5} value={text} onChange={event => {
      clearPreview();
      setText(event.currentTarget.value);
      setTableReviewed(false);
    }} /></label>
    <label>Số điểm khác nhau theo bảng gốc
      <input type="number" min={3} max={2000} value={pointCount} onChange={event => {
        clearPreview();
        setPointCount(event.currentTarget.value);
        setTableReviewed(false);
      }} />
    </label>
    <label className="atlas-check"><input type="checkbox" checked={tableReviewed} onChange={event => {
      clearPreview();
      setTableReviewed(event.currentTarget.checked);
    }} /> Tôi đã kiểm tra đủ điểm theo tài liệu gốc</label>
    <p className="atlas-coordinate-crs">CRS {version.sourceCrs ?? version.srid}</p>
    {needsCrsReview && <label className="atlas-check">
      <input type="checkbox" checked={crsReviewed} onChange={event => {
        clearPreview();
        setCrsReviewed(event.currentTarget.checked);
      }} /> Tôi xác nhận CRS này trùng với tài liệu gốc
    </label>}
    {options.map(option => <button key={option.label} type="button" onClick={() => {
      setPreview(option);
      onPreview(option.geometry);
      setOptions([]);
      setNotice("Kiểm tra ranh xem trước trước khi xác nhận.");
    }}>{option.label}</button>)}
    <button type="submit">Dựng ranh xem trước</button>
    {notice && <p role="status">{notice}</p>}
    {preview && <button type="button" onClick={() => onAccept(preview.input, preview.geometry)}>Xác nhận dùng ranh này</button>}
  </form>;
}

function normalizeDeclaredArea(value: string) {
  if (!/^\d+(?:[.,]\d+)?$/.test(value) || !/[1-9]/.test(value)) return null;
  const [integer, fraction = ""] = value.split(/[.,]/);
  const normalizedInteger = integer.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction.replace(/0+$/, "");
  return normalizedFraction ? normalizedInteger + "." + normalizedFraction : normalizedInteger;
}

function prepareDeclarations(drafts: DeclarationDrafts, saved: CaseDetail["declarations"]): DeclarationChanges | string {
  const result: DeclarationChanges = {};
  for (const { key, label } of declarationFields) {
    const draft = drafts[key];
    const original = saved?.[key];
    if (draft === undefined) continue;
    if (draft === null) {
      if (original) result[key] = null;
      continue;
    }
    const raw = draft.value.trim();
    if (!raw && !original && !draft.source) continue;
    if (!raw) return "Dùng nút xóa để bỏ khai báo: " + label + ".";
    const isArea = key === "DECLARED_AREA_M2";
    const value = isArea ? normalizeDeclaredArea(raw) : raw;
    if (value === null) return "Diện tích khai báo phải là số lớn hơn 0, tính bằng m².";
    const originalValue = isArea ? normalizeDeclaredArea(original?.value ?? "") : original?.value;
    if (value === originalValue && !draft.source) continue;
    if (!draft.source) {
      if (original?.sourceRegionId) return "Chọn và xác nhận lại chứng cứ cho " + label + ".";
      result[key] = { value };
    } else {
      if (!draft.confirmed) return "Xác nhận lại chứng cứ cho " + label + ".";
      result[key] = { value, sourceRegionId: draft.source.regionId, confirmEvidence: true };
    }
  }
  return result;
}

type UploadedEvidence = { path: string; name: string; page: number; bbox: [number, number, number, number] | null };

function AtlasEvidence({ field, selection, uploaded, onClose, onSessionExpired }: {
  field: SurveyParcel["fields"][number] | null;
  selection: EvidenceSelection | null;
  uploaded: UploadedEvidence | null;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const [fit, setFit] = useState<EvidenceFit>(field?.worksheet ? "width" : "page");
  const [zoom, setZoom] = useState(100);
  const [originalName, setOriginalName] = useState("");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus({ preventScroll: true });
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  // Tra sổ lớn bằng PDF range, còn chứng cứ P3 và Excel dùng trang dẫn xuất đã có.
  const indexedHistory = field?.code === "HISTORY_LOOKUP";
  const path = field && (indexedHistory ? surveyOriginalPath(field.source) : surveyPreviewPath(field));
  return <section aria-label="Trình xem chứng cứ" role="dialog" tabIndex={-1}
      ref={panel} className="atlas-surface atlas-evidence-window">
    <header className="atlas-panel-heading">
      <h2>Chứng cứ</h2>
      <div className="atlas-inspector-actions">
        <button type="button" aria-pressed={fit === "page"} onClick={() => { setFit("page"); setZoom(100); }}>Vừa trang</button>
        <button type="button" aria-pressed={fit === "width"} onClick={() => { setFit("width"); setZoom(100); }}>Vừa chiều rộng</button>
        <button type="button" aria-label="Thu nhỏ chứng cứ" disabled={zoom <= 75}
          onClick={() => setZoom(value => Math.max(75, value - 25))}>−</button>
        <output aria-label="Độ phóng đại">{zoom}%</output>
        <button type="button" aria-label="Phóng to chứng cứ" disabled={zoom >= 250}
          onClick={() => setZoom(value => Math.min(250, value + 25))}>+</button>
        <button type="button" onClick={() => {
          if (document.fullscreenElement === panel.current) void document.exitFullscreen().catch(() => undefined);
          else void panel.current?.requestFullscreen().catch(() => undefined);
        }}>Toàn màn hình</button>
        <button type="button" className="atlas-close" aria-label="Đóng chứng cứ" onClick={onClose}><AtlasIcon name="close" /></button>
      </div>
    </header>
    <div className="atlas-evidence-scroll">
      {field && <p className="atlas-evidence-location">
        {originalName && originalName + " · "}
        {field.page ? "Trang PDF " + field.page + (field.printedPage ? " · Trang giấy " + field.printedPage : "")
          : field.worksheet + " · Ô " + field.cell}
      </p>}
      <div>
        {selection && <EvidenceViewer selection={selection} fit={fit} zoom={zoom / 100}
          onSessionExpired={onSessionExpired} />}
        {uploaded && <>
          <p>{uploaded.name} · Trang {uploaded.page}</p>
          <MediaPreview path={uploaded.path} mediaType="application/pdf" sizeBytes={0}
            page={uploaded.page} bbox={uploaded.bbox} rangeSource fit={fit} zoom={zoom / 100}
            onSessionExpired={onSessionExpired} />
        </>}
        {field && path && <MediaPreview path={path} mediaType="application/pdf" sizeBytes={0}
          page={indexedHistory ? field.page ?? 1 : 1} bbox={field.bbox ?? null} cachePage={!indexedHistory}
          rangeSource={indexedHistory} fit={fit} zoom={zoom / 100} locateCell={Boolean(field.worksheet && field.cell)}
          onOriginalName={setOriginalName} onSessionExpired={onSessionExpired} />}
      </div>
      {field && <a href={surveyOriginalPath(field.source)} download>Tải tệp gốc</a>}
    </div>
  </section>;
}

function formatCadValue(value: number) {
  return value.toLocaleString("vi-VN", { maximumFractionDigits: 4 });
}

function formatSurveyField(field: SurveyParcel["fields"][number]) {
  const value = field.unit === "m²" && /^\d+(?:\.\d+)?$/.test(field.value)
    ? Number(field.value).toLocaleString("vi-VN", { maximumFractionDigits: 6 }) : field.value;
  return field.unit ? value + " " + field.unit : value;
}

function SurveyParcelDetails({ parcel, overlap, onEvidence, onScan }: {
  parcel: SurveyParcel;
  overlap?: CadastralOverlapHit;
  onEvidence: (field: SurveyParcel["fields"][number]) => void;
  onScan: (item: UploadedEvidence) => void;
}) {
  const groups = ["Thông tin thửa đất", "Hiện trạng ghi trong sổ", "Theo giấy tờ pháp lý", "Lịch sử và ghi chú"];
  const isHistorical = parcel.year === 1997;
  const scan = isHistorical ? parcel.scan : undefined;
  const scanBox = scan?.bbox;
  const validScanBox = scanBox?.length === 4 && scanBox.every(value => Number.isFinite(value) && value >= 0 && value <= 1)
    && scanBox[0] < scanBox[2] && scanBox[1] < scanBox[3] ? scanBox : null;
  const managerRecorded = parcel.fields.some(field => field.code === "REGISTER_LAND_MANAGER" || field.code === "LAND_MANAGER");
  const historicalRow = isHistorical ? parcel.fields.find(field =>
    field.code === "REGISTER_CURRENT_AREA_M2" && field.page && field.bbox
  ) : undefined;
  return <section className="core-section atlas-survey-discovery">
    <h3>{parcel.sheet ? "Tờ " + parcel.sheet : "Chưa xác định số tờ"} · Thửa {parcel.parcel}</h3>
    <p className="core-muted">{isHistorical ? "Địa chính 1997" : "Địa chính 2014"} · {
      parcel.geometryStatus === "CANDIDATE" ? "Ranh ứng viên" :
        parcel.geometryStatus === "NOT_DIGITIZED" ? "Chưa có ranh" :
          parcel.geometryStatus === "CORROBORATED" ? "Ranh đã đối chứng nguồn" : "Chưa rõ trạng thái ranh"}</p>
    {isHistorical && !managerRecorded && <dl className="atlas-parcel-values">
      <div><dt>Người quản lý đất</dt><dd>Chưa đối chiếu</dd></div>
    </dl>}
    {historicalRow && <button type="button" onClick={() => onEvidence(historicalRow)}>Mở dòng sổ mục kê</button>}
    {scan && /^[a-f0-9]{64}$/.test(scan.id) && Number.isInteger(scan.page) && scan.page > 0 &&
      <button type="button" onClick={() => onScan({
        path: "/api/map-library/scans/" + scan.id,
        name: parcel.sheet ? "Bản quét tờ " + parcel.sheet : "Bản quét địa chính 1997",
        page: scan.page, bbox: validScanBox,
      })}>Mở bản quét gốc</button>}
    {groups.map((title, index) => {
      const fields = parcel.fields.filter(field => {
        const code = field.code;
        if (code.startsWith("CAD_")) return false;
        if (code.startsWith("REGISTER_DOCUMENT_")) return index === 2;
        if (code.includes("NOTE") || code.includes("ORIGIN") || code.includes("HISTORY")) return index === 3;
        if (code.includes("USER") || code.includes("MANAGER") || code.includes("OBJECT")) return index === 0;
        return index === 1;
      });
      if (!fields.length) return null;
      return <section key={title} aria-label={title}>
        <h4>{title}</h4>
        <dl className="atlas-parcel-values">
          {fields.map(field => <div key={field.code}>
            <dt>{field.label}</dt>
            <dd>{surveyPreviewPath(field)
              ? <button type="button" onClick={() => onEvidence(field)}>{formatSurveyField(field)} </button>
              : <span>{field.value} {field.unit}</span>}</dd>
          </div>)}
        </dl>
      </section>;
    })}
    {parcel.geometryAreaNative !== undefined && <p>Diện tích hình học · {formatCadValue(parcel.geometryAreaNative)}
      {" "}{parcel.year === 1997 ? "pixel²" : "CAD²"}</p>}
    {overlap && <p>Giao với hồ sơ · {formatCadValue(overlap.areaCad2)} CAD² · {formatCadValue(overlap.percent)}% ranh hồ sơ</p>}
    <details><summary>Thông tin còn thiếu</summary>
      <p>Kiểm tra sổ gốc nếu chưa thấy người sử dụng, giấy tờ pháp lý hoặc ghi chép về biến động.</p>
      {parcel.geometryAreaNative === undefined && <p>Chưa có diện tích hình học.</p>}
    </details>
  </section>;
}

function HistoricalLookup({ currentSheet, currentParcel, onSessionExpired, canRecord,
  onOpenParcel, onOpenLine, onRecord }: {
  currentSheet: string | null;
  currentParcel: string | null;
  onSessionExpired: () => void;
  canRecord: boolean;
  onOpenParcel: (hit: CadastralSearchHit) => void;
  onOpenLine: (line: SurveyHistoryLine) => void;
  onRecord: (line: SurveyHistoryLine, sheet: string, parcel: string) => boolean;
}) {
  const request = useRef<AbortController | null>(null);
  const [hits, setHits] = useState<CadastralSearchHit[]>([]);
  const [lines, setLines] = useState<SurveyHistoryLine[]>([]);
  const [message, setMessage] = useState("");
  const [checked, setChecked] = useState<SurveyHistoryLine | null>(null);
  const [searched, setSearched] = useState({ sheet: "", parcel: "" });
  useEffect(() => () => request.current?.abort(), []);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const sheet = String(data.get("sheet") ?? "").trim();
    const parcel = String(data.get("parcel") ?? "").trim();
    const query = String(data.get("query") ?? "").trim();
    request.current?.abort();
    setChecked(null);
    setHits([]);
    setLines([]);
    if ((!sheet || !parcel) && query.length < 2) {
      setMessage("Nhập tờ và thửa cũ, hoặc ít nhất hai ký tự ghi trong sổ.");
      return;
    }
    const abort = new AbortController();
    request.current = abort;
    setSearched({ sheet, parcel });
    setMessage("Đang tra sổ và chỉ mục 1997…");
    try {
      const [indexed, ocr] = await Promise.all([
        sheet && parcel ? searchCadastral(1997, sheet, parcel, "", abort.signal) : Promise.resolve([]),
        query.length >= 2 ? searchSurveyHistory(query, abort.signal) : Promise.resolve([]),
      ]);
      if (abort.signal.aborted) return;
      setHits(indexed);
      setLines(ocr);
      setMessage(indexed.length || ocr.length ? "" : "Chưa tìm thấy trong phần sổ và chỉ mục hiện có.");
      if (sheet && parcel && indexed.length === 1) onOpenParcel(indexed[0]);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setMessage(requestError(error));
    }
  }

  return <section className="core-section" aria-label="Tra cứu địa chính 1997">
    <h3>Tra cứu lịch sử 1997</h3>
    {currentSheet && currentParcel && <p>Số hiệu đang xét: tờ {currentSheet} · thửa {currentParcel}</p>}
    <p>Nhập số hiệu cũ ghi trong tài liệu. Các kết quả bên dưới cần đối chiếu với bản gốc.</p>
    <form className="core-form" onSubmit={event => void search(event)}>
      <div className="core-fields-two">
        <label>Số tờ cũ<input name="sheet" maxLength={36} /></label>
        <label>Số thửa cũ<input name="parcel" inputMode="numeric" maxLength={10} /></label>
      </div>
      <label>Từ khóa ghi trong sổ<input name="query" type="search" maxLength={80} /></label>
      <button type="submit">Tra cứu lịch sử</button>
    </form>
    {message && <p role="status">{message}</p>}
    {hits.length > 0 && <ul>{hits.map(hit => <li key={hit.id}>
      <button type="button" onClick={() => onOpenParcel(hit)}>Tờ {hit.sheet} · Thửa {hit.parcel} · Xem sổ và ranh nếu có</button>
    </li>)}</ul>}
    {lines.length > 0 && <ul>{lines.map((line, index) => <li key={[line.source, line.page, index].join("/")}>
      <button type="button" onClick={() => { setChecked(line); onOpenLine(line); }}>
        {line.text} · Trang {line.page}
      </button>
      {checked === line && canRecord && <button type="button" onClick={() => {
        if (onRecord(line, searched.sheet, searched.parcel)) {
          setMessage("Đã thêm vị trí nguồn vào ghi chú. Lưu hồ sơ để giữ lại.");
          setChecked(null);
        } else setMessage("Ghi chú đã vượt giới hạn. Hãy rút gọn ghi chú trước.");
      }}>Ghi nhận dòng đã đối chiếu</button>}
      <button type="button" onClick={() => {
        if (checked === line) setChecked(null);
        setLines(previous => previous.filter(item => item !== line));
      }}>Bỏ ứng viên</button>
    </li>)}</ul>}
  </section>;
}

const historicSheetOrder = new Intl.Collator("vi", { numeric: true });

function AtlasScanLibrary({ scans, vectorSheets, onChooseSheet, onSessionExpired, onOpenParcel, onOpenLine }: {
  scans: CadScan[];
  vectorSheets: CadastralVectorMap[];
  onChooseSheet: (id: string) => void;
  onSessionExpired: () => void;
  onOpenParcel: (hit: CadastralSearchHit) => void;
  onOpenLine: (line: SurveyHistoryLine) => void;
}) {
  const [query, setQuery] = useState("");
  const visible = scans.filter(scan => scan.label.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((left, right) => historicSheetOrder.compare(left.label, right.label));
  const indexed = new Set(vectorSheets.map(sheet => sheet.mapId));
  return <section className="atlas-history-desk atlas-surface" aria-label="Các tờ địa chính 1997">
    <header>
      <h2>Địa chính 1997</h2>
      <p>{scans.length} số hiệu tờ · Bản quét chờ căn chỉnh</p>
    </header>
    <div className="atlas-history-actions">
      <label>Tìm số hiệu tờ <input type="search" value={query} onChange={event => setQuery(event.currentTarget.value)} /></label>
      <details>
        <summary>Tra cứu thửa và sổ 1997</summary>
        <HistoricalLookup currentSheet={null} currentParcel={null} onSessionExpired={onSessionExpired}
          canRecord={false} onOpenParcel={onOpenParcel} onOpenLine={onOpenLine} onRecord={() => false} />
      </details>
    </div>
    <ul className="atlas-history-sheets">
      {visible.map(scan => <li key={scan.id + scan.label}>
        <button type="button" onClick={() => onChooseSheet(scan.id)} aria-label={"Mở tờ " + scan.label}>
          <img src={"/api/map-library/scans/" + encodeURIComponent(scan.id) + "?preview=true"} loading="lazy"
            decoding="async" width={180} height={104} alt="" />
          <strong>{scan.label}</strong>
          <small>{indexed.has(scan.id) ? "Có ranh tra cứu" : "Bản quét nguồn"}</small>
        </button>
      </li>)}
    </ul>
    {!visible.length && <p role="status">Không tìm thấy số hiệu tờ.</p>}
  </section>;
}

function MapOriginals({ group, onSessionExpired }: { group: string; onSessionExpired: () => void }) {
  const [files, setFiles] = useState<MapOriginal[]>([]);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<MapOriginal | null>(null);

  useEffect(() => {
    if (!opened) return;
    const abort = new AbortController();
    void readUnverifiedOriginals(group, abort.signal).then(items => {
      if (!abort.signal.aborted) setFiles(items);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    });
    return () => abort.abort();
  }, [group, opened, onSessionExpired]);

  return <details onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>Tài liệu bản đồ chưa xác minh</summary>
    {error && <p role="status">{error}</p>}
    {opened && files.length === 0 && !error && <p>Chưa có bản gốc được đăng ký.</p>}
    <ul>{files.map(file => <li key={file.id}>
      {file.mediaType === "application/pdf"
        ? <button type="button" onClick={() => setPreview(file)}>{file.filename}</button>
        : <a href={mapOriginalPath(file.id)}>{file.filename}</a>}
    </li>)}</ul>
    {opened && preview && <MediaPreview path={mapOriginalPath(preview.id)} mediaType={preview.mediaType}
      sizeBytes={preview.sizeBytes} page={1} bbox={null} onSessionExpired={onSessionExpired} />}
  </details>;
}

function ScanLinks({ versionId, onSessionExpired }: { versionId: string; onSessionExpired: () => void }) {
  const [open, setOpen] = useState(false);
  const [scans, setScans] = useState<MapScan[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void readScans(versionId, abort.signal).then(result => {
      if (!abort.signal.aborted) setScans(result);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    });
    return () => abort.abort();
  }, [onSessionExpired, open, versionId]);

  return (
    <details className="core-scan" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Bản quét theo tờ</summary>
      {error ? <p role="status">{error}</p> : scans === null ? <p>Đang đọc danh mục…</p>
        : scans.length ? <ul>{scans.map(scan => (
          <li key={scan.sheetId}>
            <a target="_blank" rel="noopener noreferrer"
              href={"/api/map-versions/" + encodeURIComponent(versionId) + "/scans/" + encodeURIComponent(scan.sheetId) + "/content"}>
              Tờ {scan.sheetNumber} · {scan.originalName}
            </a>
          </li>
        ))}</ul> : <p>Phiên bản chưa có bản quét để mở riêng.</p>}
    </details>
  );
}

function compareIdentifier(declared: string | null, lookedUp: string | null | undefined) {
  const identifier = declared?.trim();
  if (!identifier && !lookedUp) return "Chưa có số hiệu ở cả hai nguồn";
  if (!identifier) return "Chưa có số hiệu khai báo";
  if (!lookedUp) return "Chưa có số hiệu tra cứu";
  return identifier === lookedUp ? "Trùng số hiệu" : "Khác số hiệu";
}

function savedParcel(item: CaseDetail | null): ParcelSelection | null {
  if (!item?.selectedParcelVersionId || !item.selectedParcelMapVersionId) return null;
  return {
    id: item.selectedParcelVersionId, versionId: item.selectedParcelMapVersionId, geometry: null,
    sheetNumber: item.selectedParcelSheetNumber,
    parcelNumber: item.selectedParcelNumber,
  };
}

function toForm(item: CaseDetail): CaseForm {
  const input = item.coordinates;
  return {
    title: item.title, notes: item.notes, sheetNumber: item.sheetNumber, parcelNumber: item.parcelNumber,
    status: item.status, activeMapVersionId: item.activeMapVersionId, selectedParcelVersionId: item.selectedParcelVersionId,
    resumeStep: item.resumeStep, coordinateDraft: item.coordinateDraft,
    coordinates: input ? {
      datasetVersionId: input.datasetVersionId, srid: input.srid, axisOrder: input.axisOrder,
      points: input.points, sourceRegionId: input.sourceRegionId,
    } : null,
  };
}
