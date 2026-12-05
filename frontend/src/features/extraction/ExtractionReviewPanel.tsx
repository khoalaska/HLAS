import { useState, type FormEvent } from "react";
import type { CaseDetail } from "../appraisal/appraisalApi";
import { documentContentPath, type CaseDocument } from "../document/documentApi";
import { locatorLabel, MediaPreview } from "../document/EvidenceViewer";
import {
  currentDeclaration, proposedReviewValue, reviewFieldLabels, reviewValueLimit, validateReviewValue,
  type ExtractionReviewConfirmation, type ExtractionReviewSelection,
} from "./extractionReview";

export interface ExtractionReviewPanelProps {
  caseDetail: CaseDetail;
  document: CaseDocument;
  selection: ExtractionReviewSelection;
  onSessionExpired: () => void;
  onConfirm: (confirmation: ExtractionReviewConfirmation) => void;
  onCancel: () => void;
}

export function ExtractionReviewPanel(props: ExtractionReviewPanelProps) {
  const { caseDetail, document, selection, onCancel } = props;
  if (selection.caseId !== caseDetail.id || selection.revision !== caseDetail.revision ||
      selection.candidate.documentId !== document.id) {
    return (
      <section className="core-section" aria-label="Rà soát đề xuất">
        <p role="status">Đề xuất đã cũ. Hãy đọc lại tài liệu của hồ sơ đang xem.</p>
        <button type="button" onClick={onCancel}>Đóng</button>
      </section>
    );
  }
  // Đổi ngữ cảnh sẽ bỏ giá trị đang sửa và xác nhận thay thế trước đó.
  return <ReviewForm key={JSON.stringify(selection)} {...props} />;
}

function ReviewForm({ caseDetail, document, selection, onSessionExpired, onConfirm, onCancel }: ExtractionReviewPanelProps) {
  const { candidate, field } = selection;
  const label = reviewFieldLabels[field];
  const initialValue = proposedReviewValue(field, candidate);
  const currentValue = currentDeclaration(caseDetail, field);
  const [value, setValue] = useState(initialValue);
  const [replace, setReplace] = useState(false);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState("");
  const validated = validateReviewValue(field, value);
  const initial = validateReviewValue(field, initialValue);
  const current = validateReviewValue(field, currentValue ?? "");
  const hasCurrent = Boolean(currentValue?.trim());
  const replacing = hasCurrent && "value" in validated && (!("value" in current) || current.value !== validated.value);
  const edited = "value" in validated && (!("value" in initial) || initial.value !== validated.value);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ("error" in validated) {
      setError(validated.error);
      return;
    }
    if (replacing && !replace) {
      setError("Hãy xác nhận thay thế giá trị khai báo hiện tại.");
      return;
    }
    setError("");
    onConfirm({
      caseId: selection.caseId,
      revision: selection.revision,
      field,
      documentId: candidate.documentId,
      originalValue: candidate.originalValue,
      confirmedValue: validated.value,
      evidence: candidate.evidence,
      edited,
      evidenceRequiresReview: edited,
    });
  }

  return (
    <section className="core-section" aria-label="Rà soát đề xuất">
      <h3>Rà soát {label.toLocaleLowerCase("vi")}</h3>
      <dl>
        <dt>Giá trị trích xuất gốc</dt><dd>{candidate.originalValue}</dd>
        <dt>Giá trị chuẩn hóa</dt><dd>{candidate.normalizedValue ?? "Chưa có"}</dd>
        <dt>Giá trị khai báo hiện tại</dt><dd>{currentValue ?? "Chưa khai báo"}</dd>
      </dl>
      <p>{document.originalName} · {locatorLabel(candidate.evidence.locatorType, candidate.evidence.locator)}</p>
      <blockquote>{candidate.evidence.excerpt}</blockquote>
      <button type="button" aria-expanded={preview} onClick={() => setPreview(open => !open)}>
        {preview ? "Đóng chứng cứ" : "Xem chứng cứ"}
      </button>
      {preview && <MediaPreview path={documentContentPath(caseDetail.id, document.id)}
        mediaType={document.mediaType} sizeBytes={document.sizeBytes} page={candidate.page}
        bbox={candidate.evidence.locator.bbox ?? null} onSessionExpired={onSessionExpired} />}
      <form className="core-form" onSubmit={submit}>
        <label>
          Giá trị xác nhận
          <input value={value} maxLength={reviewValueLimit(field)}
            inputMode={field === "DECLARED_AREA_M2" ? "decimal" : undefined}
            onChange={event => {
              setValue(event.currentTarget.value);
              setReplace(false);
              setError("");
            }} />
        </label>
        {edited && <p>Giá trị đã chỉnh sửa. Cần rà soát lại chứng cứ trước khi lưu.</p>}
        {replacing && <label>
          <input type="checkbox" checked={replace} onChange={event => {
            setReplace(event.currentTarget.checked);
            setError("");
          }} />
          Tôi xác nhận thay thế giá trị khai báo hiện tại
        </label>}
        {error && <p role="alert">{error}</p>}
        <div className="core-actions">
          <button type="submit" className="core-primary">Xác nhận</button>
          <button type="button" onClick={onCancel}>Từ chối đề xuất</button>
        </div>
      </form>
    </section>
  );
}
