import { useEffect, useRef, type FormEvent } from "react";
import { AtlasIcon } from "./AtlasIcons";
import type { IntakeDetails } from "./appraisalApi";
import type { WorkingField, WorkingReview } from "../extraction/extractionApi";
import { intakeFieldValues, intakeReviewFields, type IntakeSuggestion, type ManualDraft, type ParcelReference } from "./appraisalWorkflow";
import "./intake.css";

type TextField = Exclude<keyof ManualDraft, "parcels1997" | "parcels2014">;

export function IntakeMethod({ onBack, onManual, onPdf }: { onBack: () => void; onManual: () => void; onPdf: () => void }) {
  return <section className="intake-scene" aria-labelledby="intake-title">
    <div className="intake-content intake-method">
      <button className="intake-back" type="button" onClick={onBack}>Quay lại</button>
      <h1 id="intake-title">Tiếp nhận hồ sơ mới</h1>
      <div className="intake-methods">
        <button type="button" onClick={onManual}>
          <AtlasIcon name="parcel" /> <strong>Nhập thông tin trực tiếp</strong>
        </button>
        <button type="button" onClick={onPdf}>
          <AtlasIcon name="cases" /> <strong>Tải tài liệu PDF</strong>
        </button>
      </div>
    </div>
  </section>;
}

interface FormProps {
  draft: ManualDraft;
  pending: boolean;
  error: string;
  onDraft: (draft: ManualDraft) => void;
  onBack: () => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  reviews: WorkingReview[];
  onEvidence: (review: WorkingReview) => void;
  suggestions: IntakeSuggestion[];
  onSelect: (review: WorkingReview) => void;
}

interface IntakeField {
  key: TextField;
  label: string;
  limit: number;
  required?: boolean;
  inputMode?: "decimal" | "numeric";
  multiline?: boolean;
}

const primaryFields: IntakeField[] = [
  { key: "title", label: "Tên hồ sơ", limit: 255 },
  { key: "applicantName", label: "Họ và tên người đăng ký", limit: 255, required: true },
  { key: "applicantAddress", label: "Địa chỉ người đăng ký", limit: 500 },
  { key: "landUser", label: "Người sử dụng đất", limit: 255 },
  { key: "parcelAddress", label: "Địa chỉ thửa đất", limit: 500 },
  { key: "sheetNumber", label: "Số tờ ghi trên giấy", limit: 30 },
  { key: "parcelNumber", label: "Số thửa ghi trên giấy", limit: 30 },
  { key: "landType", label: "Mục đích sử dụng đất", limit: 255 },
  { key: "declaredArea", label: "Diện tích kê khai (m²)", limit: 18, inputMode: "decimal" },
];

const otherFields: IntakeField[] = [
  { key: "sharedUsers", label: "Người sử dụng chung", limit: 10240, multiline: true },
  { key: "landOrigin", label: "Nguồn gốc sử dụng", limit: 3000, multiline: true },
  { key: "firstUse", label: "Thời điểm bắt đầu sử dụng", limit: 120 },
  { key: "landHistory", label: "Quá trình sử dụng và biến động", limit: 3000, multiline: true },
  { key: "dwelling", label: "Nhà ở", limit: 1000 },
  { key: "structures", label: "Công trình", limit: 1000 },
  { key: "buildingArea", label: "Diện tích xây dựng (m²)", limit: 18, inputMode: "decimal" },
  { key: "floors", label: "Số tầng", limit: 4, inputMode: "numeric" },
  { key: "propertyDetails", label: "Thông tin tài sản khác", limit: 2000, multiline: true },
];

const extractionFields = Object.keys(intakeReviewFields) as WorkingField[];

export function AppraisalIntake({ draft, pending, error, onDraft, onBack, onSave, reviews, onEvidence,
  suggestions, onSelect }: FormProps) {
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);

  function renderField(field: IntakeField) {
    const { key, label, limit, required, inputMode, multiline } = field;
    const fieldId = "intake-" + key;
    const extractionField = extractionFields.find(item => intakeReviewFields[item] === key);
    const values = extractionField ? intakeFieldValues(extractionField, suggestions) : [];
    const evidence = reviews.find(review => review.field === extractionField && !review.intakeYear);
    const conflict = values.length > 1 && !evidence;
    const setValue = (value: string) => onDraft({ ...draft, [key]: value });
    return <div className="intake-simple-field" key={key}>
      <div className="intake-simple-label">
        <label htmlFor={fieldId}>{label}</label>
        {evidence && <button type="button" className="intake-source" aria-label={"Mở chứng cứ " + label}
          title="Xem chứng cứ" onClick={() => onEvidence(evidence)}><AtlasIcon name="document" /></button>}
      </div>
      {multiline
        ? <textarea id={fieldId} rows={2} value={draft[key]} maxLength={limit}
            onChange={event => setValue(event.currentTarget.value)} />
        : <input id={fieldId} value={draft[key]} required={required} maxLength={limit}
            inputMode={inputMode} onChange={event => setValue(event.currentTarget.value)} />}
      {conflict && <details className="intake-inline-conflict">
        <summary aria-label={"Mâu thuẫn " + label}>Mâu thuẫn</summary>
        <ul className="intake-conflict-values">{values.map(group => {
          const option = group[0];
          return <li key={option.value}>
            <button type="button" className="intake-source-link" onClick={() => onEvidence(option.review)}>
              {option.value}<span>{option.documentName} · Trang {option.page}</span>
            </button>
            <button type="button" onClick={() => onSelect(option.review)}>Chọn</button>
          </li>;
        })}</ul>
      </details>}
    </div>;
  }

  const visibleFields = otherFields.filter(field => draft[field.key].trim() || suggestions.some(item =>
    item.review.field !== "COORDINATES" && intakeReviewFields[item.review.field] === field.key && item.value !== null));
  return <section className="intake-scene intake-review-scene" aria-labelledby="intake-form-title">
    <div className="intake-review-body">
      <h1 id="intake-form-title">Thông tin hồ sơ</h1>
      <form id="intake-review-form" className="intake-simple-form" onSubmit={onSave}>
        <fieldset disabled={pending}>
          {primaryFields.map(renderField)}
          {visibleFields.map(renderField)}
        </fieldset>
      </form>
    </div>
    <footer className="intake-actions intake-review-actions">
      <button type="button" onClick={onBack} disabled={pending}>Quay lại</button>
      <div className="intake-review-feedback">
        {error && <p role="alert" tabIndex={-1} ref={alert}>{error}</p>}
      </div>
      <button className="core-primary" type="submit" form="intake-review-form" disabled={pending}>Tiếp tục</button>
    </footer>
  </section>;
}

export function SavedIntakeDetails({ intake }: { intake: IntakeDetails }) {
  function showParcels(rows: ParcelReference[] | null) {
    return rows?.map(row => "Tờ " + row.sheetNumber + " · Thửa " + row.parcelNumber).join("; ");
  }
  const entries = [
    ["Người đăng ký", intake.applicantName],
    ["Địa chỉ người đăng ký", intake.applicantAddress],
    ["Người sử dụng chung", intake.sharedUsers?.join(", ")],
    ["Địa chính 1997", showParcels(intake.parcels1997)],
    ["Địa chính 2014", showParcels(intake.parcels2014)],
    ["Địa chỉ thửa đất", intake.parcelAddress],
    ["Nguồn gốc sử dụng", intake.landOrigin],
    ["Thời điểm bắt đầu sử dụng", intake.firstUse],
    ["Quá trình sử dụng và biến động", intake.landHistory],
    ["Nhà ở", intake.dwelling],
    ["Công trình", intake.structures],
    ["Diện tích xây dựng", intake.buildingAreaM2 ? intake.buildingAreaM2 + " m²" : null],
    ["Số tầng", intake.floors],
    ["Thông tin tài sản khác", intake.propertyDetails],
  ];
  return <details className="intake-saved" open>
    <summary>Thông tin tiếp nhận</summary>
    <dl>{entries.map(([label, value]) => value && <div key={label}>
      <dt>{label}</dt><dd>{value}</dd>
    </div>)}</dl>
  </details>;
}
