import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession, requestError } from "../../coreApi";
import {
  addRegion, bboxIsValid, documentContentPath, listDocuments, listRegions, uploadDocument,
  type Bbox, type CaseDocument, type DocumentRegion, type Locator,
} from "./documentApi";
import { EvidenceViewer, locatorLabel, MediaPreview, type EvidenceSelection } from "./EvidenceViewer";

export interface CaseDocumentRegion {
  documentId: string;
  regionId: string;
}

interface Props {
  caseId: string | null;
  evidence: EvidenceSelection | null;
  readOnly: boolean;
  onCloseEvidence: () => void;
  onSelectSource: (regionId: string, label: string) => void;
  openRegion: CaseDocumentRegion | null;
  onCloseRegion: () => void;
  declarationTarget: string | null;
  onSelectDeclarationRegion: (region: CaseDocumentRegion, label: string) => void;
  onSessionExpired: () => void;
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export function CaseDocumentsPanel({
  caseId, evidence, readOnly, onCloseEvidence, onSelectSource, openRegion, onCloseRegion,
  declarationTarget, onSelectDeclarationRegion, onSessionExpired,
}: Props) {
  const [items, setItems] = useState<CaseDocument[]>([]);
  const [selected, setSelected] = useState<CaseDocument | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const activeDocument = openRegion ? items.find(item => item.id === openRegion.documentId) : selected;

  useEffect(() => {
    if (!caseId) return;
    const abort = new AbortController();
    setStatus("Đang tải tài liệu…");
    void listDocuments(caseId, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setItems(result);
      setStatus(result.length ? "" : "Hồ sơ chưa có tài liệu.");
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setStatus(requestError(error));
    });
    return () => abort.abort();
  }, [caseId, onSessionExpired]);

  useEffect(() => () => request.current?.abort(), []);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!caseId || busy || readOnly) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get("file");
    if (!(file instanceof File) || file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
      setStatus("Chọn một tệp PDF, PNG hoặc JPEG dung lượng tối đa 20 MiB.");
      return;
    }
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setStatus("Đang lưu tệp…");
    try {
      const uploaded = await uploadDocument(caseId, data, abort.signal);
      if (abort.signal.aborted) return;
      setItems(previous => [uploaded, ...previous]);
      setSelected(uploaded);
      onCloseRegion();
      onCloseEvidence();
      form.reset();
      setStatus("Đã lưu tài liệu.");
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setStatus(requestError(error));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return (
    <>
      {evidence && (
        <>
          <button type="button" onClick={onCloseEvidence}>Về tài liệu hồ sơ</button>
          <EvidenceViewer key={evidence.linkId} selection={evidence} onSessionExpired={onSessionExpired} />
        </>
      )}
      <div hidden={Boolean(evidence)}>
        {!caseId && <p className="core-muted">Lưu hồ sơ để có thể đính kèm tài liệu.</p>}
        {caseId && !readOnly && (
          <form className="core-form" onSubmit={event => void upload(event)}>
            <label>Loại tài liệu<input name="documentType" required maxLength={80} placeholder="Ví dụ: Bản trích đo" /></label>
            <label>Nguồn cung cấp<input name="provider" required maxLength={255} /></label>
            <label>Tệp hồ sơ<input name="file" type="file" required accept="application/pdf,image/png,image/jpeg,.pdf,.png,.jpg,.jpeg" /></label>
            <button disabled={busy} type="submit">Tải tài liệu lên</button>
          </form>
        )}
        {status && <p role="status">{status}</p>}
        {declarationTarget && <p role="status">Chọn tài liệu và vùng chứng cứ cho {declarationTarget}.</p>}
        {openRegion && !activeDocument && items.length > 0 && <p role="status">Tài liệu chứng cứ không còn khả dụng.</p>}
        {items.length > 0 &&
          <ul className="core-doc-list" aria-label="Tài liệu đã lưu">
            {items.map(document => <li key={document.id}>
              <button type="button" aria-pressed={activeDocument?.id === document.id} onClick={() => {
                onCloseRegion();
                setSelected(document);
              }}>{document.originalName}</button>
              <small>{document.documentType} · {document.provider}</small>
            </li>)}
          </ul>}
        {caseId && activeDocument && !evidence &&
          <CaseDocumentDetail key={activeDocument.id} caseId={caseId} document={activeDocument} readOnly={readOnly}
            focus={openRegion} declarationTarget={declarationTarget} onSelectDeclarationRegion={onSelectDeclarationRegion}
            onSelectSource={onSelectSource} onSessionExpired={onSessionExpired} />}
      </div>
    </>
  );
}

function CaseDocumentDetail({
  caseId, document, readOnly, focus, declarationTarget, onSelectDeclarationRegion, onSelectSource, onSessionExpired,
}: {
  caseId: string;
  document: CaseDocument;
  readOnly: boolean;
  onSelectSource: Props["onSelectSource"];
  focus: CaseDocumentRegion | null;
  declarationTarget: Props["declarationTarget"];
  onSelectDeclarationRegion: Props["onSelectDeclarationRegion"];
  onSessionExpired: Props["onSessionExpired"];
}) {
  const [page, setPage] = useState(1);
  const [regions, setRegions] = useState<DocumentRegion[]>([]);
  const [bbox, setBbox] = useState<Bbox | null>(null);
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const saving = useRef<AbortController | null>(null);
  const isPdf = document.mediaType === "application/pdf";
  const path = documentContentPath(caseId, document.id);

  useEffect(() => {
    const abort = new AbortController();
    void listRegions(caseId, document.id, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setRegions(result);
      if (focus) {
        const region = result.find(item => item.id === focus.regionId);
        if (region) {
          showRegion(region);
          setNotice("");
        } else {
          setNotice("Vùng chứng cứ không còn khả dụng.");
        }
      }
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice(requestError(error));
    });
    return () => {
      abort.abort();
      saving.current?.abort();
    };
  }, [caseId, document.id, focus, onSessionExpired]);

  function showRegion(region: DocumentRegion) {
    if ("page" in region.locator) setPage(region.locator.page);
    setBbox("bbox" in region.locator ? region.locator.bbox ?? null : null);
    setEdit(false);
  }

  async function saveRegion() {
    if (busy || readOnly || (!isPdf && !bbox) || (bbox && !bboxIsValid(bbox))) return;
    let locator: Locator;
    if (isPdf) locator = bbox ? { v: 1, page, bbox } : { v: 1, page };
    else if (bbox) locator = { v: 1, bbox };
    else return;
    const abort = new AbortController();
    saving.current = abort;
    setBusy(true);
    setNotice("");
    try {
      const region = await addRegion(caseId, document.id, { locatorType: isPdf ? "PDF_REGION" : "IMAGE_REGION", locator }, abort.signal);
      if (abort.signal.aborted) return;
      setRegions(previous => [...previous, region]);
      setEdit(false);
      setNotice("Đã lưu vị trí trong tài liệu.");
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice(requestError(error));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return (
    <section className="core-section" aria-label="Tài liệu đang xem">
      <h3>{document.originalName}</h3>
      <MediaPreview path={path} sizeBytes={document.sizeBytes} mediaType={document.mediaType} page={page} bbox={bbox}
        onPageChange={isPdf ? next => { setPage(next); setBbox(null); } : undefined}
        onBboxChange={edit && !readOnly ? setBbox : undefined} onSessionExpired={onSessionExpired} />
      <div className="core-actions">
        <a href={path}>Tải tệp gốc</a>
        {!readOnly && <button type="button" aria-pressed={edit} onClick={() => { setEdit(previous => !previous); setBbox(null); }}>Đánh dấu vị trí</button>}
      </div>
      {edit && (
        <>
          <p className="core-muted">{isPdf ? "Kéo để khoanh vùng, hoặc lưu cả trang." : "Kéo trên ảnh để khoanh vùng nguồn."}</p>
          {bbox && <p>Vùng đánh dấu sẵn sàng lưu.</p>}
          <button type="button" disabled={busy || (!isPdf && !bbox)} onClick={() => void saveRegion()}>
            {bbox ? "Lưu vùng" : "Lưu trang"}
          </button>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
      {regions.length > 0 && (
        <ul className="core-doc-list" aria-label="Các vị trí đã đánh dấu">
          {regions.map(region => (
            <li key={region.id}>
              <button type="button" onClick={() => showRegion(region)}>{locatorLabel(region.locatorType, region.locator)}</button>
              {!readOnly && <button type="button" onClick={() => onSelectSource(region.id, document.originalName + " · " + locatorLabel(region.locatorType, region.locator))}>
                Dùng làm nguồn tọa độ
              </button>}
              {!readOnly && declarationTarget && <button type="button" onClick={() => {
                onSelectDeclarationRegion(
                  { documentId: document.id, regionId: region.id },
                  document.originalName + " · " + locatorLabel(region.locatorType, region.locator),
                );
              }}>Dùng làm chứng cứ cho {declarationTarget}</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
