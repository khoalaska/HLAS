import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession } from "../../coreApi";
import { documentContentPath, type CaseDocument } from "../document/documentApi";
import { MediaPreview } from "../document/EvidenceViewer";
import { extractionError, suggestExtraction } from "./extractionApi";
import type { ExtractionCandidate, ExtractionField, ExtractionResult } from "./extractionApi";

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
