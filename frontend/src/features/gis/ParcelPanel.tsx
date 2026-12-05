import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Geometry } from "geojson";
import { CoreApiError, isExpiredSession, requestError } from "../../coreApi";
import {
  findParcel, readAttributes, validateCoordinates, type AxisOrder, type CoordinateInput, type CoordinatePair,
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
  group: MapGroup | null;
  version: MapVersion | null;
  mapGroups: MapGroup[];
  selected: ParcelSelection | null;
  coordinates: CoordinateInput | null;
  coordinateSource: { id: string; label: string } | null;
  readOnly: boolean;
  onSelectParcel: (parcel: Parcel, versionId: string) => void;
  onCoordinates: (input: CoordinateInput | null, geometry: Geometry | null) => void;
  onEvidence: (linkId: string, attributeId: string, parcelVersionId: string, datasetVersionId: string) => void;
  onClearCoordinateSource: () => void;
  onSessionExpired: () => void;
}

const stateLabels = { VERIFIED: "Đã xác minh", UNVERIFIED: "Chưa xác minh", NO_DATA: "Chưa có dữ liệu" };
const axisLabels: Record<AxisOrder, string> = {
  NORTH_EAST: "X Bắc, Y Đông (trích đo)",
  EAST_NORTH: "Easting, Northing (GIS)",
  LONGITUDE_LATITUDE: "Kinh độ, vĩ độ",
};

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
      <form className="core-form" onSubmit={event => void search(event)}>
        <fieldset className="core-fieldset" disabled={!canSearch || props.readOnly}>
          <legend>Tra cứu thửa</legend>
          <div className="core-fields-two">
            <label>Số tờ<input required value={sheet} maxLength={30} onChange={event => setSheet(event.currentTarget.value)} /></label>
            <label>Số thửa<input required value={parcel} maxLength={30} onChange={event => setParcel(event.currentTarget.value)} /></label>
          </div>
          <button type="submit">Tìm thửa</button>
        </fieldset>
      </form>
      {!canSearch && <p className="core-muted">Chọn phiên bản địa chính để tìm theo số tờ và số thửa.</p>}
      {searchStatus && <p role="status">{searchStatus}</p>}
      {props.selected && (
        <section className="core-section">
          <h3>Tờ {props.selected.sheetNumber ?? "—"} · Thửa {props.selected.parcelNumber ?? "—"}</h3>
          {attributeStatus && <p role="status">{attributeStatus}</p>}
          {attributes?.computedAreaM2 !== null && attributes?.computedAreaM2 !== undefined &&
            <p>Diện tích tính từ polygon: <strong>{formatAttribute(attributes.computedAreaM2)} m²</strong></p>}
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
      <CoordinatesEditor mapGroups={props.mapGroups} initial={props.coordinates} coordinateSource={props.coordinateSource}
        readOnly={props.readOnly} onSourceClear={props.onClearCoordinateSource}
        onUse={props.onCoordinates} onSessionExpired={onSessionExpired} />
    </>
  );
}

function parsePoints(text: string): CoordinatePair[] | null {
  const rows = text.trim().split(/\r?\n/).filter(row => row.trim());
  if (rows.length < 3 || rows.length > 2000) return null;
  const points: CoordinatePair[] = [];
  for (const row of rows) {
    const fields = row.trim().split(/[;\s]+/);
    if (fields.length !== 2 || fields.some(field => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(field))) return null;
    const first = Number(fields[0]);
    const second = Number(fields[1]);
    if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
    points.push([first, second]);
  }
  return points;
}

interface CoordinateProps {
  mapGroups: MapGroup[];
  initial: CoordinateInput | null;
  coordinateSource: Props["coordinateSource"];
  onSourceClear: () => void;
  readOnly: boolean;
  onUse: Props["onCoordinates"];
  onSessionExpired: () => void;
}

function CoordinatesEditor({ mapGroups, initial, coordinateSource, onSourceClear, readOnly, onUse, onSessionExpired }: CoordinateProps) {
  const [versionId, setVersionId] = useState(initial?.datasetVersionId ?? "");
  const [axisOrder, setAxisOrder] = useState<AxisOrder | "">(initial?.axisOrder ?? "");
  const [raw, setRaw] = useState(initial?.points.map(point => point.join(" ")).join("\n") ?? "");
  const [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const allowed = mapGroups.flatMap(group => group.publishedVersions
    .filter(version => version.srid !== null && version.crsKind !== "UNSUPPORTED")
    .map(version => ({ version, label: group.label })));
  const version = allowed.find(entry => entry.version.id === versionId)?.version;
  const axes: AxisOrder[] = version?.crsKind === "GEOGRAPHIC" ? ["LONGITUDE_LATITUDE"] : ["NORTH_EAST", "EAST_NORTH"];

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    // Không gắn kết quả cũ nếu đã chọn vùng tài liệu khác.
    request.current?.abort();
    setChecking(false);
  }, [coordinateSource?.id]);

  function invalidate() {
    request.current?.abort();
    setStatus("");
    setChecking(false);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || readOnly) return;
    if (!version || version.srid === null || !axisOrder || !axes.includes(axisOrder)) {
      setStatus("Hãy chọn CRS nguồn và thứ tự trục theo tài liệu.");
      return;
    }
    const points = parsePoints(raw);
    if (!points) {
      setStatus("Nhập từ 3 đến 2.000 dòng, mỗi dòng có đúng hai số. Dùng dấu chấm thập phân.");
      return;
    }
    const input: CoordinateInput = {
      datasetVersionId: version.id, srid: version.srid, axisOrder, points, sourceRegionId: coordinateSource?.id ?? null,
    };
    const abort = new AbortController();
    request.current = abort;
    setChecking(true);
    setStatus("Đang kiểm tra polygon…");
    try {
      const result = await validateCoordinates(input, abort.signal);
      if (abort.signal.aborted) return;
      if (result.valid && result.geometry) {
        onUse(input, result.geometry);
        setStatus("Polygon hợp lệ. Bấm Lưu hồ sơ để lưu tọa độ.");
      } else {
        const reason = result.reasonCode;
        setStatus(reason?.includes("CRS") || reason?.includes("SRID")
          ? "CRS hoặc thứ tự trục chưa đủ điều kiện cho bộ tọa độ này."
          : "Polygon chưa hợp lệ. Kiểm tra điểm trùng, thứ tự điểm và đường ranh tự cắt.");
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
        <legend>Tọa độ trích đo</legend>
        <label>CRS theo tài liệu
          <select value={versionId} onChange={event => { invalidate(); setVersionId(event.currentTarget.value); setAxisOrder(""); }}>
            <option value="">Chọn CRS đã xác minh</option>
            {initial && !allowed.some(entry => entry.version.id === initial.datasetVersionId) && (
              <option value={initial.datasetVersionId}>CRS {initial.srid} · phiên bản đã lưu</option>
            )}
            {allowed.map(entry => <option key={entry.version.id} value={entry.version.id}>
              {entry.label} · v{entry.version.versionNumber} · SRID {entry.version.srid} {entry.version.sourceCrs}
            </option>)}
          </select>
        </label>
        <label>Thứ tự hai cột
          <select value={axisOrder} onChange={event => { invalidate(); setAxisOrder(event.currentTarget.value as AxisOrder | ""); }}>
            <option value="">Chọn theo tài liệu</option>
            {axes.map(axis => <option key={axis} value={axis}>{axisLabels[axis]}</option>)}
            {axisOrder && !axes.includes(axisOrder) && <option value={axisOrder}>{axisLabels[axisOrder]}</option>}
          </select>
        </label>
        <label>Danh sách điểm góc
          <textarea rows={5} value={raw} maxLength={100000} onChange={event => { invalidate(); setRaw(event.currentTarget.value); }} />
        </label>
        <p className="core-muted">Mỗi dòng một cặp số theo tài liệu. Bấm kiểm tra để dùng các điểm mới khi lưu hồ sơ.</p>
        {coordinateSource && <p>Nguồn: {coordinateSource.label} <button type="button" onClick={onSourceClear}>Bỏ chọn</button></p>}
        <div className="core-actions">
          <button type="submit" disabled={checking || !version}>Kiểm tra và dùng tọa độ</button>
          {initial && <button type="button" onClick={() => { invalidate(); setRaw(""); onUse(null, null); }}>Gỡ polygon nhập</button>}
        </div>
      </fieldset>
      {status && <p role="status">{status}</p>}
    </form>
  );
}
