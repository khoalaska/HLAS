import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AtlasIcon } from "./AtlasIcons";
import type { IntakeDetails, LandTypeArea } from "./appraisalApi";
import type { WorkingField, WorkingReview } from "../extraction/extractionApi";
import { intakeFieldValues, intakeLandAreaDiffers, intakeLandTypeRows, intakeParcelPairs, intakeReviewFields,
  type IntakeParcelPair, type IntakeSuggestion, type ManualDraft, type ParcelReference } from "./appraisalWorkflow";
import "./intake.css";

type TextField = Exclude<keyof ManualDraft, "parcels1997" | "parcels2014" | "landTypeRows">;

export function IntakeSteps({ current }: { current: 1 | 2 | 3 }) {
  return <ol className="intake-steps" aria-label="Các bước tiếp nhận">
    {["Tài liệu", "Nhập thông tin", "Tọa độ"].map((step, index) =>
      <li key={step} aria-current={current === index + 1 ? "step" : undefined}>{step}</li>)}
  </ol>;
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
  onSelectParcelPair: (pair: IntakeParcelPair) => void;
}

interface IntakeField {
  key: TextField;
  label: string;
  limit: number;
  required?: boolean;
  inputMode?: "decimal" | "numeric";
  multiline?: boolean;
  wide?: boolean;
  placeholder?: string;
}

const applicantField: IntakeField = {
  key: "applicantName", label: "Họ và tên người đề nghị cấp giấy", placeholder: "Họ và tên",
  limit: 255, required: true, wide: true,
};
const sharedUsersField: IntakeField = { key: "sharedUsers", label: "Người đồng sử dụng", limit: 10240, wide: true };
const assetFields: IntakeField[] = [
  { key: "dwelling", label: "Nhà ở", limit: 1000 },
  { key: "structures", label: "Công trình", limit: 1000 },
  { key: "buildingArea", label: "Diện tích xây dựng (m²)", limit: 18, inputMode: "decimal" },
  { key: "floors", label: "Số tầng", limit: 4, inputMode: "numeric" },
];
const parcelAddressField: IntakeField = {
  key: "parcelAddress", label: "Địa chỉ thửa đất", placeholder: "Địa chỉ thửa đất", limit: 500, wide: true,
};
const documentIdentifiers: IntakeField[] = [
  { key: "sheetNumber", label: "Số tờ bản đồ", placeholder: "Số tờ", limit: 30 },
  { key: "parcelNumber", label: "Số thửa đất", placeholder: "Số thửa", limit: 30 },
];
const landTypeField: IntakeField = { key: "landType", label: "Loại đất", placeholder: "Loại đất", limit: 255 };
const totalAreaField: IntakeField = {
  key: "declaredArea", label: "Tổng diện tích (m²)", placeholder: "Tổng diện tích theo hồ sơ kê khai",
  limit: 18, inputMode: "decimal", wide: true,
};
const originFields: IntakeField[] = [
  { key: "landOrigin", label: "Nguồn gốc sử dụng đất", limit: 3000, multiline: true,
    placeholder: "Khai hoang, nhận chuyển nhượng, thừa kế, được giao đất..." },
];
const landHistoryField: IntakeField = {
  key: "landHistory", label: "Quá trình sử dụng đất", limit: 3000, multiline: true,
};

const extractionFields = Object.keys(intakeReviewFields) as WorkingField[];

export function AppraisalIntake({ draft, pending, error, onDraft, onBack, onSave, reviews, onEvidence,
  suggestions, onSelect, onSelectParcelPair }: FormProps) {
  const alert = useRef<HTMLParagraphElement>(null);
  const [showEmptySharedUser, setShowEmptySharedUser] = useState(false);
  const sharedRows = draft.sharedUsers || showEmptySharedUser ? draft.sharedUsers.split(/\r?\n/) : [];
  const landRows = intakeLandTypeRows(draft);
  const parcelPairs = intakeParcelPairs(suggestions);
  const hasCompetingPairs = new Set(parcelPairs.map(([sheet, parcel]) => JSON.stringify([sheet.value, parcel.value]))).size > 1;
  const showParcelPairs = parcelPairs.length > 0 && (hasCompetingPairs || !draft.sheetNumber || !draft.parcelNumber);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);

  function updateSharedUsers(rows: string[]) {
    setShowEmptySharedUser(rows.length > 0);
    onDraft({ ...draft, sharedUsers: rows.join("\n") });
  }

  function updateLandRows(rows: LandTypeArea[]) {
    onDraft({ ...draft, landType: rows[0]?.landType ?? "", landTypeRows: rows });
  }

  function editLandRow(index: number, change: Partial<LandTypeArea>) {
    updateLandRows(landRows.map((row, position) => index === position ? { ...row, ...change } : row));
  }

  function renderField(field: IntakeField, customInput?: ReactNode) {
    const { key, label, limit, required, inputMode, multiline, wide, placeholder } = field;
    const fieldId = "intake-" + key;
    const labelContent = label;
    const extractionField = extractionFields.find(item => intakeReviewFields[item] === key);
    const values = extractionField ? intakeFieldValues(extractionField, suggestions) : [];
    const fieldReviews = reviews.filter(review => review.field === extractionField && !review.intakeYear);
    const isParcelIdentifier = key === "sheetNumber" || key === "parcelNumber";
    const hasUnpairedOption = isParcelIdentifier && values.some(group =>
      !parcelPairs.some(pair => pair.some(source => source.review.field === extractionField
        && group.some(option => option.value === source.value))));
    const showOptions = !fieldReviews.length && !(isParcelIdentifier && showParcelPairs && !hasUnpairedOption)
      && (values.length > 1 || values.length === 1 && !draft[key].trim());
    const reviewLabel = values.length > 1 ? "Mâu thuẫn" : "Đề xuất cần đối chiếu";
    const setValue = (value: string) => onDraft({ ...draft, [key]: value });
    return <div className={wide || multiline ? "intake-simple-field intake-field-wide" : "intake-simple-field"} key={key}>
      <div className="intake-simple-label">
        {customInput ? <span id={fieldId}>{labelContent}</span> : <label htmlFor={fieldId} aria-label={label}>{labelContent}</label>}
        {fieldReviews[0] && key !== "sharedUsers" &&
          <button type="button" className="intake-source" aria-label={"Mở chứng cứ " + label}
            title="Xem chứng cứ" onClick={() => onEvidence(fieldReviews[0])}><AtlasIcon name="document" /></button>}
      </div>
      {customInput ?? (multiline
        ? <textarea id={fieldId} rows={3} value={draft[key]} maxLength={limit} placeholder={placeholder}
            onChange={event => setValue(event.currentTarget.value)} />
        : <input id={fieldId} value={draft[key]} required={required} maxLength={limit} placeholder={placeholder}
            inputMode={inputMode} onChange={event => setValue(event.currentTarget.value)} />)}
      {showOptions && <details className="intake-inline-conflict">
        <summary aria-label={reviewLabel + " " + label}>{reviewLabel}</summary>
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

  function renderSharedUsers() {
    const hasSuggestions = suggestions.some(item => item.review.field === "SHARED_USER" && item.value !== null);
    return <>
      {(sharedRows.length > 0 || hasSuggestions) && renderField(sharedUsersField,
        <div className="intake-shared-users" role="group" aria-labelledby="intake-sharedUsers">
          {sharedRows.map((name, index) => {
            const evidence = reviews.find(review => review.field === "SHARED_USER" && review.value === name.trim());
            return <div className="intake-shared-row" key={index}>
              <input aria-label={`Họ và tên người đồng sử dụng ${index + 1}`} placeholder="Họ và tên"
                value={name} maxLength={255} onChange={event => {
                  const rows = [...sharedRows];
                  rows[index] = event.currentTarget.value;
                  updateSharedUsers(rows);
                }} />
              {evidence && <button type="button" className="intake-source" title="Xem chứng cứ"
                aria-label={`Mở chứng cứ người đồng sử dụng ${index + 1}`}
                onClick={() => onEvidence(evidence)}><AtlasIcon name="document" /></button>}
              <button type="button" className="intake-remove-user" aria-label={`Bỏ người đồng sử dụng ${index + 1}`}
                onClick={() => updateSharedUsers(sharedRows.filter((_, row) => row !== index))}><AtlasIcon name="close" /></button>
            </div>;
          })}
        </div>)}
      <button type="button" className="intake-add-user" disabled={sharedRows.length >= 40 || sharedRows.some(name => !name.trim())}
        onClick={() => updateSharedUsers([...sharedRows, ""])}><span aria-hidden="true">＋</span> Thêm người đồng sử dụng</button>
    </>;
  }

  function renderLandRows() {
    return <div className="intake-land-rows">
      {landRows.map((row, index) => <div className="intake-land-row" key={index}>
        {index === 0 ? renderField(landTypeField) : <div className="intake-simple-field">
          <label className="intake-simple-label" htmlFor={`intake-land-type-${index}`}>Loại đất</label>
          <input id={`intake-land-type-${index}`} aria-label={`Loại đất dòng ${index + 1}`}
            placeholder="Loại đất" maxLength={255} value={row.landType}
            onChange={event => editLandRow(index, { landType: event.currentTarget.value })} />
        </div>}
        <div className="intake-simple-field">
          <label className="intake-simple-label" htmlFor={`intake-land-area-${index}`}>Diện tích (m²)</label>
          <input id={`intake-land-area-${index}`} aria-label={`Diện tích loại đất dòng ${index + 1} (m²)`}
            placeholder="Diện tích" inputMode="decimal" maxLength={18} value={row.areaM2 ?? ""}
            onChange={event => editLandRow(index, { areaM2: event.currentTarget.value })} />
        </div>
        {(landRows.length > 1 || row.landType || row.areaM2) &&
          <button type="button" className="intake-remove-user" aria-label={`Bỏ loại đất dòng ${index + 1}`}
            onClick={() => updateLandRows(landRows.filter((_, position) => position !== index))}>
            <AtlasIcon name="close" />
          </button>}
      </div>)}
      <button type="button" className="intake-add-user"
        disabled={landRows.length >= 50 || landRows.some(row => !row.landType.trim())}
        onClick={() => updateLandRows([...landRows, { landType: "", areaM2: null }])}>
        <span aria-hidden="true">＋</span> Thêm loại đất
      </button>
      {intakeLandAreaDiffers(draft) && <p className="intake-area-warning" role="status">
        Cộng diện tích các loại đất khác tổng diện tích kê khai. Kiểm tra lại hồ sơ gốc.
      </p>}
    </div>;
  }

  return <div className="intake-overlay">
    <section className="intake-dialog intake-review-scene" role="dialog" aria-modal="true" aria-labelledby="intake-form-title">
      <header className="intake-dialog-header">
        <h1 id="intake-form-title">Thông tin hồ sơ đăng ký</h1>
        <button type="button" className="intake-dialog-close" aria-label="Đóng biểu mẫu" onClick={onBack} disabled={pending}>
          <AtlasIcon name="close" />
        </button>
      </header>
      <div className="intake-dialog-body intake-review-body">
        <form id="intake-review-form" className="intake-simple-form" onSubmit={onSave}>
          <fieldset className="intake-form-section" disabled={pending}>
            <legend>1. Người đề nghị cấp giấy</legend>
            <div className="intake-form-fields">
              {renderField(applicantField)}
              {renderSharedUsers()}
            </div>
          </fieldset>
          <fieldset className="intake-form-section" disabled={pending}>
            <legend>2. Thửa đất đề nghị cấp giấy</legend>
            <div className="intake-form-fields">
              {renderField(parcelAddressField)}
              <div className="intake-field-grid">{documentIdentifiers.map(field => renderField(field))}</div>
              {showParcelPairs && <details className="intake-inline-conflict" open>
                <summary>{hasCompetingPairs ? "Chọn cặp số tờ và số thửa" : "Cặp số tờ và số thửa từ tài liệu"}</summary>
                <ul className="intake-conflict-values">{parcelPairs.map(pair => {
                  const [sheet, parcel] = pair;
                  return <li key={JSON.stringify([sheet.review.documentId, sheet.page, sheet.value, parcel.value])}>
                    <button type="button" className="intake-source-link" onClick={() => onEvidence(sheet.review)}>
                      Tờ {sheet.value} · Thửa {parcel.value}<span>{sheet.documentName} · Trang {sheet.page}</span>
                    </button>
                    <button type="button" onClick={() => onSelectParcelPair(pair)}>Chọn cặp</button>
                  </li>;
                })}</ul>
              </details>}
              {renderField(totalAreaField)}
              {renderLandRows()}
            </div>
          </fieldset>
          <fieldset className="intake-form-section" disabled={pending}>
            <legend>3. Nguồn gốc sử dụng đất</legend>
            <div className="intake-form-fields">
              {originFields.map(field => renderField(field))}
              {(draft.landHistory || intakeFieldValues("LAND_HISTORY", suggestions).length > 0) && renderField(landHistoryField)}
            </div>
          </fieldset>
          <fieldset className="intake-form-section" disabled={pending}>
            <legend>4. Tài sản gắn liền với đất</legend>
            <div className="intake-field-grid">{assetFields.map(field => renderField(field))}</div>
          </fieldset>
        </form>
      </div>
      <footer className="intake-actions intake-dialog-footer intake-review-actions">
        {error && <p className="intake-review-feedback" role="alert" tabIndex={-1} ref={alert}>{error}</p>}
        <button className="core-primary" type="submit" form="intake-review-form" disabled={pending}>
          Tiếp tục xác nhận tọa độ <span aria-hidden="true">→</span>
        </button>
        <button type="button" className="intake-review-back" onClick={onBack} disabled={pending}>Quay lại</button>
      </footer>
    </section>
  </div>;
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
    ["Các loại đất", intake.landTypes?.map(row =>
      row.areaM2 ? row.landType + " · " + row.areaM2 + " m²" : row.landType).join("; ")],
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
