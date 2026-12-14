import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Geometry } from "geojson";
import { isExpiredSession, jsonBody, requestCore, requestError } from "../../coreApi";

const sourceNames = {
  CADASTRAL_1997: "Địa chính 1997",
  CADASTRAL_2014: "Địa chính 2014",
  GENERAL_PLANNING: "Quy hoạch chung",
  ZONING_PLANNING: "Quy hoạch phân khu",
  LAND_USE_PLANNING: "Quy hoạch sử dụng đất",
} as const;
type Source = keyof typeof sourceNames;

interface FeatureResult {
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

interface GroupResult {
  status: "PARTIAL" | "ANALYZED" | "INSUFFICIENT_DATA" | "LIMIT_EXCEEDED";
  versionId?: string;
  versionLabel?: string;
  verifiedClasses?: "PARCEL";
  outsideAreaM2?: number;
  unclassifiedAreaM2?: number | null;
  verifiedUnionAreaM2?: number | null;
  reviewCount?: number;
  items: FeatureResult[];
}

interface Result {
  snapshot: { inputId: string; revision: number; groups: Record<Source, GroupResult> } | null;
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
const labels: Record<GroupResult["status"], string> = {
  ANALYZED: "Đã phân tích", PARTIAL: "Thiếu căn cứ một phần",
  INSUFFICIENT_DATA: "Chưa đủ dữ liệu", LIMIT_EXCEEDED: "Vượt giới hạn số đối tượng",
};

export function CaseSpatialPanel({ caseId, inputId, revision, analyzeOnOpen, onAnalysisComplete,
  onSessionExpired, onFocus, onEvidence }: {
  caseId: string;
  inputId: string;
  revision: number;
  analyzeOnOpen: boolean;
  onAnalysisComplete: () => void;
  onSessionExpired: () => void;
  onFocus: (source: Source, version: string, geometry: Geometry) => void;
  onEvidence: (link: string, attribute: string, parcel: string, version: string) => void;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [focused, setFocused] = useState("");
  const active = useRef<AbortController | null>(null);
  const path = "/api/appraisal/cases/" + encodeURIComponent(caseId) + "/spatial-analysis";

  const complete = useEffectEvent(() => onAnalysisComplete());
  const expired = useEffectEvent(() => onSessionExpired());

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
        if (analyzeOnOpen && !previous.snapshot) {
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
  }, [path, inputId, revision, analyzeOnOpen]);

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
        setFocused("");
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

  return <section className="intake-spatial" aria-labelledby="intake-spatial-title">
    <h3 id="intake-spatial-title">Giao cắt theo nguồn</h3>
    {pending && <p role="status">Đang kiểm tra kết quả giao cắt…</p>}
    {message && <p role="alert">{message}</p>}
    {!!result?.changedSources.length && <p role="status">
      Nguồn đã thay đổi. Bảng đang hiển thị kết quả đã lưu. Có thể phân tích lại khi cần.
    </p>}
    {result?.snapshot && (Object.keys(sourceNames) as Source[]).map(source => {
      const group = result.snapshot?.groups[source];
      if (!group) return null;
      return <details key={source}>
        <summary>{sourceNames[source]} · {labels[group.status]}</summary>
        {group.versionLabel && <p>{group.versionLabel}</p>}
        {group.status === "INSUFFICIENT_DATA" && <p>Thiếu căn cứ về hệ tọa độ, vùng phủ hoặc nguồn đã kiểm định.</p>}
        {group.verifiedClasses === "PARCEL" && <p>Phạm vi lớp kiểm định gồm ranh thửa. Địa vật cần nguồn xác minh riêng.</p>}
        {!!group.outsideAreaM2 && <p>Ngoài vùng phủ {uiNumber.format(group.outsideAreaM2)} m²</p>}
        {!!group.unclassifiedAreaM2 && <p>Chưa phân loại {uiNumber.format(group.unclassifiedAreaM2)} m²</p>}
        {!!group.reviewCount && <p>{group.reviewCount} phần giao cần đối chiếu.</p>}
        {!!group.verifiedUnionAreaM2 && <p>Phần giao đã kiểm định, tính theo hợp vùng {uiNumber.format(group.verifiedUnionAreaM2)} m²</p>}
        {group.status === "ANALYZED" && !group.items.length && <p>Không có phần giao diện tích dương trong lớp đã kiểm định.</p>}
        {group.items.length > 0 && <ol>
          {group.items.map(item => {
            const key = source + ":" + item.id;
            const id = group.versionId;
            return <li key={item.id}>
              {id && <button type="button" aria-pressed={focused === key} onClick={() => {
                setFocused(key);
                onFocus(source, id, item.geometry);
              }}>{item.kind === "PARCEL" ? "Tờ " + item.sheetNumber + " · Thửa " + item.parcelNumber
                : "Vùng " + (item.landCode ?? "chưa rõ mã")}</button>}
              <p>{uiNumber.format(item.areaM2)} m² · {uiNumber.format(item.percent)}%{item.state === "REVIEW" ? " · Cần đối chiếu" : ""}</p>
              {item.landUser && <p>{item.landUser}</p>}
              {item.landCode && item.kind === "PARCEL" && <p>{item.landCode}</p>}
              {item.source && <p>Nguồn ranh · {item.source.name}</p>}
              {id && item.attributeEvidence.map(itemEvidence => <button key={itemEvidence.linkId} type="button"
                onClick={() => onEvidence(itemEvidence.linkId, itemEvidence.attributeId, item.id, id)}>
                Chứng cứ {itemEvidence.field === "REGISTER_LAND_USER" ? "người quản lý/sử dụng" : "loại đất"}
              </button>)}
            </li>;
          })}
        </ol>}
      </details>;
    })}
    <button type="button" disabled={pending} onClick={() => void analyze()}>
      {result?.snapshot ? "Phân tích lại với nguồn hiện tại" : "Phân tích và lưu kết quả"}
    </button>
  </section>;
}
