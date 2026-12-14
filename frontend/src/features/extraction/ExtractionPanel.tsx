import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession } from "../../coreApi";
import { documentContentPath, type CaseDocument } from "../document/documentApi";
import { locatorLabel, MediaPreview } from "../document/EvidenceViewer";
import {
  createWorkingSession, extractWorkingBatch, extractionError, removeWorkingPdf, suggestExtraction, uploadWorkingPdf, workingPdfPath,
  type ExtractionCandidate, type ExtractionEvidence, type ExtractionField, type ExtractionResult,
  type WorkingField, type WorkingPdf, type WorkingPdfBatch, type WorkingReview, type WorkingSession,
} from "./extractionApi";
import { proposedReviewValue, reviewFieldLabels, validateReviewValue } from "./extractionReview";

export interface ExtractionPanelProps {
  caseId: string;
  revision: number;
  document: CaseDocument;
  onSessionExpired: () => void;
  onReviewCandidate?: (selection: {
    field: ExtractionField;
    candidate: ExtractionCandidate;
    revision: number;
  }) => void;
}

const fieldLabels: Record<ExtractionField, string> = {
  SHEET_NUMBER: "Số tờ bản đồ",
  PARCEL_NUMBER: "Số thửa đất",
  LAND_USER: "Người sử dụng đất",
  LAND_TYPE: "Loại đất",
  DECLARED_AREA_M2: "Diện tích",
};
const maximumPages = 4;

// Bỏ kết quả cũ khi người dùng chuyển tài liệu hoặc hồ sơ đã được lưu lại.
export function ExtractionPanel(props: ExtractionPanelProps) {
  return <DocumentExtraction key={JSON.stringify([props.caseId, props.document.id, props.revision])} {...props} />;
}

function requestedPages(input: string, pageCount: number) {
  const tokens = input.split(",").map(token => token.trim());
  if (tokens.length > maximumPages || tokens.some(token => !/^\d+$/u.test(token))) return null;
  const pages = tokens.map(Number);
  if (new Set(pages).size !== pages.length || pages.some(page => page < 1 || page > pageCount)) return null;
  return pages;
}

function DocumentExtraction({ caseId, revision, document, onSessionExpired, onReviewCandidate }: ExtractionPanelProps) {
  const pdf = document.mediaType === "application/pdf";
  const image = document.mediaType === "image/png" || document.mediaType === "image/jpeg";
  const [pageInput, setPageInput] = useState("1");
  const [result, setResult] = useState<ExtractionResult | null>(null);
  const [preview, setPreview] = useState<ExtractionCandidate | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    const pages = requestedPages(pdf ? pageInput : "1", pdf ? document.pageCount ?? 0 : 1);
    setError("");
    setResult(null);
    setPreview(null);
    if (!pages) {
      setError("Chọn từ 1 đến 4 trang hợp lệ và không trùng nhau.");
      return;
    }

    const abort = new AbortController();
    active.current = abort;
    setBusy(true);
    try {
      const extracted = await suggestExtraction(caseId, document.id, revision, pages, abort.signal);
      if (abort.signal.aborted) return;
      if (extracted.documentId !== document.id || extracted.revision !== revision ||
          extracted.fields.some(field => field.candidates.some(candidate =>
            candidate.documentId !== document.id || !pages.includes(candidate.page)))) {
        setError("Kết quả không thuộc tài liệu hoặc phiên bản hồ sơ đang xem.");
        return;
      }
      setResult(extracted);
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(extractionError(failure));
    } finally {
      active.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return (
    <section className="core-section" aria-label="Trích xuất tài liệu">
      <h3>Đề xuất từ tài liệu</h3>
      <p>{document.originalName}</p>
      {pdf || image ? (
        <form className="core-form" onSubmit={event => void submit(event)}>
          {pdf && <label>
            Trang cần đọc (ví dụ 1, 3)
            <input value={pageInput} disabled={busy} maxLength={40}
              onChange={event => setPageInput(event.currentTarget.value)} />
          </label>}
          <button type="submit" disabled={busy}>Đọc tài liệu</button>
        </form>
      ) : <p>Chọn tài liệu PDF, PNG hoặc JPEG để trích xuất.</p>}
      {busy && <p role="status">Đang đọc tài liệu…</p>}
      {error && <p role="alert">{error}</p>}
      {result?.fields.map(finding => (
        <section className="core-section" aria-label={fieldLabels[finding.field]} key={finding.field}>
          <h4>{fieldLabels[finding.field]}</h4>
          {finding.status === "UNDETERMINED" && <p>Chưa xác định</p>}
          {finding.status === "CONFLICT" && <p>Có nhiều giá trị mâu thuẫn. Hãy đối chiếu chứng cứ.</p>}
          {finding.candidates.length > 0 && (
            <ul>{finding.candidates.map((candidate, index) => (
              <li key={index}>
                <strong>{candidate.originalValue}</strong>
                {candidate.normalizedValue && candidate.normalizedValue !== candidate.originalValue &&
                  <p>Giá trị chuẩn hóa {candidate.normalizedValue}</p>}
                <blockquote>{candidate.evidence.excerpt}</blockquote>
                <button type="button" onClick={() => setPreview(candidate)}>
                  Xem chứng cứ {pdf ? "trang " + candidate.page : "trên ảnh"}
                </button>
                {onReviewCandidate && <button type="button" onClick={() => onReviewCandidate({
                  field: finding.field, candidate, revision: result.revision,
                })}>Chọn để rà soát</button>}
              </li>
            ))}</ul>
          )}
        </section>
      ))}
      {preview && (
        <section className="core-section" aria-label="Chứng cứ trích xuất">
          <h4>{document.originalName}{pdf && " · Trang " + preview.page}</h4>
          <button type="button" onClick={() => setPreview(null)}>Đóng chứng cứ</button>
          <MediaPreview key={preview.page} path={documentContentPath(caseId, document.id)}
            mediaType={document.mediaType} sizeBytes={document.sizeBytes}
            page={preview.page} bbox={preview.evidence.locator.bbox ?? null} onSessionExpired={onSessionExpired} />
        </section>
      )}
    </section>
  );
}

interface WorkingPanelProps {
  caseId?: string;
  session: WorkingSession | null;
  onSession: (session: WorkingSession) => void;
  current: Partial<Record<WorkingField, string | null>>;
  intakeParcelCounts?: { 1997: number; 2014: number };
  uploadOnly?: boolean;
  onProcessed?: (session: WorkingSession) => void;
  onRemove?: (documentId: string) => void;
  reviews: WorkingReview[];
  onReview: (review: WorkingReview) => void;
  onCoordinates: (table: WorkingPdfBatch["coordinateTables"][number], review: WorkingReview) => void;
  onSourcePreview?: (preview: { path: string; name: string; page: number; bbox: [number, number, number, number] | null }) => void;
  onSessionExpired: () => void;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
}

export function WorkingPdfPanel({
  caseId, session, onSession, current, intakeParcelCounts, onRemove, reviews, onReview, onCoordinates, onSourcePreview, onSessionExpired, disabled, onBusy,
  uploadOnly = false, onProcessed,
}: WorkingPanelProps) {
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ document: WorkingPdf; evidence: ExtractionEvidence } | null>(null);
  const [selected, setSelected] = useState<{ review: WorkingReview; candidate: ExtractionCandidate } | null>(null);
  const [value, setValue] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [year, setYear] = useState<1997 | 2014 | null>(null);
  const [row, setRow] = useState(0);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function showSource(document: WorkingPdf, evidence: ExtractionEvidence) {
    if (onSourcePreview && session && evidence.locatorType === "PDF_REGION" && "page" in evidence.locator) {
      onSourcePreview({ path: workingPdfPath(session.id, document.id) + "/content",
        name: document.name, page: evidence.locator.page, bbox: evidence.locator.bbox ?? null });
    } else setPreview({ document, evidence });
  }

  async function process(files: File[], pendingId?: string) {
    if (request.current || disabled) return;
    if (files.some(file => !file.name.toLowerCase().endsWith(".pdf") || file.size === 0 || file.size > 20 * 1024 * 1024)) {
      setStatus("Chọn tệp PDF hợp lệ, mỗi tệp tối đa 20 MiB.");
      return;
    }
    if (files.length === 0 && !pendingId) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    onBusy(true);
    setStatus("Đang chuẩn bị phiên đọc PDF…");
    try {
      let active = session ?? await createWorkingSession(abort.signal, caseId);
      if (abort.signal.aborted) return;
      onSession(active);
      const pending: string[] = pendingId ? [pendingId] : [];
      let duplicates = 0;
      for (const file of files) {
        setStatus("Đang kiểm tra " + file.name + "…");
        const result = await uploadWorkingPdf(active, file, abort.signal);
        if (abort.signal.aborted) return;
        active = result.session;
        onSession(active);
        if (result.duplicate) duplicates++;
        if (!pending.includes(result.documentId)) pending.push(result.documentId);
      }
      let extractionFailed = false;
      for (const documentId of pending) {
        for (;;) {
          const document = active.documents.find(item => item.id === documentId);
          if (!document || (document.pageCount > 0 && document.completedPages >= document.pageCount)) break;
          setStatus(document.name + " · " + document.completedPages + "/" + (document.pageCount || "?") + " trang đã xử lý");
          try {
            active = await extractWorkingBatch(active, documentId, abort.signal);
          } catch (error) {
            if (abort.signal.aborted || isExpiredSession(error)) throw error;
            extractionFailed = true;
            break;
          }
          if (abort.signal.aborted) return;
          onSession(active);
        }
      }
      if (extractionFailed) setStatus("Một số trang chưa xử lý được. Mở PDF gốc hoặc thử lại tệp còn thiếu.");
      else if (duplicates) setStatus("Đã bỏ qua " + duplicates + " bản tải trùng.");
      else setStatus("Đã đọc tài liệu.");
      if (!extractionFailed && active.documents.length && active.documents.every(document =>
        document.pageCount > 0 && document.completedPages === document.pageCount)) onProcessed?.(active);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setStatus(extractionError(error));
    } finally {
      if (request.current === abort) {
        request.current = null;
        if (!abort.signal.aborted) {
          setBusy(false);
          onBusy(false);
        }
      }
    }
  }

  async function removeDocument(documentId: string) {
    if (request.current || disabled || !session) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    onBusy(true);
    try {
      const updated = await removeWorkingPdf(session, documentId, abort.signal);
      if (abort.signal.aborted) return;
      onSession(updated);
      onRemove?.(documentId);
      if (preview?.document.id === documentId) setPreview(null);
      if (selected?.review.documentId === documentId) setSelected(null);
      setStatus("Đã bỏ PDF khỏi phiên tiếp nhận.");
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setStatus(extractionError(error));
    } finally {
      if (request.current === abort) {
        request.current = null;
        if (!abort.signal.aborted) {
          setBusy(false);
          onBusy(false);
        }
      }
    }
  }

  const originalFields = new Set<WorkingField>(["SHEET_NUMBER", "PARCEL_NUMBER", "LAND_USER", "LAND_TYPE", "DECLARED_AREA_M2"]);
  const valuesByField = new Map<WorkingField, Set<string>>();
  for (const document of session?.documents ?? []) {
    for (const batch of document.batches) {
      for (const finding of batch.fields) {
        const values = valuesByField.get(finding.field) ?? new Set<string>();
        for (const candidate of finding.candidates) {
          const value = proposedReviewValue(finding.field, candidate).trim().normalize().toLocaleLowerCase("vi");
          if (value) values.add(value);
        }
        valuesByField.set(finding.field, values);
      }
    }
  }
  const readValue = (field: WorkingField) =>
    reviews.find(item => item.field === field)?.value ?? current[field] ?? "";
  const reviewKey = (item: WorkingReview) => [item.documentId, item.batch, item.field, item.item].join(":");
  const field = selected?.review.field;
  const validated = field && field !== "COORDINATES" ? validateReviewValue(field, value) : null;
  const requiresYear = Boolean(intakeParcelCounts && (field === "SHEET_NUMBER" || field === "PARCEL_NUMBER"));
  const canConfirm = selected && validated && "value" in validated && reviewed && (!requiresYear || year !== null);
  const distinctTables = new Set(session?.documents.flatMap(document => document.batches.flatMap(batch =>
    batch.coordinateTables.map(table => JSON.stringify(table.points)))) ?? []);
  const allPagesProcessed = Boolean(session?.documents.length) && session?.documents.every(document =>
    document.pageCount > 0 && document.pageCount === document.completedPages);

  function selectCandidate(document: WorkingPdf, review: WorkingReview, candidate: ExtractionCandidate) {
    if (review.field === "COORDINATES") return;
    setSelected({ review, candidate });
    setValue(proposedReviewValue(review.field, candidate));
    setReviewed(false);
    setYear(null);
    setRow(0);
    showSource(document, candidate.evidence);
  }

  return <div className="atlas-pdf-bundle">
    {!uploadOnly && <div className="atlas-intake-guide">
      <h3>Hồ sơ gốc cung cấp</h3>
      <p>Tải bản trích đo có bảng tọa độ, đơn đăng ký hoặc giấy tờ về nguồn gốc sử dụng đất.</p>
      <p>Chọn một hoặc nhiều tệp PDF của cùng hồ sơ. Đối chiếu từng đề xuất với bản gốc trước khi xác nhận.</p>
    </div>}
    <label className="atlas-pdf-drop" onDragOver={event => {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    }} onDrop={event => {
      event.preventDefault();
      void process(Array.from(event.dataTransfer.files));
    }}>
      Kéo thả PDF hoặc chọn tệp từ máy
      <input className={uploadOnly ? "intake-file-input" : undefined} type="file" accept=".pdf,application/pdf" multiple disabled={busy || disabled} onChange={event => {
        void process(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
    </label>
    {status && <p role="status" aria-live="polite">{status}</p>}
    {busy && session && <progress aria-label="Tiến độ Document-to-Map"
      max={Math.max(1, session.documents.reduce((total, item) => total + item.pageCount, 0))}
      value={session.documents.reduce((total, item) => total + item.completedPages, 0)} />}
    {!!session?.documents.length && <ul aria-label="Tiến độ PDF">
      {session.documents.map(document => <li key={document.id}>
        {document.name} · {document.completedPages}/{document.pageCount || "?"} trang
        {document.sizeBytes !== undefined && <small> · {Math.ceil(document.sizeBytes / 1024)} KiB</small>}
        {onRemove && <button type="button" disabled={busy || disabled}
          onClick={() => void removeDocument(document.id)}>Bỏ tệp {document.name}</button>}
        {document.completedPages < document.pageCount || !document.pageCount ? <button type="button"
          disabled={busy || disabled} onClick={() => void process([], document.id)}>Tiếp tục đọc</button> : null}
      </li>)}
    </ul>}
    {!uploadOnly && !!session?.documents.some(document => document.batches.length) && <div className="core-table-scroll">
      <table className="core-table">
        <caption>Đối chiếu thông tin trích xuất</caption>
        <thead><tr><th>Thông tin</th><th>Hiện có</th><th>Đề xuất</th><th>Trạng thái</th><th>Chứng cứ</th></tr></thead>
        <tbody>{session.documents.flatMap(document => document.batches.flatMap((batch, batchIndex) =>
          batch.fields.flatMap(finding => {
            if (!intakeParcelCounts && !originalFields.has(finding.field)) return [];
            const existing = readValue(finding.field);
            if (!finding.candidates.length) return [];
            return finding.candidates.map((candidate, item) => {
              const review = { documentId: document.id, batch: batchIndex, item, field: finding.field, value: "" };
              const key = reviewKey(review);
              const proposed = proposedReviewValue(finding.field, candidate);
              const same = existing.trim() && existing.trim().toLocaleLowerCase("vi") === proposed.trim().toLocaleLowerCase("vi");
              let comparison = "Chưa xác định";
              if (finding.status === "CONFLICT" || (valuesByField.get(finding.field)?.size ?? 0) > 1) comparison = "Mâu thuẫn";
              else if (proposed.trim()) comparison = same ? "Trùng khớp" : existing.trim() ? "Mâu thuẫn" : "Mới";
              if (reviews.some(confirmed => reviewKey(confirmed) === key)) comparison = "Đã xác nhận";
              if (ignored.includes(key)) return null;
              return <tr key={key}>
                <th scope="row">{reviewFieldLabels[finding.field]}</th><td>{existing || "Chưa có"}</td>
                <td>{candidate.originalValue}</td><td>{comparison}</td>
                <td><button type="button" disabled={disabled} onClick={() => selectCandidate(document, review, candidate)}>
                  {document.name} · trang {candidate.page}
                </button><button type="button" disabled={disabled} onClick={() => {
                  setIgnored(items => [...items, key]);
                  if (selected && reviewKey(selected.review) === key) setSelected(null);
                }}>Bỏ qua</button></td>
              </tr>;
            });
          })))}</tbody>
      </table>
    </div>}
    {!uploadOnly && allPagesProcessed && !distinctTables.size && <p>Chưa xác định được bảng tọa độ. Có thể đối chiếu và nhập tay.</p>}
    {!uploadOnly && distinctTables.size > 1 && <p className="core-warning">Có nhiều bảng tọa độ khác nhau. Đối chiếu đúng thửa và trang nguồn trước khi dùng.</p>}
    {!uploadOnly && session?.documents.flatMap(document => document.batches.flatMap((batch, batchIndex) =>
      batch.coordinateTables.map((table, item) => {
        const review: WorkingReview = { documentId: document.id, batch: batchIndex, item, field: "COORDINATES", value: "" };
        return <div key={reviewKey(review)} className="core-section">
          <p>{document.name} · trang {table.page} · {table.points.length} dòng tọa độ</p>
          {(!("expectedPointCount" in table) || !table.expectedPointCount) &&
            <p className="core-warning">Chưa xác định đủ số điểm. Đối chiếu các dòng với bảng gốc trước khi dựng ranh.</p>}
          <p>{table.crsText || "Tài liệu chưa cung cấp căn cứ CRS đọc được."}</p>
          <button type="button" disabled={disabled} onClick={() => {
            showSource(document, table.evidence);
            onCoordinates(table, review);
          }}>Đối chiếu bảng tọa độ</button>
        </div>;
      })))}
    {preview && session && <section className="core-section" aria-label="Chứng cứ PDF">
      <p>{preview.document.name} · {locatorLabel(preview.evidence.locatorType, preview.evidence.locator)}</p>
      <MediaPreview path={workingPdfPath(session.id, preview.document.id) + "/content"}
        mediaType="application/pdf" sizeBytes={0} page={preview.evidence.locatorType === "PDF_REGION" ? preview.evidence.locator.page : 1}
        bbox={preview.evidence.locator.bbox ?? null} onSessionExpired={onSessionExpired} />
      <button type="button" onClick={() => setPreview(null)}>Đóng chứng cứ</button>
    </section>}
    {selected && <section className="core-form" aria-label="Xác nhận đề xuất">
      {requiresYear && <div className="intake-grid">
        <label>Năm của thửa nguồn<select value={year ?? ""} onChange={event => {
          const selectedYear = event.currentTarget.value;
          setYear(selectedYear === "1997" ? 1997 : selectedYear === "2014" ? 2014 : null);
          setRow(0);
          setReviewed(false);
        }}>
          <option value="">Chọn năm theo tài liệu</option>
          <option value="1997">1997</option><option value="2014">2014</option>
        </select></label>
        {year && intakeParcelCounts && <label>Dòng thửa nguồn<select value={row} onChange={event => {
          setRow(Number(event.currentTarget.value));
          setReviewed(false);
        }}>
          {Array.from({ length: Math.min(50, intakeParcelCounts[year] + 1) }, (_, index) =>
            <option key={index} value={index}>{index === intakeParcelCounts[year] ? "Thêm dòng mới" : "Dòng " + (index + 1)}</option>)}
        </select></label>}
      </div>}
      <label>Giá trị xác nhận
        <input value={value} disabled={disabled} onChange={event => {
          setValue(event.currentTarget.value);
          setReviewed(false);
        }} />
      </label>
      <label><input type="checkbox" checked={reviewed} disabled={disabled} onChange={event => setReviewed(event.currentTarget.checked)} />
        Tôi đã đối chiếu chứng cứ và xác nhận giá trị này cho thửa đang xét.
      </label>
      {validated && "error" in validated && <p>{validated.error}</p>}
      <button type="button" disabled={disabled || !canConfirm} onClick={() => {
        if (validated && "value" in validated && reviewed) {
          if (requiresYear && year) {
            onReview({ ...selected.review, value: validated.value, intakeYear: year, intakeRow: row });
          } else {
            onReview({ ...selected.review, value: validated.value });
          }
          setSelected(null);
        }
      }}>Xác nhận</button>
    </section>}
  </div>;
}
