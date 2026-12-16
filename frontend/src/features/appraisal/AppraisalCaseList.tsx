import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession, requestError } from "../../coreApi";
import { archiveCase, caseStatusLabel, emptyCaseFilters, listCases, type CaseFilters, type CaseSummary } from "./appraisalApi";
import { AtlasIcon } from "./AtlasIcons";

interface Props {
  onOpen: (id: string) => void;
  onCreate: () => void;
  onBack: () => void;
  onArchived: (id: string) => void;
  onSessionExpired: () => void;
}

const dateFormat = new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "short" });
const stepLabels = { FIELD_REVIEW: "Xác nhận thông tin", COORDINATE_REVIEW: "Xác định ranh", WORKSPACE: "Thẩm định" };

export function AppraisalCaseList({ onOpen, onCreate, onBack, onArchived, onSessionExpired }: Props) {
  const [filters, setFilters] = useState<CaseFilters>(emptyCaseFilters);
  const [criteria, setCriteria] = useState<CaseFilters>(emptyCaseFilters);
  const [rows, setRows] = useState<CaseSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<CaseSummary | null>(null);
  const [archiving, setArchiving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const removal = useRef<AbortController | null>(null);
  const confirmDialog = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    request.current = abort;
    setRows([]);
    setCursor(null);
    setLoading(true);
    setError("");
    void listCases(criteria, null, abort.signal).then(page => {
      if (abort.signal.aborted) return;
      setRows(page.items);
      setCursor(page.nextCursor);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => request.current?.abort();
  }, [criteria, onSessionExpired]);

  useEffect(() => () => removal.current?.abort(), []);

  useEffect(() => {
    if (selected && confirmDialog.current && !confirmDialog.current.open) confirmDialog.current.showModal();
  }, [selected]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (filters.updatedFrom && filters.updatedThrough && filters.updatedFrom > filters.updatedThrough) {
      setError("Ngày kết thúc phải từ ngày bắt đầu trở đi.");
      return;
    }
    setMessage("");
    setCriteria({ ...filters, query: filters.query.trim() });
  }

  async function loadMore() {
    if (loading || !cursor) return;
    const abort = new AbortController();
    request.current = abort;
    setLoading(true);
    setError("");
    try {
      const page = await listCases(criteria, cursor, abort.signal);
      if (!abort.signal.aborted) {
        setRows(previous => [...previous, ...page.items]);
        setCursor(page.nextCursor);
      }
    } catch (failure) {
      if (!abort.signal.aborted) {
        if (isExpiredSession(failure)) onSessionExpired();
        else setError(requestError(failure));
      }
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  async function remove() {
    if (!selected || removal.current) return;
    const abort = new AbortController();
    removal.current = abort;
    setArchiving(true);
    setError("");
    try {
      await archiveCase(selected, abort.signal);
      if (abort.signal.aborted) return;
      onArchived(selected.id);
      setMessage("Đã xóa hồ sơ " + selected.code + " khỏi danh sách.");
      setCriteria(previous => ({ ...previous }));
    } catch (failure) {
      if (!abort.signal.aborted) {
        if (isExpiredSession(failure)) onSessionExpired();
        else setError(requestError(failure));
      }
    } finally {
      if (!abort.signal.aborted) {
        removal.current = null;
        setArchiving(false);
        confirmDialog.current?.close();
        setSelected(null);
      }
    }
  }

  return <div className="intake-overlay">
    <section className="intake-dialog case-library" role="dialog" aria-modal="true" aria-labelledby="case-library-title">
      <header className="intake-dialog-header">
        <h1 id="case-library-title">Quản lý hồ sơ</h1>
        <button className="intake-dialog-close" type="button" aria-label="Đóng quản lý hồ sơ" onClick={onBack}><AtlasIcon name="close" /></button>
      </header>
      <div className="intake-dialog-body case-library-content">
        <form className="case-library-filters" onSubmit={search}>
          <label>Tìm hồ sơ<input value={filters.query} placeholder="Mã hồ sơ, người đăng ký, số tờ hoặc số thửa"
            maxLength={100} onChange={event => setFilters({ ...filters, query: event.currentTarget.value })} /></label>
          <label>Trạng thái<select value={filters.status}
            onChange={event => setFilters({ ...filters, status: event.currentTarget.value as CaseFilters["status"] })}>
            <option value="">Tất cả</option><option value="DRAFT">Nháp</option><option value="IN_PROGRESS">Đang thẩm định</option>
          </select></label>
          <label>Từ ngày<input type="date" value={filters.updatedFrom} onChange={e => setFilters({ ...filters, updatedFrom: e.currentTarget.value })} /></label>
          <label>Đến ngày<input type="date" value={filters.updatedThrough} onChange={e => setFilters({ ...filters, updatedThrough: e.currentTarget.value })} /></label>
          <button type="submit">Tìm kiếm</button>
        </form>
        {error && <p className="core-error" role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        {loading && <p role="status">Đang tải hồ sơ…</p>}
        {!loading && !error && rows.length === 0 && <p className="case-library-empty">Chưa có hồ sơ phù hợp.</p>}
        {!!rows.length && <div className="case-library-table">
          <table className="core-table">
            <thead><tr><th scope="col">Hồ sơ</th><th scope="col">Tờ / thửa</th><th scope="col">Trạng thái</th>
              <th scope="col">Cập nhật</th><th scope="col"><span className="atlas-visually-hidden">Thao tác</span></th></tr></thead>
            <tbody>{rows.map(item => <tr key={item.id}>
              <td><span className="core-code">{item.code}</span><strong>{item.title}</strong>{item.applicantName && <small>{item.applicantName}</small>}</td>
              <td>{[item.sheetNumber, item.parcelNumber].filter(Boolean).join(" / ") || "—"}</td>
              <td><span className="core-chip" data-status={item.status}>{caseStatusLabel[item.status]}</span>
                {item.resumeStep && <small>{stepLabels[item.resumeStep]}</small>}</td>
              <td><time dateTime={item.updatedAt}>{dateFormat.format(new Date(item.updatedAt))}</time></td>
              <td className="case-library-actions"><button type="button" onClick={() => onOpen(item.id)}>
                {item.resumeStep && item.resumeStep !== "WORKSPACE" ? "Tiếp tục" : "Mở hồ sơ"}</button>
                {item.status !== "COMPLETED" && <button type="button" aria-label={"Xóa hồ sơ " + item.code}
                  onClick={() => setSelected(item)}>Xóa</button>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {cursor && <button type="button" disabled={loading} onClick={() => void loadMore()}>Xem thêm hồ sơ</button>}
      </div>
      <footer className="intake-dialog-footer intake-actions">
        <button className="intake-footer-back" type="button" onClick={onBack}>Về bản đồ</button>
        <button type="button" className="core-primary" onClick={onCreate}>Tạo hồ sơ</button>
      </footer>
      <dialog ref={confirmDialog} className="case-library-confirm" aria-labelledby="case-delete-title" onCancel={event => {
        if (archiving) event.preventDefault();
        else setSelected(null);
      }}>
        {selected && <><h2 id="case-delete-title">Xóa hồ sơ {selected.code}?</h2>
          <p>Tài liệu, chứng cứ và lịch sử được lưu lại.</p>
          <div><button autoFocus type="button" disabled={archiving} onClick={() => { confirmDialog.current?.close(); setSelected(null); }}>Quay lại</button>
            <button type="button" disabled={archiving} onClick={() => void remove()}>{archiving ? "Đang xóa…" : "Xóa hồ sơ"}</button></div></>}
      </dialog>
    </section>
  </div>;
}
