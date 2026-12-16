import { useState, type FormEvent, type ReactNode } from "react";
import type { WorkingPdfBatch, WorkingReview } from "../extraction/extractionApi";
import { reviewedCoordinateText } from "../gis/coordinateInput";

type TableChoice = { table: WorkingPdfBatch["coordinateTables"][number]; documentName: string; review: WorkingReview };

export function IntakeCoordinateReview({ raw, onRaw, expectedPoints, hasPdfTable, pending, saveError, tables, selected, onSelect, savedEvidence,
  onBack, onPreviewOriginal, onSave }: {
  raw: string;
  onRaw: (value: string) => void;
  expectedPoints?: number;
  hasPdfTable: boolean;
  pending: boolean;
  saveError: string;
  savedEvidence?: ReactNode;
  onBack: () => void;
  tables: TableChoice[];
  selected?: WorkingReview;
  onSelect: (table: TableChoice) => void;
  onPreviewOriginal: () => void;
  onSave: (text: string) => void;
}) {
  const [notice, setNotice] = useState("");
  const [manual, setManual] = useState(Boolean(raw && !selected));
  const source = tables.find(({ review }) => review.documentId === selected?.documentId
    && review.batch === selected.batch && review.item === selected.item && review.sourceRevision === selected.sourceRevision)?.table;
  const rows = raw ? raw.split(/\r?\n/).map(line => line.includes("\t") ? line.split("\t") : line.trim().split(/\s+/)) : [];

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (tables.length > 0 && !source && !manual) {
      setNotice("Chọn bảng tọa độ tương ứng với thửa đang xét.");
      return;
    }
    const missingRow = hasPdfTable ? rows.findIndex(([x, y]) => !x?.trim() || !y?.trim()) : -1;
    if (missingRow >= 0) {
      const ordinal = source?.rows?.[missingRow]?.ordinal ?? missingRow + 1;
      setNotice("Dòng " + ordinal + " còn thiếu tọa độ X hoặc Y.");
      return;
    }
    let text: string;
    try {
      text = reviewedCoordinateText(raw, expectedPoints);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Điểm góc không hợp lệ.");
      return;
    }
    setNotice("");
    onSave(text);
  }

  return <div className="intake-overlay">
    <section className="intake-dialog" role="dialog" aria-modal="true" aria-labelledby="intake-coordinates-title">
      <header className="intake-dialog-header">
        <h1 id="intake-coordinates-title">Kiểm tra tọa độ</h1>
        <button type="button" className="intake-dialog-close" aria-label="Đóng kiểm tra tọa độ" disabled={pending} onClick={onBack}>×</button>
      </header>
      <div className="intake-dialog-body">
        <form id="intake-coordinate-form" className="intake-form" onSubmit={confirm}>
          <fieldset className="intake-coordinate-fields" aria-label="Điểm góc" disabled={pending}>
            {tables.length > 0 && (!selected || tables.length > 1) && <div>
              <p>Đối chiếu bảng gốc trước khi chọn tọa độ.</p>
              {tables.map(item => <button key={[item.review.documentId, item.review.batch, item.review.item].join(":")}
                type="button" aria-pressed={source === item.table} disabled={source === item.table} onClick={() => onSelect(item)}>
                {item.documentName} · Trang {item.table.page} · {item.table.rows?.length || item.table.points.length} điểm
              </button>)}
              {!manual && !selected && <button type="button" onClick={() => { setManual(true); setNotice(""); }}>
                Nhập tọa độ thủ công
              </button>}
            </div>}
            {hasPdfTable ? <div className="intake-coordinate-table">
              <div className="intake-coordinate-tools">
                <button type="button" onClick={() => onPreviewOriginal()}>Xem bảng tọa độ gốc</button>
                <button type="button" disabled={rows.length >= (expectedPoints ?? 2000)}
                  onClick={() => { onRaw(raw ? raw + "\n\t" : "\t"); setNotice(""); }}>Thêm điểm</button>
                <button type="button" disabled={!rows.length || (expectedPoints !== undefined && rows.length <= expectedPoints)}
                  onClick={() => { onRaw(rows.slice(0, -1).map(row => row.join("\t")).join("\n")); setNotice(""); }}>Bỏ dòng cuối</button>
              </div>
              <table className="core-table">
                <thead><tr><th scope="col">TT</th><th scope="col">X</th><th scope="col">Y</th></tr></thead>
                <tbody>{rows.map(([x = "", y = ""], index) => {
                  const original = source?.rows?.[index];
                  return <tr key={index}>
                    <th scope="row">{original?.ordinal || index + 1}</th>
                    {[x, y].map((value, axisIndex) => <td key={axisIndex}><input value={value}
                      aria-label={(axisIndex === 0 ? "X" : "Y") + " điểm " + (index + 1)}
                      maxLength={26} inputMode="decimal" onChange={event => {
                        const text = event.currentTarget.value;
                        const next = rows.map((row, rowIndex) => rowIndex === index
                          ? [axisIndex === 0 ? text : x, axisIndex === 1 ? text : y] : row);
                        onRaw(next.map(row => row.join("\t")).join("\n"));
                        setNotice("");
                      }} /></td>)}
                  </tr>;
                })}</tbody>
              </table>
            </div> : (manual || tables.length === 0) && <label>Danh sách điểm góc<textarea rows={8} maxLength={96000} value={raw}
              onChange={event => { onRaw(event.currentTarget.value); setNotice(""); }} /></label>}
          </fieldset>
        </form>
        {savedEvidence}
      </div>
        <footer className="intake-dialog-footer intake-actions">
          {notice && <p role="status" className="intake-review-feedback">{notice}</p>}
          {saveError && !notice && <p role="alert" className="intake-review-feedback">{saveError}</p>}
          <button type="button" className="intake-footer-back" disabled={pending} onClick={onBack}>
            <span aria-hidden="true">←</span> Quay lại biểu mẫu
          </button>
          <button className="core-primary" type="submit" form="intake-coordinate-form" disabled={pending}>
            Xác nhận tọa độ
          </button>
        </footer>
    </section>
  </div>;
}
