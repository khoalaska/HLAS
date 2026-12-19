import type { CaseDocumentRegion } from "../document/CaseDocumentsPanel";
import type { EvidenceSelection } from "../document/EvidenceViewer";
import { surveyPreviewPath, type SurveyParcel } from "../gis/mapApi";
import { reconcile, type Comparison, type ReconciliationInput, type ReconciliationStatus } from "./reconcile";
import "./assessment.css";

const planningGroups = [
  { code: "GENERAL_PLANNING", label: "Quy hoạch chung" },
  { code: "ZONING_PLANNING", label: "Quy hoạch phân khu" },
  { code: "LAND_USE_PLANNING", label: "Quy hoạch sử dụng đất" },
] as const;

export interface MapEvidencePosition {
  datasetVersionId: string;
  featureId: string;
}

type PlanningEvidence =
  | { kind: "ATTRIBUTE"; selection: EvidenceSelection }
  | { kind: "DOCUMENT"; region: CaseDocumentRegion }
  | { kind: "MAP"; position: MapEvidencePosition };

interface PlanningItem {
  id: string;
  landUseCode: string | null;
  intersectionAreaM2: number | null;
  intersectionPercent: number | null;
  sourceVersion: { id: string; label: string };
  evidence?: readonly PlanningEvidence[];
}

type PlanningGroupResult =
  | { status: "INSUFFICIENT_DATA" }
  | { status: "ANALYZED"; items: readonly PlanningItem[] };

export type PlanningResults = Partial<Record<typeof planningGroups[number]["code"], PlanningGroupResult>>;

interface EvidenceActions {
  onOpenEvidence: (selection: EvidenceSelection) => void;
  onOpenDocumentRegion: (region: CaseDocumentRegion) => void;
  onOpenMapPosition?: (position: MapEvidencePosition) => void;
  onOpenSurveyField?: (field: SurveyParcel["fields"][number]) => void;
}

export interface AssessmentSummaryProps extends ReconciliationInput, EvidenceActions {
  planningResults?: PlanningResults;
}

const statusLabels: Record<ReconciliationStatus, string> = {
  MATCH: "Khớp",
  MISMATCH: "Sai lệch",
  MISSING: "Thiếu thông tin",
  UNVERIFIED: "Cần xác minh",
};
const reviewStatuses = ["MISMATCH", "MISSING", "UNVERIFIED"] as const;
const measurementFormat = new Intl.NumberFormat("vi-VN", { maximumSignificantDigits: 12 });

function quantity(value: number | null, unit: string) {
  if (value === null || !Number.isFinite(value) || value < 0) return "Chưa đủ dữ liệu";
  return measurementFormat.format(value) + unit;
}

function SourceCell({ comparison, onOpenEvidence, onOpenSurveyField }: {
  comparison: Comparison;
  onOpenEvidence: EvidenceActions["onOpenEvidence"];
  onOpenSurveyField?: EvidenceActions["onOpenSurveyField"];
}) {
  const { value, evidence, note, difference, surveyField } = comparison;
  const label = typeof value === "number" ? quantity(value, " m²")
    : surveyField?.unit && value ? value + " " + surveyField.unit : value ?? "—";
  const firstEvidence = evidence?.[0];
  const hasSurveyLink = surveyField && onOpenSurveyField && surveyPreviewPath(surveyField);
  let displayedValue = <>{label}</>;
  if (hasSurveyLink) {
    displayedValue = <button className="assessment-source" type="button" onClick={() => onOpenSurveyField(surveyField)}>{label}</button>;
  } else if (firstEvidence) {
    displayedValue = <button className="assessment-source" type="button" onClick={() => onOpenEvidence(firstEvidence)}>{label}</button>;
  }
  const otherEvidence = hasSurveyLink ? evidence : evidence?.slice(1);
  return (
    <td>
      {displayedValue}
      {note && <small>{note}</small>}
      {difference && <small>
        Chênh lệch {quantity(difference.squareMeters, " m²")}
        {difference.percent !== null && <> ({quantity(difference.percent, "%")} so với khai báo)</>}
      </small>}
      {otherEvidence?.map((selection, index) => (
        <button className="assessment-source" key={selection.linkId} type="button" onClick={() => onOpenEvidence(selection)}>
          Chứng cứ bổ sung {index + 1}
        </button>
      ))}
    </td>
  );
}

function PlanningSource({ evidence, actions }: { evidence: PlanningEvidence; actions: EvidenceActions }) {
  switch (evidence.kind) {
    case "ATTRIBUTE":
      return <button className="assessment-source" type="button" onClick={() => actions.onOpenEvidence(evidence.selection)}>Mở chứng cứ</button>;
    case "DOCUMENT":
      return <button className="assessment-source" type="button" onClick={() => actions.onOpenDocumentRegion(evidence.region)}>Mở vùng tài liệu</button>;
    case "MAP": {
      const open = actions.onOpenMapPosition;
      if (!open) return null;
      return <button className="assessment-source" type="button" onClick={() => open(evidence.position)}>Xem vị trí trên bản đồ</button>;
    }
  }
}

function planningEvidenceKey(evidence: PlanningEvidence) {
  switch (evidence.kind) {
    case "ATTRIBUTE": return evidence.selection.linkId;
    case "DOCUMENT": return evidence.region.regionId;
    case "MAP": return evidence.position.datasetVersionId + "/" + evidence.position.featureId;
  }
}

function PlanningSummary({ results, actions }: { results?: PlanningResults; actions: EvidenceActions }) {
  return (
    <section className="assessment-planning" aria-label="Kết quả quy hoạch">
      <h3>Kết quả quy hoạch</h3>
      {planningGroups.map(group => {
        const result = results?.[group.code];
        return (
          <section className="assessment-planning-group" aria-label={group.label} key={group.code}>
            <h4>{group.label}</h4>
            {!result && <p>Chưa phân tích</p>}
            {result?.status === "INSUFFICIENT_DATA" && <p>Chưa đủ dữ liệu</p>}
            {result?.status === "ANALYZED" && (
              result.items.length === 0 ? <p>Chưa có khu quy hoạch để hiển thị.</p> :
              <ul>{result.items.map(item => (
                <li key={item.sourceVersion.id + "/" + item.id}>
                  <dl>
                    <dt>Loại đất quy hoạch</dt><dd>{item.landUseCode ?? "Chưa đủ dữ liệu"}</dd>
                    <dt>Diện tích giao cắt</dt><dd>{quantity(item.intersectionAreaM2, " m²")}</dd>
                    <dt>Tỷ lệ giao cắt</dt><dd>{quantity(item.intersectionPercent, "%")}</dd>
                    <dt>Phiên bản nguồn</dt><dd>{item.sourceVersion.label}</dd>
                  </dl>
                  {item.evidence?.map(evidence => (
                    <PlanningSource key={evidence.kind + "/" + planningEvidenceKey(evidence)} evidence={evidence} actions={actions} />
                  ))}
                </li>
              ))}</ul>
            )}
          </section>
        );
      })}
    </section>
  );
}

export function AssessmentSummary(props: AssessmentSummaryProps) {
  const { periods, rows } = reconcile(props);
  const { caseDetail, onOpenEvidence, onOpenDocumentRegion, planningResults } = props;

  return (
    <section className="assessment-summary" aria-label="Đối soát và tổng hợp">
      <h2>Đối soát và tổng hợp</h2>
      <div className="assessment-table-scroll">
        <table className="assessment-table" aria-label="Bảng đối chiếu địa chính">
          <thead><tr>
            <th scope="col">Thông tin</th><th scope="col">Khai báo</th>
            {periods.map(period => <th scope="col" key={period.code}>{period.label}</th>)}
            <th scope="col">Kết quả</th>
          </tr></thead>
          <tbody>
            {rows.map(row => {
              const region = row.region;
              return (
                <tr key={row.key}>
                  <th scope="row">{row.label}</th>
                  <td>
                    {region
                      ? <button className="assessment-source" type="button" onClick={() => onOpenDocumentRegion(region)}>
                          {row.declared ?? "Mở vùng tài liệu"}
                        </button>
                      : row.declared ?? "—"}
                  </td>
                  {row.comparisons.map((comparison, index) => (
                    <SourceCell key={periods[index].code} comparison={comparison}
                      onOpenEvidence={onOpenEvidence} onOpenSurveyField={props.onOpenSurveyField} />
                  ))}
                  <td>{row.comparisons.map(({ status }, index) => (
                    <div className="assessment-result" key={periods[index].code}>
                      {periods[index].label} <span data-status={status}>{statusLabels[status]}</span>
                    </div>
                  ))}</td>
                </tr>
              );
            })}
            <tr>
              <th scope="row">Diện tích hình học (m²)</th>
              <td>—</td>
              {periods.map(period => <td key={period.code}>{quantity(period.geometryArea, " m²")}</td>)}
              <td>Chỉ để tham khảo</td>
            </tr>
          </tbody>
        </table>
      </div>
      <section className="assessment-review" aria-label="Nội dung cần rà soát">
        <h3>Nội dung cần rà soát</h3>
        <div className="assessment-review-grid">
          {reviewStatuses.map(status => {
            const items = rows.flatMap(row => row.comparisons.flatMap((comparison, index) => {
              if (comparison.status !== status) return [];
              const period = periods[index];
              return [{ id: row.key + "/" + period.code, label: row.label + " · " + period.label }];
            }));
            return (
              <div key={status}>
                <h4>{statusLabels[status]}</h4>
                {items.length > 0
                  ? <ul>{items.map(item => <li key={item.id}>{item.label}</li>)}</ul>
                  : <p>Không có mục nào</p>}
              </div>
            );
          })}
        </div>
        <p className="assessment-context">Các khác biệt giữa nguồn cần được chuyên viên kiểm tra trước khi đưa ra kết luận.</p>
      </section>
      <details className="assessment-review" aria-label="Nguồn gốc và biến động">
        <summary>Nguồn gốc và biến động</summary>
        {periods.map(period => {
          const source = period.source;
          const entries = source?.correspondence === "CONFIRMED" ? source.attributes?.attributes.filter(item =>
            item.state === "VERIFIED" && item.id && item.evidence.length > 0 &&
            (item.validFrom || item.validTo || item.code === "LAND_ORIGIN" || item.code === "LAND_USE_HISTORY")) : [];
          if (!source || source.correspondence !== "CONFIRMED" || !entries?.length) {
            return <p key={period.code}>{period.label} · Chưa có chứng cứ về quá trình sử dụng.</p>;
          }
          return <section key={period.code} aria-label={period.label}>
            <ul>{entries.map(item => <li key={item.id}>
              <strong>{item.label}</strong>
              {(typeof item.value === "string" || typeof item.value === "number") && <> · {item.value}</>}
              {(item.validFrom || item.validTo) && <> · {item.validFrom ?? "…"} → {item.validTo ?? "…"}</>}
              {item.evidence.map(link => <button type="button" key={link.id} onClick={() => {
                if (item.id) onOpenEvidence({ linkId: link.id, attributeId: item.id,
                  parcelVersionId: source.parcel.id, datasetVersionId: source.datasetVersionId });
              }}>Mở chứng cứ</button>)}
            </li>)}</ul>
          </section>;
        })}
      </details>
      <PlanningSummary results={planningResults} actions={props} />
      <section className="assessment-notes" aria-label="Ghi chú của chuyên viên">
        <h3>Ghi chú của chuyên viên</h3>
        <p>{caseDetail.notes?.trim() || "Chưa có ghi chú"}</p>
      </section>
    </section>
  );
}
