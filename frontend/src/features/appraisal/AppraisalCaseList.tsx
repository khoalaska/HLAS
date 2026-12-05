import { useEffect, useRef, useState, type FormEvent } from "react";
import { isExpiredSession, requestError } from "../../coreApi";
import { caseStatusLabel, listCases, type CaseSummary } from "./appraisalApi";

interface Props {
  onOpen: (id: string) => void;
  onCreate: () => void;
  onSessionExpired: () => void;
}

function dateLabel(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "—";
  return new Intl.DateTimeFormat("vi-VN", { dateStyle: "short" }).format(parsed);
}

export function AppraisalCaseList({ onOpen, onCreate, onSessionExpired }: Props) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [criteria, setCriteria] = useState({ query: "", status: "" });
  const [cursor, setCursor] = useState<string | null>(null);
  const [cases, setCases] = useState<CaseSummary[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    request.current = abort;
    setCases([]);
    setCursor(null);
    setLoading(true);
    setError("");
    void listCases(criteria.query, criteria.status, null, abort.signal).then(page => {
      if (abort.signal.aborted) return;
      setCases(page.items);
      setCursor(page.nextCursor);
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => request.current?.abort();
  }, [criteria, onSessionExpired]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCriteria({ query: query.trim(), status });
  }

  async function loadMore() {
    if (loading || !cursor) return;
    const abort = new AbortController();
    request.current = abort;
    setLoading(true);
    setError("");
    try {
      const page = await listCases(criteria.query, criteria.status, cursor, abort.signal);
      if (!abort.signal.aborted) {
        setCases(previous => [...previous, ...page.items]);
        setCursor(page.nextCursor);
      }
    } catch (failure) {
      if (abort.signal.aborted) return;
      if (isExpiredSession(failure)) onSessionExpired();
      else setError(requestError(failure));
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  return (
    <section className="core-list">
      <div className="core-page-heading">
        <h1>Hồ sơ thẩm định</h1>
        <button type="button" className="core-primary" onClick={onCreate}>Tạo hồ sơ</button>
      </div>
      <form className="core-criteria" onSubmit={search}>
        <label>Tìm hồ sơ<input value={query} placeholder="Mã, tên hoặc số thửa" maxLength={100} onChange={event => setQuery(event.currentTarget.value)} /></label>
        <label>Trạng thái
          <select value={status} onChange={event => setStatus(event.currentTarget.value)}>
            <option value="">Tất cả</option>
            <option value="DRAFT">{caseStatusLabel.DRAFT}</option>
            <option value="IN_PROGRESS">{caseStatusLabel.IN_PROGRESS}</option>
          </select>
        </label>
        <button type="submit">Tìm kiếm</button>
      </form>
      {error && <p className="core-error" role="status">{error}</p>}
      {loading && <p role="status">Đang tải hồ sơ…</p>}
      {!loading && !error && cases.length === 0 && <p>Chưa có hồ sơ phù hợp.</p>}
      {cases.length > 0 && (
        <div className="core-table-scroll">
          <table className="core-table">
            <thead><tr><th scope="col">Mã hồ sơ</th><th scope="col">Nội dung</th><th scope="col">Tờ / thửa</th><th scope="col">Trạng thái</th><th scope="col">Cập nhật</th></tr></thead>
            <tbody>
              {cases.map(item => (
                <tr key={item.id}>
                  <td className="core-code">{item.code}</td>
                  <td><button className="core-text-button" type="button" onClick={() => onOpen(item.id)}>{item.title}</button></td>
                  <td>{item.sheetNumber ?? "—"} / {item.parcelNumber ?? "—"}</td>
                  <td><span className="core-chip">{caseStatusLabel[item.status]}</span></td>
                  <td><time dateTime={item.updatedAt}>{dateLabel(item.updatedAt)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && <button type="button" disabled={loading} onClick={() => void loadMore()}>Xem thêm hồ sơ</button>}
    </section>
  );
}
