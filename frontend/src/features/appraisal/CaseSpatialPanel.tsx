import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Geometry } from "geojson";
import { isExpiredSession, jsonBody, requestCore, requestError } from "../../coreApi";
import { formatIntersectionPercent } from "../gis/mapWorkspaceMotion";

const sourceNames = {
  CADASTRAL_1997: "Địa chính 1997",
  CADASTRAL_2014: "Địa chính 2014",
  GENERAL_PLANNING: "Quy hoạch chung",
  ZONING_PLANNING: "Quy hoạch phân khu",
  LAND_USE_PLANNING: "Quy hoạch sử dụng đất",
} as const;
type Source = keyof typeof sourceNames;

export interface SpatialFeatureResult {
  id: string;
  kind: "PARCEL" | "PLANNING_ZONE";
  sheetNumber: string | null;
  parcelNumber: string | null;
  landCode: string | null;
  landUser: string | null;
  areaM2: number;
  percent: number;
  geometry: Geometry;
  state: "VERIFIED" | "REVIEW";
  source: { name: string; locatorType: string } | null;
  attributeEvidence: { field: string; linkId: string; attributeId: string }[];
}

export interface SpatialGroupResult {
  status: "PARTIAL" | "ANALYZED" | "INSUFFICIENT_DATA" | "LIMIT_EXCEEDED";
  versionId?: string;
  versionLabel?: string;
  verifiedClasses?: "PARCEL";
  outsideAreaM2?: number;
  unclassifiedAreaM2?: number | null;
  verifiedUnionAreaM2?: number | null;
  reviewCount?: number;
  items: SpatialFeatureResult[];
}

interface Result {
  snapshot: { inputId: string; revision: number; groups: Record<Source, SpatialGroupResult> } | null;
  changedSources: Source[];
}

async function readSpatialResponse(response: Response): Promise<Result> {
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || !("snapshot" in value)
      || !("changedSources" in value) || !Array.isArray(value.changedSources)
      || value.snapshot !== null && (typeof value.snapshot !== "object" || !value.snapshot || !("groups" in value.snapshot))) {
    throw new Error("Phản hồi phân tích không hợp lệ.");
  }
  return value as Result;
}

const uiNumber = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 });
const labels: Record<SpatialGroupResult["status"], string> = {
  ANALYZED: "Đã phân tích", PARTIAL: "Thiếu căn cứ một phần",
  INSUFFICIENT_DATA: "Chưa đủ dữ liệu", LIMIT_EXCEEDED: "Vượt giới hạn số đối tượng",
};

interface IntersectionRow {
  id: string;
  sheet?: string | null;
  parcel?: string | null;
  landCode?: string | null;
  area: number;
  percent: number;
  selectable?: boolean;
}

export function IntersectionTable({ rows, cadastral, unit, activeId, onFocus, onHover }: {
  rows: IntersectionRow[];
  cadastral: boolean;
  unit: "m²" | "CAD²";
  activeId?: string | null;
  onFocus: (id: string) => void;
  onHover: (id: string | null) => void;
}) {
  return <table className="workspace-intersection-table" aria-label="Các phần giao cắt">
    <thead><tr>
      {cadastral ? <><th scope="col">Số tờ</th><th scope="col">Số thửa</th></> : <th scope="col">Loại đất</th>}
      <th scope="col">Diện tích giao <small>{unit}</small></th>
      <th scope="col">Tỷ lệ</th>
    </tr></thead>
    <tbody>{rows.map(row => {
      const label = cadastral ? row.parcel ?? "Chưa rõ" : row.landCode ?? "Chưa rõ";
      const name = cadastral ? "Tờ " + (row.sheet ?? "chưa rõ") + " · Thửa " + label : label;
      return <tr key={row.id} data-active={row.id === activeId}
        onMouseEnter={row.selectable === false ? undefined : () => onHover(row.id)}
        onMouseLeave={() => onHover(null)}>
        {cadastral && <td>{row.sheet ?? "—"}</td>}
        <th scope="row">{row.selectable === false ? label : <button type="button" aria-label={name}
          aria-pressed={row.id === activeId} onFocus={() => onHover(row.id)} onBlur={() => onHover(null)}
          onClick={() => onFocus(row.id)}>{label}</button>}</th>
        <td>{uiNumber.format(row.area)}</td>
        <td>{formatIntersectionPercent(row.percent)}</td>
      </tr>;
    })}</tbody>
  </table>;
}

export function CaseSpatialPanel({ caseId, inputId, revision, analyzeOnOpen, onAnalysisComplete,
  onSessionExpired, onFocus, onEvidence, analyzeRequest = 0, activeFragment, visibleSource, onResults, onHover }: {
  caseId: string;
  inputId: string;
  revision: number;
  analyzeOnOpen: boolean;
  onAnalysisComplete: () => void;
  onSessionExpired: () => void;
  onFocus: (source: Source, version: string, item: SpatialFeatureResult) => void;
  analyzeRequest?: number;
  activeFragment?: string | null;
  visibleSource?: string;
  onResults?: (groups: Record<string, SpatialGroupResult> | null) => void;
  onHover?: (id: string | null) => void;
  onEvidence: (link: string, attribute: string, parcel: string, version: string) => void;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const lastAnalyzeRequest = useRef(0);
  const active = useRef<AbortController | null>(null);
  const path = "/api/appraisal/cases/" + encodeURIComponent(caseId) + "/spatial-analysis";

  const complete = useEffectEvent(() => onAnalysisComplete());
  const expired = useEffectEvent(() => onSessionExpired());
  const publish = useEffectEvent((snapshot: Result | null) => {
    const groups = snapshot?.snapshot?.groups;
    onResults?.(groups ? Object.fromEntries(Object.entries(groups)
      .filter(([source]) => !snapshot?.changedSources.some(changed => changed === source))) : null);
  });

  useEffect(() => { publish(result); }, [result]);

  useEffect(() => {
    const abort = new AbortController();
    active.current = abort;
    setPending(true);
    setMessage("");
    async function load() {
      try {
        const previous = await readSpatialResponse(await requestCore(path, { signal: abort.signal }));
        if (abort.signal.aborted) return;
        setResult(previous);
        if (analyzeRequest !== lastAnalyzeRequest.current || (analyzeOnOpen && !previous.snapshot)) {
          lastAnalyzeRequest.current = analyzeRequest;
          const next = await readSpatialResponse(await requestCore(path, {
            ...jsonBody("POST", { inputId, revision }), signal: abort.signal,
          }));
          if (!abort.signal.aborted) setResult(next);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        if (isExpiredSession(error)) expired();
        else setMessage(requestError(error));
      } finally {
        if (active.current === abort) {
          active.current = null;
          setPending(false);
          if (analyzeOnOpen) complete();
        }
      }
    }
    void load();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [path, inputId, revision, analyzeOnOpen, analyzeRequest]);

  async function analyze() {
    if (active.current) return;
    const abort = new AbortController();
    active.current = abort;
    setPending(true);
    setMessage("");
    try {
      const response = await requestCore(path, { ...jsonBody("POST", { inputId, revision }), signal: abort.signal });
      const next = await readSpatialResponse(response);
      if (!abort.signal.aborted) {
        setResult(next);
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setMessage(requestError(error));
    } finally {
      if (active.current === abort) {
        active.current = null;
        setPending(false);
      }
    }
  }

  const source = visibleSource && Object.hasOwn(sourceNames, visibleSource) ? visibleSource as Source : null;
  if (!source) return null;
  const group = result?.snapshot?.groups[source];
  const version = group?.versionId;
  const sourceChanged = result?.changedSources.includes(source) ?? false;
  const activeItem = group?.items.find(item => version + ":" + item.id === activeFragment);

  return <section className="intake-spatial" aria-label={sourceNames[source]}>
    {pending && <p role="status">Đang phân tích…</p>}
    {message && <p role="alert">{message}</p>}
    {sourceChanged && <p role="status">Nguồn đã thay đổi. Phân tích lại để xem kết quả mới.</p>}
    {group && <>
      {group.status !== "ANALYZED" && <p>{labels[group.status]}</p>}
      {group.status === "ANALYZED" && !group.items.length && <p>Không có phần giao trong vùng đã kiểm định.</p>}
      {!sourceChanged && group.items.length > 0 && <IntersectionTable
        rows={group.items.map(item => ({
          id: version + ":" + item.id, sheet: item.sheetNumber, parcel: item.parcelNumber,
          landCode: item.landCode, area: item.areaM2, percent: item.percent,
          selectable: Boolean(version && item.state === "VERIFIED"),
        }))}
        cadastral={source.startsWith("CADASTRAL")} unit="m²" activeId={activeFragment}
        onHover={id => onHover?.(id)} onFocus={id => {
          const item = group.items.find(row => version + ":" + row.id === id);
          if (item && version) onFocus(source, version, item);
        }} />}
      {!!group.outsideAreaM2 && <p>Ngoài vùng phủ {uiNumber.format(group.outsideAreaM2)} m²</p>}
      {!!group.unclassifiedAreaM2 && <p>Chưa phân loại {uiNumber.format(group.unclassifiedAreaM2)} m²</p>}
      {!!group.reviewCount && <p>{group.reviewCount} phần giao cần kiểm tra.</p>}
      {version && !sourceChanged && activeItem?.attributeEvidence.map(item => <button key={item.linkId} type="button"
        onClick={() => onEvidence(item.linkId, item.attributeId, activeItem.id, version)}>
        {item.field === "REGISTER_LAND_USER" ? activeItem.landUser ?? "Chứng cứ người sử dụng đất" : activeItem.landCode ?? "Chứng cứ loại đất"}
      </button>)}
    </>}
    <button type="button" disabled={pending} onClick={() => void analyze()}>
      {result?.snapshot ? "Phân tích lại với nguồn hiện tại" : "Phân tích và lưu kết quả"}
    </button>
  </section>;
}
