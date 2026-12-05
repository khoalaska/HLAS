import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Geometry } from "geojson";
import { AssessmentSummary, type MapEvidencePosition } from "../assessment/AssessmentSummary";
import { CoreApiError, isExpiredSession, requestError } from "../../coreApi";
import { CaseDocumentsPanel, type CaseDocumentRegion } from "../document/CaseDocumentsPanel";
import type { EvidenceSelection } from "../document/EvidenceViewer";
import { MapCanvas } from "../gis/MapCanvas";
import {
  findParcel, listMaps, readScans, type CoordinateInput, type MapFeature, type MapGroup, type MapScan, type Parcel,
} from "../gis/mapApi";
import { ParcelPanel, type ParcelSelection } from "../gis/ParcelPanel";
import { AppraisalCaseList } from "./AppraisalCaseList";
import {
  analyzePlanning, planningGroups, readCase, saveCase, type CaseDetail, type CaseForm, type DeclarationChanges,
  type DeclarationField, type PlanningAnalysis, type PlanningGroup, type PlanningMapPosition, type PlanningVersions,
} from "./appraisalApi";
import "./appraisal.css";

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
}

export function AppraisalWorkspace({ busy, notice, onLogout, onSessionExpired }: WorkspaceProps) {
  const [location, setLocation] = useState<string | null>(caseFromUrl);

  useEffect(() => {
    const sync = () => setLocation(caseFromUrl());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  function goTo(id: string | null, replace = false) {
    const link = new URL(window.location.href);
    link.searchParams.delete("case");
    if (id && id !== "new") link.searchParams.set("case", id);
    if (replace) window.history.replaceState(null, "", link);
    else window.history.pushState(null, "", link);
    setLocation(id);
  }

  return (
    <main className="core-workspace">
      <header className="core-header">
        <button type="button" className="core-brand" onClick={() => goTo(null)}>
          <span className="core-brand-mark" aria-hidden="true">H</span>
          <span>HLAS <small>Thẩm định địa chính</small></span>
        </button>
        <div className="core-account">
          <span>Chuyên viên thẩm định</span>
          <button type="button" disabled={busy} onClick={onLogout}>Đăng xuất</button>
        </div>
      </header>
      {notice && <p role="status" className="core-notice">{notice}</p>}
      {location
        ? <CaseRoute key={location} id={location === "new" ? null : location}
            onCreated={id => goTo(id, true)} onBack={() => goTo(null)} onSessionExpired={onSessionExpired} />
        : <AppraisalCaseList onOpen={goTo} onCreate={() => goTo("new")} onSessionExpired={onSessionExpired} />}
    </main>
  );
}

function CaseRoute({ id, onCreated, onBack, onSessionExpired }: {
  id: string | null;
  onCreated: (id: string) => void;
  onBack: () => void;
  onSessionExpired: () => void;
}) {
  const [loaded, setLoaded] = useState<CaseDetail | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    void readCase(id, abort.signal).then(item => {
      if (!abort.signal.aborted) setLoaded(item);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    });
    return () => abort.abort();
  }, [id, onSessionExpired, reload]);

  function reloadCase() {
    setError("");
    setLoaded(null);
    setReload(value => value + 1);
  }

  if (id && !loaded) {
    return (
      <section className="core-list">
        <button type="button" onClick={onBack}>Danh sách hồ sơ</button>
        <p role="status">{error || "Đang mở hồ sơ…"}</p>
        {error && <button type="button" onClick={reloadCase}>Thử lại</button>}
      </section>
    );
  }

  return <CaseEditor initial={loaded} onCreated={onCreated} onBack={onBack}
    onReload={reloadCase} onSessionExpired={onSessionExpired} />;
}

interface MapSelection {
  groupCode: string;
  versionId: string | null;
}

const availability = {
  READY: "Có ảnh bản đồ đã định vị",
  SCAN_ONLY: "Có bản quét để mở riêng",
  PUBLISHED_NO_DISPLAY: "Chưa có bản đồ nguồn sẵn sàng hiển thị",
};

type PlanningRun =
  | { key: string; state: "loading" }
  | { key: string; state: "error"; message: string }
  | { key: string; state: "ready"; result: PlanningAnalysis };

function coordinateKey(input: CoordinateInput | null) {
  if (!input) return "";
  return JSON.stringify([input.datasetVersionId, input.srid, input.axisOrder, input.points]);
}

function CaseEditor({ initial, onCreated, onBack, onReload, onSessionExpired }: {
  initial: CaseDetail | null;
  onCreated: (id: string) => void;
  onBack: () => void;
  onReload: () => void;
  onSessionExpired: () => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState<CaseForm>(() => initial ? toForm(initial) : { ...newCaseForm });
  const [groups, setGroups] = useState<MapGroup[]>([]);
  const [mapError, setMapError] = useState("");
  const [mapReload, setMapReload] = useState(0);
  const [selection, setSelection] = useState<MapSelection | null>(null);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [opacity, setOpacity] = useState(1);
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [evidence, setEvidence] = useState<EvidenceSelection | null>(null);
  const [declarationDrafts, setDeclarationDrafts] = useState<DeclarationDrafts>({});
  const [declarationTarget, setDeclarationTarget] = useState<DeclarationField | null>(null);
  const [openRegion, setOpenRegion] = useState<CaseDocumentRegion | null>(null);
  const [coordinateSource, setCoordinateSource] = useState(
    initial?.coordinates?.sourceRegionId ? { id: initial.coordinates.sourceRegionId, label: "Vùng đã gắn trong hồ sơ" } : null,
  );
  const [selected, setSelected] = useState<ParcelSelection | null>(() => savedParcel(initial));
  const [coordinateGeometry, setCoordinateGeometry] = useState<Geometry | null>(initial?.coordinates?.geometry ?? null);
  const [saveState, setSaveState] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const saveRequest = useRef<AbortController | null>(null);
  const [planningChoices, setPlanningChoices] = useState<PlanningVersions>({});
  const [planningRun, setPlanningRun] = useState<PlanningRun | null>(null);
  const [mapFocus, setMapFocus] = useState<PlanningMapPosition | null>(null);
  const planningRequest = useRef<AbortController | null>(null);
  const readOnly = saved?.status === "COMPLETED";
  const pinnedGroup = groups.find(item => item.publishedVersions.some(version => version.id === form.activeMapVersionId));
  const group = selection ? groups.find(item => item.code === selection.groupCode) ?? null : pinnedGroup ?? groups[0] ?? null;
  const versionId = selection ? selection.versionId : form.activeMapVersionId;
  const version = group?.publishedVersions.find(item => item.id === versionId) ?? null;
  const pinnedMissing = Boolean(form.activeMapVersionId && groups.length && !pinnedGroup);
  const currentLookup = selected && selected.versionId === version?.id ? selected : null;
  const versions: PlanningVersions = {};
  for (const item of planningGroups) {
    const available = groups.find(candidate => candidate.code === item.code);
    const chosen = planningChoices[item.code];
    versions[item.code] = chosen === undefined ? available?.defaultVersionId ?? null
      : available?.publishedVersions.some(candidate => candidate.id === chosen) ? chosen : null;
  }
  const savedCoordinates = saved?.coordinates ?? null;
  const inputChanged = coordinateKey(form.coordinates) !== coordinateKey(savedCoordinates);
  const planningKey = saved && !inputChanged
    ? JSON.stringify([saved.id, saved.revision, savedCoordinates?.id ?? null, versions])
    : null;
  const currentPlanning = planningRun?.key === planningKey ? planningRun : null;
  const planningResult = currentPlanning?.state === "ready" ? currentPlanning.result : undefined;

  useEffect(() => {
    return () => planningRequest.current?.abort();
  }, [planningKey]);

  function choosePlanningVersion(code: PlanningGroup, id: string | null) {
    planningRequest.current?.abort();
    setPlanningRun(null);
    setMapFocus(null);
    setPlanningChoices(current => ({ ...current, [code]: id }));
  }

  async function runPlanning() {
    if (!saved || !planningKey || !savedCoordinates || saveBusy || currentPlanning?.state === "loading") return;
    planningRequest.current?.abort();
    const abort = new AbortController();
    planningRequest.current = abort;
    setMapFocus(null);
    setPlanningRun({ key: planningKey, state: "loading" });
    try {
      const result = await analyzePlanning(saved, versions, abort.signal);
      if (abort.signal.aborted || planningRequest.current !== abort) return;
      if (result.caseId !== saved.id || result.revision !== saved.revision || result.inputId !== savedCoordinates.id) {
        setPlanningRun({ key: planningKey, state: "error", message: "Kết quả không còn khớp hồ sơ đang mở." });
        return;
      }
      setPlanningRun({ key: planningKey, state: "ready", result });
    } catch (failure: unknown) {
      if (abort.signal.aborted || planningRequest.current !== abort) return;
      if (isExpiredSession(failure)) onSessionExpired();
      setPlanningRun({ key: planningKey, state: "error", message: requestError(failure) });
    }
  }

  function openMapPosition(position: MapEvidencePosition) {
    const sourceGroup = groups.find(item => item.publishedVersions.some(item => item.id === position.datasetVersionId));
    const focus = planningResult?.mapPositions.find(item =>
      item.datasetVersionId === position.datasetVersionId && item.featureId === position.featureId);
    if (!sourceGroup || !focus) return;
    setSelection({ groupCode: sourceGroup.code, versionId: focus.datasetVersionId });
    setMapFocus({ ...focus });
  }

  useEffect(() => {
    const abort = new AbortController();
    void listMaps(abort.signal).then(result => {
      if (!abort.signal.aborted) setGroups(result);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setMapError(requestError(failure));
    });
    return () => abort.abort();
  }, [onSessionExpired, mapReload]);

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

  useEffect(() => () => saveRequest.current?.abort(), []);

  function browse(nextGroup: MapGroup, nextVersionId: string | null) {
    setMapFocus(null);
    setSelection({ groupCode: nextGroup.code, versionId: nextVersionId });
    if (nextVersionId !== version?.id) setEvidence(null);
    if (nextVersionId && !readOnly) setForm(current => ({ ...current, activeMapVersionId: nextVersionId }));
  }

  function selectParcel(parcel: Parcel, sourceVersion: string) {
    if (readOnly) return;
    setSelected({
      id: parcel.id, versionId: sourceVersion, geometry: parcel.geometry,
      sheetNumber: parcel.sheetNumber, parcelNumber: parcel.parcelNumber,
    });
    setEvidence(null);
    // Giữ số hiệu khai báo độc lập với thửa tra cứu.
    setForm(current => ({ ...current, selectedParcelVersionId: parcel.id }));
  }

  function openEvidence(linkId: string, attributeId: string, parcelVersionId: string, datasetVersionId: string) {
    setDeclarationTarget(null);
    setOpenRegion(null);
    setEvidence({ linkId, attributeId, parcelVersionId, datasetVersionId });
    setRightOpen(true);
  }

  function selectFeature(feature: MapFeature) {
    if (feature.properties.kind === "PARCEL" && feature.properties.sheetNumber && feature.properties.parcelNumber && version) {
      selectParcel({
        id: feature.id, geometry: feature.geometry, computedAreaM2: null, geometryStatus: "VERIFIED",
        sheetNumber: feature.properties.sheetNumber, parcelNumber: feature.properties.parcelNumber,
      }, version.id);
    }
  }

  function bindCoordinateSource(source: { id: string; label: string } | null) {
    setCoordinateSource(source);
    setForm(current => current.coordinates
      ? { ...current, coordinates: { ...current.coordinates, sourceRegionId: source?.id ?? null } }
      : current);
  }

  function applyCoordinates(coordinates: CoordinateInput | null, geometry: Geometry | null) {
    if (coordinateKey(coordinates) !== coordinateKey(form.coordinates)) {
      planningRequest.current?.abort();
      setPlanningRun(null);
      setMapFocus(null);
    }
    setCoordinateGeometry(geometry);
    setForm(current => ({ ...current, coordinates }));
  }

  function editDeclaration(field: DeclarationField, value: string) {
    // Giá trị vừa sửa cần chọn lại chứng cứ trước khi lưu.
    setDeclarationDrafts(current => ({ ...current, [field]: { value } }));
    setDeclarationTarget(current => current === field ? null : current);
    setOpenRegion(null);
    setSaveState("");
  }

  function clearDeclaration(field: DeclarationField) {
    setDeclarationDrafts(current => ({ ...current, [field]: null }));
    setDeclarationTarget(current => current === field ? null : current);
    setOpenRegion(null);
    setSaveState("");
  }

  function restoreDeclaration(field: DeclarationField) {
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
    setRightOpen(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveRequest.current || readOnly || conflict || !form.title.trim()) return;
    const declarations = prepareDeclarations(declarationDrafts, saved?.declarations);
    if (typeof declarations === "string") {
      setSaveState(declarations);
      return;
    }
    const nextForm = Object.keys(declarations).length ? { ...form, declarations } : form;
    const abort = new AbortController();
    saveRequest.current = abort;
    setSaveBusy(true);
    setSaveState("Đang lưu hồ sơ…");
    try {
      const result = await saveCase(nextForm, saved, abort.signal);
      if (abort.signal.aborted) return;
      if (!saved) {
        onCreated(result.id);
        return;
      }
      setSaved(result);
      setDeclarationDrafts({});
      setDeclarationTarget(null);
      setSaveState("Đã lưu hồ sơ.");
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

  return (
    <div className="core-case">
      <div className="core-case-bar">
        <button type="button" onClick={onBack}>Danh sách hồ sơ</button>
        <h1>{saved?.code ?? "Tạo hồ sơ"}</h1>
        <div className="core-panel-toggles">
          <button type="button" aria-expanded={leftOpen} aria-controls="core-local"
            onClick={() => setLeftOpen(open => !open)}>Dữ liệu địa chính</button>
          <button type="button" aria-expanded={rightOpen} aria-controls="core-documents"
            onClick={() => setRightOpen(open => !open)}>Hồ sơ nộp</button>
        </div>
      </div>
      <div className="core-grid" data-left={leftOpen} data-right={rightOpen}>
        <aside id="core-local" className="core-panel" aria-label="Dữ liệu địa chính" hidden={!leftOpen}>
          <h2>Dữ liệu địa chính</h2>
          <div className="core-parcel-lookup">
            <ParcelPanel group={group} version={version} mapGroups={[]} selected={currentLookup} coordinates={null}
              coordinateSource={null} readOnly={readOnly || saveBusy} onSelectParcel={selectParcel}
              onCoordinates={() => undefined} onClearCoordinateSource={() => undefined}
              onSessionExpired={onSessionExpired} onEvidence={openEvidence} />
          </div>
          {!currentLookup && <p className="core-muted">Chưa có thửa tra cứu trong nguồn đang xem.</p>}
          <table className="core-table core-comparison">
            <caption>Đối chiếu số hiệu</caption>
            <tbody>
              <tr><th scope="row">Số tờ</th><td>{compareIdentifier(form.sheetNumber, currentLookup?.sheetNumber)}</td></tr>
              <tr><th scope="row">Số thửa</th><td>{compareIdentifier(form.parcelNumber, currentLookup?.parcelNumber)}</td></tr>
            </tbody>
          </table>
          <p className="core-muted">Kết quả so sánh theo số hiệu đã nhập. Việc xác nhận cùng thửa hoặc thời kỳ cần căn cứ riêng.</p>
        </aside>
        <section className="core-center" aria-label="Bản đồ và tọa độ">
          <div className="core-map-tools">
            <div className="core-fields-two">
              <label>Nhóm bản đồ
                <select value={group?.code ?? ""} disabled={!groups.length || saveBusy} onChange={event => {
                  const next = groups.find(item => item.code === event.currentTarget.value);
                  if (next) browse(next, next.defaultVersionId);
                }}>
                  {!groups.length && <option value="">Chưa tải danh mục</option>}
                  {groups.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
                </select>
              </label>
              <label>Phiên bản công bố
                <select value={version?.id ?? ""} disabled={!group?.publishedVersions.length || saveBusy}
                  onChange={event => { if (group && event.currentTarget.value) browse(group, event.currentTarget.value); }}>
                  <option value="">Chọn phiên bản</option>
                  {group?.publishedVersions.map(item => <option key={item.id} value={item.id}>Phiên bản {item.versionNumber}</option>)}
                </select>
              </label>
            </div>
            {mapError && <p role="status" className="core-error">{mapError} <button type="button" onClick={() => {
              setMapError("");
              setMapReload(value => value + 1);
            }}>Thử lại</button></p>}
            {pinnedMissing && <p role="status" className="core-warning">
              {saved?.mapAvailability === "ARCHIVED" ? "Phiên bản gắn với hồ sơ đã lưu trữ." : "Phiên bản gắn với hồ sơ hiện không khả dụng."}
              {" "}ID phiên bản được giữ cho đến khi anh/chị chọn và lưu phiên bản khác.
            </p>}
            {group && !group.publishedVersions.length && <p className="core-muted">Nhóm này chưa có phiên bản công bố.</p>}
            {version && <p className="core-muted">{group?.label} · v{version.versionNumber} · {availability[version.availability]}</p>}
            <div className="core-map-options">
              <label><input type="checkbox" checked={showAnalysis} onChange={event => setShowAnalysis(event.currentTarget.checked)} />
                Ranh giới tra cứu</label>
              <label>Độ trong suốt bản đồ nguồn <input type="range" min="0" max="1" step="0.05" value={1 - opacity}
                aria-valuetext={Math.round((1 - opacity) * 100) + "%"}
                onChange={event => setOpacity(1 - event.currentTarget.valueAsNumber)} /></label>
            </div>
          </div>
          <MapCanvas version={version} targetGeometry={coordinateGeometry ?? selected?.geometry ?? null}
            evidenceFocus={planningResult && mapFocus && mapFocus.datasetVersionId === version?.id ? mapFocus.geometry : null}
            panelLayout={String(leftOpen) + String(rightOpen)} showAnalysis={showAnalysis} opacity={opacity}
            onFeatureSelect={selectFeature} onSessionExpired={onSessionExpired} />
          <div className="core-legend" aria-label="Chú giải bản đồ">
            <span><i className="core-key-target" /> Thửa đang xét</span>
            {showAnalysis && <span><i className="core-key-analysis" /> Ranh giới tra cứu</span>}
          </div>
          {version && <ScanLinks key={version.id} versionId={version.id} onSessionExpired={onSessionExpired} />}
          <div className="core-coordinate-tools">
            <ParcelPanel group={null} version={null} mapGroups={groups} selected={null} coordinates={form.coordinates}
              coordinateSource={coordinateSource} readOnly={readOnly || saveBusy} onSelectParcel={selectParcel}
              onCoordinates={applyCoordinates} onSessionExpired={onSessionExpired}
              onClearCoordinateSource={() => bindCoordinateSource(null)} onEvidence={openEvidence} />
          </div>
        </section>
        <aside id="core-documents" className="core-panel" aria-label="Hồ sơ nộp" hidden={!rightOpen}>
          <h2>Hồ sơ nộp</h2>
          <form className="core-form core-case-form" onSubmit={event => void submit(event)}>
            <fieldset className="core-fieldset" disabled={readOnly || saveBusy}>
              <legend>Thông tin khai báo</legend>
              <label>Nội dung thẩm định<input value={form.title} required maxLength={255}
                onChange={event => setForm({ ...form, title: event.currentTarget.value })} /></label>
              <div className="core-fields-two">
                <label>Số tờ hồ sơ<input value={form.sheetNumber ?? ""} maxLength={30}
                  onChange={event => setForm({ ...form, sheetNumber: event.currentTarget.value })} /></label>
                <label>Số thửa hồ sơ<input value={form.parcelNumber ?? ""} maxLength={30}
                  onChange={event => setForm({ ...form, parcelNumber: event.currentTarget.value })} /></label>
              </div>
              {declarationFields.map(({ key, label }) => {
                const stored = saved?.declarations?.[key];
                const draft = declarationDrafts[key];
                const value = draft === undefined ? stored?.value ?? "" : draft?.value ?? "";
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
                      {source ? <>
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
                        <button type="button" disabled={!saved || !value.trim()}
                          aria-pressed={declarationTarget === key} onClick={() => {
                            setEvidence(null);
                            setDeclarationTarget(current => current === key ? null : key);
                          }}>Chọn vùng chứng cứ cho {label}</button>
                        {(stored || value.trim()) &&
                          <button type="button" onClick={() => clearDeclaration(key)}>Xóa {label}</button>}
                        {draft !== undefined &&
                          <button type="button" onClick={() => restoreDeclaration(key)}>Hoàn tác sửa {label}</button>}
                      </div>
                    </>}
                  </div>
                );
              })}
              <label>Ghi chú<textarea rows={3} value={form.notes ?? ""} maxLength={10000}
                onChange={event => setForm({ ...form, notes: event.currentTarget.value })} /></label>
              <label>Trạng thái hồ sơ<select value={form.status}
                onChange={event => setForm({ ...form, status: event.currentTarget.value === "IN_PROGRESS" ? "IN_PROGRESS" : "DRAFT" })}>
                <option value="DRAFT">Nháp</option><option value="IN_PROGRESS">Đang xử lý</option>
                {readOnly && <option value="COMPLETED">Hoàn tất</option>}
              </select></label>
              <button type="submit" className="core-primary" disabled={conflict}>Lưu hồ sơ</button>
            </fieldset>
            {saveState && <p role="status">{saveState}</p>}
            {conflict && <button type="button" onClick={onReload}>Tải bản đã lưu mới nhất</button>}
          </form>
          {saved && <section className="core-section" aria-label="Phân tích quy hoạch hồ sơ">
            <h3>Phân tích quy hoạch</h3>
            {!savedCoordinates || inputChanged
              ? <p className="core-muted">Lưu tọa độ thửa mục tiêu trước khi phân tích.</p>
              : null}
            {planningGroups.map(item => (
              <label key={item.code}>{item.label}
                <select value={versions[item.code] ?? ""} onChange={event =>
                  choosePlanningVersion(item.code, event.currentTarget.value || null)}>
                  <option value="">Chưa có phiên bản được chọn</option>
                  {groups.find(candidate => candidate.code === item.code)?.publishedVersions.map(item =>
                    <option key={item.id} value={item.id}>Phiên bản {item.versionNumber}</option>)}
                </select>
              </label>
            ))}
            <button type="button" onClick={() => void runPlanning()}
              disabled={!savedCoordinates || inputChanged || saveBusy || currentPlanning?.state === "loading"}>
              Phân tích quy hoạch
            </button>
            {currentPlanning?.state === "loading" && <p role="status">Đang phân tích…</p>}
            {currentPlanning?.state === "error" && <p role="alert">{currentPlanning.message}</p>}
            {planningResult?.warnings.map(warning => (
              <p className="core-warning" key={JSON.stringify(warning)}>
                {planningGroups.find(item => item.code === warning.group)?.label}: {warning.firstLandUseCode}
                {" và "}{warning.secondLandUseCode} chồng {new Intl.NumberFormat("vi-VN", {
                  maximumFractionDigits: 3,
                }).format(warning.overlapAreaM2)} m².
              </p>
            ))}
            <AssessmentSummary caseDetail={saved} planningResults={planningResult?.planningResults}
              onOpenEvidence={item => openEvidence(item.linkId, item.attributeId, item.parcelVersionId, item.datasetVersionId)}
              onOpenDocumentRegion={openDeclarationRegion} onOpenMapPosition={openMapPosition} />
          </section>}
          <section className="core-section" aria-labelledby="core-documents-heading">
            <h3 id="core-documents-heading">Tài liệu hồ sơ</h3>
            <CaseDocumentsPanel caseId={saved?.id ?? null} evidence={evidence} readOnly={readOnly || saveBusy}
              onCloseEvidence={() => setEvidence(null)} onSessionExpired={onSessionExpired}
              openRegion={openRegion} onCloseRegion={() => setOpenRegion(null)}
              declarationTarget={declarationFields.find(item => item.key === declarationTarget)?.label ?? null}
              onSelectDeclarationRegion={selectDeclarationRegion}
              onSelectSource={(id, label) => bindCoordinateSource({ id, label })} />
          </section>
        </aside>
      </div>
    </div>
  );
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
    coordinates: input ? {
      datasetVersionId: input.datasetVersionId, srid: input.srid, axisOrder: input.axisOrder,
      points: input.points, sourceRegionId: input.sourceRegionId,
    } : null,
  };
}
