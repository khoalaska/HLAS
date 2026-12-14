import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession, requestError } from "../../coreApi";
import type { WorkingPdfBatch, WorkingReview } from "../extraction/extractionApi";
import type { Bbox } from "../document/documentApi";
import { parseCoordinatePoints, parseCoordinateRows } from "../gis/coordinateInput";
import { listMaps, validateCoordinates, type CoordinateInput, type MapVersion } from "../gis/mapApi";

const failureLabels: Record<string, string> = {
  CRS_NOT_VERIFIED: "Chưa xác minh hệ tọa độ của nguồn.",
  AXIS_ORDER_MISMATCH: "Thứ tự trục không phù hợp hệ tọa độ.",
  DUPLICATE_VERTEX: "Bảng có điểm trùng ngoài điểm đóng vòng.",
  INVALID_POLYGON: "Ranh bị tự cắt hoặc không tạo được polygon hợp lệ.",
  COORDINATES_OUTSIDE_CRS: "Tọa độ nằm ngoài hệ tọa độ đã chọn.",
};

type TableChoice = { table: WorkingPdfBatch["coordinateTables"][number]; documentName: string; review: WorkingReview };

export function IntakeCoordinateReview({ raw, onRaw, expectedPoints, hasPdfTable, pending, saveError, tables, selected, onSelect,
  onBack, onPreviewOriginal, onSave, onSessionExpired }: {
  raw: string;
  onRaw: (value: string) => void;
  expectedPoints?: number;
  hasPdfTable: boolean;
  pending: boolean;
  saveError: string;
  onBack: () => void;
  tables: TableChoice[];
  selected?: WorkingReview;
  onSelect: (table: TableChoice) => void;
  onPreviewOriginal: (rowBounds?: Bbox) => void;
  onSave: (input: CoordinateInput | null) => void;
  onSessionExpired: () => void;
}) {
  const [versions, setVersions] = useState<MapVersion[]>([]);
  const [versionId, setVersionId] = useState("");
  const [axis, setAxis] = useState<CoordinateInput["axisOrder"]>("NORTH_EAST");
  const [expected, setExpected] = useState(expectedPoints?.toString() ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const [validated, setValidated] = useState<{ input: CoordinateInput; areaM2?: number | null } | null>(null);
  const active = useRef<AbortController | null>(null);
  const version = versions.find(item => item.id === versionId);
  const source = tables.find(item => item.review === selected)?.table;
  const rows = raw ? raw.split(/\r?\n/).map(line => line.includes("\t") ? line.split("\t") : line.trim().split(/\s+/)) : [];

  useEffect(() => {
    const abort = new AbortController();
    void listMaps(abort.signal).then(groups => {
      if (abort.signal.aborted) return;
      setVersions(groups.filter(group => group.code === "CADASTRAL_1997" || group.code === "CADASTRAL_2014")
        .flatMap(group => group.publishedVersions).filter(item => item.srid !== null && item.crsKind !== "UNSUPPORTED"));
    }).catch(error => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice(requestError(error));
    });
    return () => {
      abort.abort();
      active.current?.abort();
    };
  }, [onSessionExpired]);

  function invalidate() {
    active.current?.abort();
    active.current = null;
    setChecking(false);
    setNotice("");
    setValidated(null);
    setConfirmed(false);
  }

  async function validate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || pending || !version || version.srid === null || !confirmed) return;
    if (tables.length > 0 && !selected) {
      setNotice("Chọn bảng tọa độ tương ứng với thửa đang xét trước khi kiểm tra ranh.");
      return;
    }
    let points: CoordinateInput["points"];
    try {
      points = hasPdfTable ? parseCoordinateRows(raw, 2000).map(row => row.point) : parseCoordinatePoints(raw);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Điểm góc không hợp lệ.");
      return;
    }
    if (hasPdfTable) {
      if (points.length > 1 && points[0][0] === points.at(-1)?.[0] && points[0][1] === points.at(-1)?.[1]) {
        setNotice("Dòng cuối trùng tọa độ điểm đầu. Đối chiếu số thứ tự rồi bỏ dòng khép nếu đúng.");
        return;
      }
      if (!/^[0-9]{1,4}$/.test(expected) || Number(expected) !== points.length) {
        setNotice("Số điểm chưa khớp bảng gốc. Hãy đối chiếu và sửa các dòng trước khi xác nhận.");
        return;
      }
    }
    const input: CoordinateInput = {
      datasetVersionId: version.id, srid: version.srid,
      axisOrder: version.crsKind === "GEOGRAPHIC" ? "LONGITUDE_LATITUDE" : axis, points,
    };
    const abort = new AbortController();
    active.current = abort;
    setChecking(true);
    setNotice("Đang kiểm tra hình học trên PostGIS…");
    try {
      const result = await validateCoordinates(input, abort.signal);
      if (abort.signal.aborted) return;
      if (!result.valid || !result.geometry) {
        setNotice(failureLabels[result.reasonCode ?? ""] ?? "Ranh chưa hợp lệ.");
        return;
      }
      setNotice("Ranh hợp lệ.");
      setValidated({ input, areaM2: result.areaM2 });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice(requestError(error));
    } finally {
      if (active.current === abort) {
        active.current = null;
        setChecking(false);
      }
    }
  }

  return <section className="intake-scene" aria-labelledby="intake-coordinates-title">
    <div className="intake-content">
      <button className="intake-back" type="button" disabled={pending} onClick={onBack}>Quay lại biểu mẫu</button>
      <h1 id="intake-coordinates-title">Kiểm tra tọa độ và xác định ranh</h1>
      <form className="intake-form" onSubmit={event => void validate(event)}>
        <fieldset disabled={checking || pending}>
          <legend>Hệ tọa độ và điểm góc</legend>
          {tables.length > 0 && (!selected || tables.length > 1) && <div>
            <p>Đối chiếu bảng gốc trước khi chọn tọa độ.</p>
            {tables.map(item => <button key={[item.review.documentId, item.review.batch, item.review.item].join(":")}
              type="button" onClick={() => onSelect(item)}>
              {item.documentName} · Trang {item.table.page} · {item.table.points.length} điểm
            </button>)}
          </div>}
          {hasPdfTable && !expectedPoints && <p>Cần kiểm tra bảng gốc và nhập số điểm trước khi dựng ranh.</p>}
          <div className="intake-grid">
            <label>Phiên bản nguồn đã xác minh<select value={versionId} onChange={event => {
              setVersionId(event.currentTarget.value);
              invalidate();
            }}>
              <option value="">Chọn theo tài liệu gốc</option>
              {versions.map(item => <option key={item.id} value={item.id}>
                {item.sourceCrs ?? "EPSG:" + item.srid} · v{item.versionNumber}
              </option>)}
            </select></label>
            <label>Thứ tự và đơn vị
              {version?.crsKind === "GEOGRAPHIC" ? <span>Kinh độ, vĩ độ · độ</span>
                : <select value={axis} onChange={event => {
                  setAxis(event.currentTarget.value === "EAST_NORTH" ? "EAST_NORTH" : "NORTH_EAST");
                  invalidate();
                }}>
                  <option value="NORTH_EAST">X Bắc, Y Đông</option>
                  <option value="EAST_NORTH">Easting, Northing</option>
                </select>}
            </label>
            {hasPdfTable && <label>Số điểm theo bảng gốc<input inputMode="numeric" value={expected}
              onChange={event => { setExpected(event.currentTarget.value); invalidate(); }} /></label>}
          </div>
          {hasPdfTable ? <div className="intake-coordinate-table">
            <table className="core-table">
              <thead><tr><th>TT</th><th>X</th><th>Y</th><th>Chiều dài cạnh</th><th>Chứng cứ</th></tr></thead>
              <tbody>{rows.map(([x = "", y = ""], index) => {
                const original = source?.rows?.[index];
                const sameRow = original?.xRaw === x && original?.yRaw === y;
                return <tr key={index}>
                  <th scope="row">{original?.ordinal || index + 1}</th>
                  {[x, y].map((value, axisIndex) => <td key={axisIndex}><input value={value}
                    aria-label={(axisIndex === 0 ? "X" : "Y") + " điểm " + (index + 1)}
                    maxLength={26} inputMode="decimal" onChange={event => {
                      const text = event.currentTarget.value;
                      const next = rows.map((row, rowIndex) => rowIndex === index
                        ? [axisIndex === 0 ? text : x, axisIndex === 1 ? text : y] : row);
                      onRaw(next.map(row => row.join("\t")).join("\n"));
                      invalidate();
                    }} /></td>)}
                  <td>{sameRow ? original?.edgeRaw ?? "—" : "—"}</td>
                  <td>{sameRow && original?.bbox && <button type="button"
                    onClick={() => onPreviewOriginal(original.bbox ?? undefined)}>Xem hàng</button>}</td>
                </tr>;
              })}</tbody>
            </table>
            <button type="button" onClick={() => { onRaw(raw + "\n\t"); invalidate(); }}>Thêm điểm</button>
            <button type="button" disabled={!rows.length}
              onClick={() => { onRaw(rows.slice(0, -1).map(row => row.join("\t")).join("\n")); invalidate(); }}>Bỏ dòng cuối</button>
            <button type="button" disabled={rows.length === 0}
              onClick={() => { onRaw(rows.slice(0, -1).map(row => row.join("\t")).join("\n")); invalidate(); }}>Bỏ dòng cuối</button>
            <button type="button" onClick={() => onPreviewOriginal()}>Xem bảng tọa độ gốc</button>
          </div> : <label>Danh sách điểm góc<textarea rows={8} maxLength={100000} value={raw}
            onChange={event => { onRaw(event.currentTarget.value); invalidate(); }} /></label>}
          {versions.length === 0 && <p>Chưa có phiên bản nguồn với CRS đã xác minh. Có thể lưu nháp.</p>}
          <div className="core-actions">
            <label><input type="checkbox" checked={confirmed} onChange={event => {
              setConfirmed(event.currentTarget.checked);
              setValidated(null);
            }} />Tôi đã đối chiếu hệ tọa độ, đơn vị và thứ tự điểm.</label>
            <button type="submit" disabled={!version || !confirmed}>Kiểm tra ranh</button>
          </div>
        </fieldset>
        {notice && <p role="status">{notice}</p>}
        {validated && <p>{validated.areaM2 == null ? "Chưa đủ căn cứ tính diện tích m²."
          : "Diện tích hình học: " + new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 }).format(validated.areaM2) + " m²"}</p>}
        {saveError && <p role="alert">{saveError}</p>}
        <div className="intake-actions">
          <button type="button" disabled={pending || checking} onClick={() => onSave(null)}>Lưu nháp và mở bản đồ</button>
          <button className="core-primary" type="button" disabled={pending || !validated} onClick={() => {
            if (validated) onSave(validated.input);
          }}>Xác nhận ranh và phân tích</button>
        </div>
      </form>
    </div>
  </section>;
}
