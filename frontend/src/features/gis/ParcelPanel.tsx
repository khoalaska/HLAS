import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Geometry } from "geojson";
import { CoreApiError, isExpiredSession, requestError } from "../../coreApi";
import { parseCoordinatePoints, projectedOrders, projectedOrderLabel } from "./coordinateInput";
import {
  findParcel, readAttributes, validateCoordinates, type CoordinateInput,
  type MapGroup, type MapVersion, type Parcel, type ParcelAttributes,
} from "./mapApi";

export interface ParcelSelection {
  versionId: string;
  id: string;
  sheetNumber: string | null;
  parcelNumber: string | null;
  geometry: Geometry | null;
}

interface Props {
  mode?: "lookup" | "coordinates" | "detail";
  group: MapGroup | null;
  version: MapVersion | null;
  mapGroups: MapGroup[];
  selected: ParcelSelection | null;
  coordinates: CoordinateInput | null;
  coordinateDraft?: string | null;
  coordinateSource: { id: string; label: string } | null;
  readOnly: boolean;
  onSelectParcel: (parcel: Parcel, versionId: string) => void;
  onCoordinates: (input: CoordinateInput | null, geometry: Geometry | null) => void;
  onEvidence: (linkId: string, attributeId: string, parcelVersionId: string, datasetVersionId: string) => void;
  onClearCoordinateSource: () => void;
  onSessionExpired: () => void;
}

const stateLabels = { VERIFIED: "Đã xác minh", UNVERIFIED: "Chưa xác minh", NO_DATA: "Chưa có dữ liệu" };
function formatAttribute(value: unknown) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Có" : "Không";
  if (typeof value === "number") return new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 12 }).format(value);
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function ParcelPanel(props: Props) {
  const [sheet, setSheet] = useState(props.selected?.sheetNumber ?? "");
  const [parcel, setParcel] = useState(props.selected?.parcelNumber ?? "");
  const [searchStatus, setSearchStatus] = useState("");
  const searchRequest = useRef<AbortController | null>(null);
  const [attributes, setAttributes] = useState<ParcelAttributes | null>(null);
  const [attributeStatus, setAttributeStatus] = useState("");
  const selectedVersionId = props.selected?.versionId;
  const selectedId = props.selected?.id;
  const { onSessionExpired } = props;
  const canSearch = Boolean(props.version && props.group?.code.startsWith("CADASTRAL_"));
  const showLookup = props.mode !== "coordinates";

  useEffect(() => {
    searchRequest.current?.abort();
    setSearchStatus("");
    return () => searchRequest.current?.abort();
  }, [props.version?.id]);

  useEffect(() => {
    setAttributes(null);
    setAttributeStatus("");
    if (!selectedVersionId || !selectedId) return;
    const abort = new AbortController();
    setAttributeStatus("Đang đọc thuộc tính…");
    void readAttributes(selectedVersionId, selectedId, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setAttributes(result);
      setAttributeStatus(result.attributes.length ? "" : "Chưa có thuộc tính cho thửa này.");
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setAttributeStatus(requestError(error));
    });
    return () => abort.abort();
  }, [selectedVersionId, selectedId, onSessionExpired]);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!props.version || !canSearch || !sheet.trim() || !parcel.trim()) return;
    searchRequest.current?.abort();
    const abort = new AbortController();
    searchRequest.current = abort;
    const versionId = props.version.id;
    setSearchStatus("Đang tìm thửa…");
    try {
      const found = await findParcel(versionId, sheet.trim(), parcel.trim(), abort.signal);
      if (abort.signal.aborted) return;
      props.onSelectParcel(found, versionId);
      if (found.geometry) {
        setSearchStatus("");
      } else if (found.geometryStatus === "NOT_DIGITIZED") {
        setSearchStatus("Thửa chưa số hóa. Vẫn có thể đọc thuộc tính.");
      } else {
        setSearchStatus("Hình học thửa hiện không khả dụng. Vẫn có thể đọc thuộc tính.");
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else if (error instanceof CoreApiError && error.status === 404) setSearchStatus("Không tìm thấy thửa trong phiên bản này.");
      else setSearchStatus(requestError(error));
    }
  }

  return (
    <>
      {showLookup && <>
      {props.mode !== "detail" && <form className="core-form" onSubmit={event => void search(event)}>
        <fieldset className="core-fieldset" disabled={!canSearch || props.readOnly}>
          <legend>Tra cứu thửa</legend>
          <div className="core-fields-two">
            <label>Số tờ<input required value={sheet} maxLength={30} onChange={event => setSheet(event.currentTarget.value)} /></label>
            <label>Số thửa<input required value={parcel} maxLength={30} onChange={event => setParcel(event.currentTarget.value)} /></label>
          </div>
          <button type="submit">Tìm thửa</button>
        </fieldset>
      </form>}
      {props.mode !== "detail" && !canSearch && <p className="core-muted">Chọn bản đồ địa chính để tìm theo số tờ và số thửa.</p>}
      {searchStatus && <p role="status">{searchStatus}</p>}
      {props.selected && (
        <section className="core-section">
          <h3>Tờ {props.selected.sheetNumber ?? "—"} · Thửa {props.selected.parcelNumber ?? "—"}</h3>
          {attributeStatus && <p role="status">{attributeStatus}</p>}
          {attributes?.computedAreaM2 !== null && attributes?.computedAreaM2 !== undefined &&
            <p>Diện tích tính từ polygon: <strong>{formatAttribute(attributes.computedAreaM2)} m²</strong></p>}
          {attributes?.cadBoundary && <details>
            <summary>Đường ranh CAD gốc</summary>
            <p>{attributes.cadBoundary.originalName}</p>
            <p>Handle: {attributes.cadBoundary.locator.entity_handles?.join(", ") || "Chưa có locator"}</p>
          </details>}
          {attributes?.attributes.map((attribute, index) => (
            <article key={attribute.id ?? attribute.code + "-" + index} className="core-attribute">
              <p><strong>{attribute.label}</strong> <span className="core-chip" data-state={attribute.state}>{stateLabels[attribute.state]}</span></p>
              {attribute.state === "VERIFIED" && <p>{formatAttribute(attribute.value)} {attribute.unit}</p>}
              {attribute.assertionType === "DOCUMENT_RECORDED" && <p className="core-muted">Thông tin ghi trong tài liệu</p>}
              {(attribute.validFrom || attribute.validTo) && <p className="core-muted">Hiệu lực {attribute.validFrom ?? "…"} đến {attribute.validTo ?? "…"}</p>}
              {attribute.id && selectedId && selectedVersionId && attribute.evidence.map((link, linkIndex) => (
                <button key={link.id} type="button" onClick={() => props.onEvidence(link.id, attribute.id!, selectedId, selectedVersionId)}>
                  Mở chứng cứ {linkIndex + 1}
                </button>
              ))}
            </article>
          ))}
        </section>
      )}
      </>}
      {props.mode !== "lookup" && props.mode !== "detail" && <CoordinatesEditor mapGroups={props.mapGroups} initial={props.coordinates} coordinateSource={props.coordinateSource}
        coordinateDraft={props.coordinateDraft} readOnly={props.readOnly} onSourceClear={props.onClearCoordinateSource}
        onUse={props.onCoordinates} onSessionExpired={onSessionExpired} />}
    </>
  );
}

interface CoordinateProps {
  mapGroups: MapGroup[];
  initial: CoordinateInput | null;
  coordinateDraft?: string | null;
  coordinateSource: Props["coordinateSource"];
  onSourceClear: () => void;
  readOnly: boolean;
  onUse: Props["onCoordinates"];
  onSessionExpired: () => void;
}

export function configuredCoordinateVersion(groups: MapGroup[], savedVersionId?: string) {
  const group = groups.find(item => item.code === "CADASTRAL_2014");
  const version = savedVersionId
    ? groups.flatMap(item => item.publishedVersions).find(item => item.id === savedVersionId)
    : group?.publishedVersions.find(item => item.id === group.defaultVersionId);
  return version && version.srid !== null && version.crsKind !== "UNSUPPORTED" ? version : undefined;
}

export async function validateCoordinateOrders(input: CoordinateInput, geographic: boolean, signal: AbortSignal) {
  const candidates: CoordinateInput[] = geographic ? [
    { ...input, axisOrder: "LONGITUDE_LATITUDE" },
    { ...input, axisOrder: "LONGITUDE_LATITUDE", points: input.points.map(([first, second]) => [second, first]) },
  ] : projectedOrders.map(axisOrder => ({ ...input, axisOrder }));
  const interpretations = [];
  for (const [index, candidate] of candidates.entries()) {
    const result = await validateCoordinates(candidate, signal);
    if (result.valid && result.geometry) {
      const label = geographic ? (index === 0 ? "Cột 1 là kinh độ" : "Cột 1 là vĩ độ")
        : projectedOrderLabel[candidate.axisOrder as keyof typeof projectedOrderLabel];
      interpretations.push({ input: candidate, geometry: result.geometry, label });
    }
  }
  return interpretations;
}

function CoordinatesEditor({ mapGroups, initial, coordinateDraft, coordinateSource, onSourceClear, readOnly, onUse, onSessionExpired }: CoordinateProps) {
  const version = configuredCoordinateVersion(mapGroups, initial?.datasetVersionId);
  const [raw, setRaw] = useState(() => initial?.points.map(point => point.join(" ")).join("\n") ?? coordinateDraft ?? "");
  const [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const geographic = version?.crsKind === "GEOGRAPHIC";
  const [options, setOptions] = useState<Awaited<ReturnType<typeof validateCoordinateOrders>>>([]);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    // Không gắn kết quả cũ nếu đã chọn vùng tài liệu khác.
    request.current?.abort();
    setChecking(false);
    setOptions([]);
  }, [coordinateSource?.id, version?.id]);

  function invalidate() {
    request.current?.abort();
    setStatus("");
    setOptions([]);
    setChecking(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || readOnly) return;
    if (!version || version.srid === null) {
      setStatus("Chưa có nguồn tọa độ đã xác minh phù hợp.");
      return;
    }
    let points: CoordinateInput["points"];
    try {
      points = parseCoordinatePoints(raw);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Danh sách tọa độ chưa hợp lệ.");
      return;
    }
    const input: CoordinateInput = {
      datasetVersionId: version.id, srid: version.srid, axisOrder: "EAST_NORTH", points, sourceRegionId: coordinateSource?.id ?? null,
    };
    const abort = new AbortController();
    request.current = abort;
    setChecking(true);
    setStatus("Đang kiểm tra polygon…");
    try {
      const matches = await validateCoordinateOrders(input, geographic, abort.signal);
      if (abort.signal.aborted) return;
      if (matches.length === 1) {
        onUse(matches[0].input, matches[0].geometry);
        setStatus("Đã dựng thửa.");
      } else if (matches.length > 1) {
        setOptions(matches);
        setStatus("Hai cách đọc đều hợp lệ. Xác nhận thứ tự theo tài liệu.");
      } else {
        setStatus("Tọa độ chưa tạo được ranh hợp lệ trong nguồn đã chọn.");
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setStatus(requestError(error));
    } finally {
      if (!abort.signal.aborted) setChecking(false);
    }
  }

  return (
    <form className="core-form core-section" onSubmit={event => void submit(event)}>
      <fieldset className="core-fieldset" disabled={readOnly}>
        {version ? <p className="atlas-coordinate-crs">CRS {version.sourceCrs ?? version.srid}</p>
          : <p role="status">Chưa có CRS đã xác minh cho nguồn tọa độ.</p>}
        <label>Danh sách điểm góc
          <textarea className="atlas-coordinate-input" rows={5} value={raw} maxLength={100000} onChange={event => { invalidate(); setRaw(event.currentTarget.value); }} />
        </label>
        {coordinateSource && <p>Nguồn: {coordinateSource.label} <button type="button" onClick={onSourceClear}>Bỏ chọn</button></p>}
        <div className="core-actions">
          <button type="submit" disabled={checking || !version}>Dựng thửa</button>
          {options.map(option => <button key={option.label} type="button" onClick={() => {
            setOptions([]);
            onUse(option.input, option.geometry);
          }}>{option.label}</button>)}
          {initial && <button type="button" onClick={() => { invalidate(); setRaw(""); onUse(null, null); }}>Gỡ polygon nhập</button>}
        </div>
      </fieldset>
      {status && <p role="status">{status}</p>}
    </form>
  );
}
