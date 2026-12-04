import { useEffect, useRef, useState, type FormEvent } from "react";
import "./appraisal.css";

type CaseStatus = "Mới tạo" | "Đang xử lý" | "Đã rà soát" | "Hoàn tất" | "Mở lại" | "Đã hủy";

interface AppraisalCase {
  code: string;
  title: string;
  parcel: string;
  assignee: string;
  enteredAt: string;
  updatedAt: string;
  status: CaseStatus;
}

type CasePanel = { mode: "create" } | { mode: "edit" | "details" | "delete"; item: AppraisalCase };

const specialist = "Chuyên viên 01";
const initialCases: AppraisalCase[] = [
  { code: "HS-2026-008", title: "Đối chiếu thửa 125, tờ 08", parcel: "125", assignee: specialist, enteredAt: "2026-12-05", updatedAt: "2026-12-05", status: "Đang xử lý" },
  { code: "HS-2026-006", title: "Xác minh thông tin địa chính 1997", parcel: "84", assignee: specialist, enteredAt: "2026-12-04", updatedAt: "2026-12-05", status: "Đã rà soát" },
  { code: "HS-2026-004", title: "Kiểm tra dữ liệu lịch sử", parcel: "62", assignee: specialist, enteredAt: "2026-12-03", updatedAt: "2026-12-05", status: "Đang xử lý" },
  { code: "HS-2026-002", title: "Rà soát hồ sơ địa chính", parcel: "21", assignee: specialist, enteredAt: "2026-12-02", updatedAt: "2026-12-05", status: "Mới tạo" },
  { code: "HS-2026-001", title: "Tra cứu thông tin thửa đất", parcel: "107", assignee: specialist, enteredAt: "2026-12-01", updatedAt: "2026-12-05", status: "Đang xử lý" },
];
const firstAvailableNumber = Math.max(...initialCases.map(item => Number(item.code.split("-").at(-1)))) + 1;

function formatDate(date: string) {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
}

export function AppraisalWorkspace({ busy, notice, onLogout }: Readonly<{
  busy: boolean;
  notice: string;
  onLogout: () => void;
}>) {
  const [cases, setCases] = useState(initialCases);
  const [caseCode, setCaseCode] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [panel, setPanel] = useState<CasePanel | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const nextCaseNumber = useRef(firstAvailableNumber);
  const [feedback, setFeedback] = useState("");
  const editedCase = panel?.mode === "edit" ? panel.item : null;
  const selected = panel?.mode === "details" ? panel.item : null;
  const pendingDeletion = panel?.mode === "delete" ? panel.item : null;
  const invalidRange = Boolean(fromDate && toDate && fromDate > toDate);
  const codeQuery = caseCode.trim().toUpperCase();
  const visibleCases = cases.filter(item =>
    !invalidRange &&
    item.code.includes(codeQuery) &&
    (!fromDate || item.enteredAt >= fromDate) &&
    (!toDate || item.enteredAt <= toDate),
  );

  useEffect(() => {
    if (panel) {
      panelRef.current?.focus();
    }
  }, [panel]);

  function openPanel(nextPanel: CasePanel) {
    setPanel(nextPanel);
    setFeedback("");
  }

  function clearDateRange() {
    setFromDate("");
    setToDate("");
  }

  function saveCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const title = fields.get("title");
    const parcel = fields.get("parcel");
    if (typeof title !== "string" || !title.trim() || typeof parcel !== "string") {
      setFeedback("Vui lòng nhập nội dung thẩm định.");
      return;
    }

    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const entryDate = `${now.getFullYear()}-${month}-${day}`;
    if (editedCase) {
      setCases(previous => previous.map(item => item.code === editedCase.code
        ? { ...item, title: title.trim(), parcel: parcel.trim(), updatedAt: entryDate }
        : item));
      setPanel(null);
      setFeedback(`Đã cập nhật hồ sơ ${editedCase.code}.`);
      return;
    }

    const code = `HS-${now.getFullYear()}-${String(nextCaseNumber.current).padStart(3, "0")}`;
    nextCaseNumber.current++;
    const newCase: AppraisalCase = {
      code,
      title: title.trim(),
      parcel: parcel.trim(),
      assignee: specialist,
      enteredAt: entryDate,
      updatedAt: entryDate,
      status: "Mới tạo",
    };
    setCases(previous => [newCase, ...previous]);
    clearDateRange();
    setCaseCode("");
    setPanel(null);
    setFeedback("Đã tạo hồ sơ mẫu.");
  }

  function deleteCase(item: AppraisalCase) {
    setCases(previous => previous.filter(existing => existing.code !== item.code));
    setPanel(null);
    setFeedback(`Đã xóa hồ sơ mẫu ${item.code}.`);
  }

  return (
    <div className="appraisal-workspace">
      <header className="appraisal-topbar">
        <div className="appraisal-brand"><strong>HLAS</strong><span>Địa chính &amp; quy hoạch</span></div>
        <nav className="appraisal-nav" aria-label="Khu vực làm việc">
          <span className="appraisal-nav-unavailable">
            <svg className="appraisal-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Zm6-3v15m6-12v15" />
            </svg>
            Bản đồ <small>Chưa có</small>
          </span>
          <span className="appraisal-nav-current" aria-current="page">
            <svg className="appraisal-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
            </svg>
            Hồ sơ
          </span>
        </nav>
        <details className="appraisal-account">
          <summary aria-label="Tài khoản chuyên viên" title="Tài khoản chuyên viên">
            {specialist}
            <span className="appraisal-account-trigger" aria-hidden="true">
              <span className="appraisal-avatar">
                <svg className="appraisal-icon" viewBox="0 0 24 24">
                  <circle cx="12" cy="8" r="3.5" />
                  <path d="M5 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1" />
                </svg>
              </span>
              <svg className="appraisal-icon appraisal-account-chevron" viewBox="0 0 24 24">
                <path d="m7 10 5 5 5-5" />
              </svg>
            </span>
          </summary>
          <div className="appraisal-account-menu">
            <button type="button" disabled={busy} onClick={onLogout}>
              <svg className="appraisal-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m4-12 4 4-4 4m-5-4h9" />
              </svg>
              {busy ? "Đang đăng xuất…" : "Đăng xuất"}
            </button>
          </div>
        </details>
      </header>

      <main className="appraisal-main">
        <div className="appraisal-page-heading">
          <div>
            <h1>Hồ sơ thẩm định</h1>
            <p>Tra cứu và tiếp tục xử lý các hồ sơ.</p>
          </div>
          <button className="appraisal-primary" type="button" onClick={() => openPanel({ mode: "create" })}>
            <span aria-hidden="true">+</span> Tạo hồ sơ
          </button>
        </div>

        {notice && <p className="appraisal-feedback" role="status">{notice}</p>}
        {feedback && <p className="appraisal-feedback" role="status">{feedback}</p>}

        <div ref={panelRef} tabIndex={-1}>
          {(panel?.mode === "create" || editedCase) && (
            <form key={editedCase?.code ?? "create"} className="appraisal-editor"
              aria-labelledby="appraisal-editor-title" onSubmit={saveCase}>
              <h2 id="appraisal-editor-title">{editedCase ? `Sửa hồ sơ ${editedCase.code}` : "Tạo hồ sơ mẫu"}</h2>
              <label>Nội dung thẩm định<input name="title" required maxLength={160} defaultValue={editedCase?.title} /></label>
              <label>Số thửa<input name="parcel" maxLength={30} defaultValue={editedCase?.parcel} /></label>
              <div className="appraisal-editor-actions">
                <button className="appraisal-primary" type="submit">{editedCase ? "Lưu thay đổi" : "Lưu hồ sơ mẫu"}</button>
                <button type="button" onClick={() => setPanel(null)}>Hủy</button>
              </div>
            </form>
          )}

          {selected && (
            <section className="appraisal-editor" aria-label="Chi tiết hồ sơ mẫu">
              <div className="appraisal-detail-heading">
                <h2>{selected.title}</h2>
                <button type="button" onClick={() => setPanel(null)}>Đóng chi tiết</button>
              </div>
              <dl>
                <div><dt>Mã hồ sơ</dt><dd>{selected.code}</dd></div>
                <div><dt>Số thửa</dt><dd>{selected.parcel || "Chưa nhập"}</dd></div>
                <div><dt>Người phụ trách</dt><dd>{selected.assignee}</dd></div>
                <div><dt>Trạng thái</dt><dd>{selected.status}</dd></div>
                <div><dt>Ngày nhập hồ sơ</dt><dd>{formatDate(selected.enteredAt)}</dd></div>
                <div><dt>Cập nhật</dt><dd>{formatDate(selected.updatedAt)}</dd></div>
              </dl>
            </section>
          )}

          {pendingDeletion && (
            <section className="appraisal-editor" aria-labelledby="appraisal-delete-title">
              <h2 id="appraisal-delete-title">Xóa hồ sơ mẫu {pendingDeletion.code}?</h2>
              <p>{pendingDeletion.title}</p>
              <div className="appraisal-editor-actions">
                <button type="button" onClick={() => setPanel(null)}>Giữ hồ sơ</button>
                <button className="appraisal-delete-confirm" type="button" onClick={() => deleteCase(pendingDeletion)}>
                  Xác nhận xóa
                </button>
              </div>
            </section>
          )}
        </div>

        <div className="appraisal-list-controls">
          <label className="appraisal-code-search">
            Tìm theo mã hồ sơ
            <input type="search" placeholder="Ví dụ HS-2026-008" value={caseCode}
              onChange={event => setCaseCode(event.currentTarget.value)} />
          </label>
          <fieldset className="appraisal-date-range" aria-describedby={invalidRange ? "appraisal-date-error" : undefined}>
            <legend className="appraisal-visually-hidden">Ngày nhập hồ sơ</legend>
            <label>Từ ngày<input type="date" value={fromDate} aria-invalid={invalidRange}
              onChange={event => setFromDate(event.currentTarget.value)} /></label>
            <label>Đến ngày<input type="date" value={toDate} aria-invalid={invalidRange}
              onChange={event => setToDate(event.currentTarget.value)} /></label>
            {(fromDate || toDate) && (
              <button className="appraisal-date-clear" type="button" onClick={clearDateRange}>Xóa ngày lọc</button>
            )}
          </fieldset>
        </div>
        {invalidRange && <p id="appraisal-date-error" className="appraisal-date-error" role="status">
          Ngày kết thúc phải bằng hoặc sau ngày bắt đầu.
        </p>}

        <div className="appraisal-table-scroll" tabIndex={0} role="region" aria-label="Danh sách hồ sơ thẩm định">
          <table className="appraisal-table">
            <thead>
              <tr>
                <th scope="col">Mã hồ sơ</th><th scope="col">Nội dung thẩm định</th>
                <th scope="col">Ngày nhập hồ sơ</th><th scope="col">Cập nhật</th>
                <th scope="col" className="appraisal-actions-cell">Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {visibleCases.map(item => (
                <tr key={item.code}>
                  <td className="appraisal-code">{item.code}</td>
                  <td><button className="appraisal-case-link" type="button"
                    onClick={() => openPanel({ mode: "details", item })}>{item.title}<span aria-hidden="true">↗</span></button></td>
                  <td><time dateTime={item.enteredAt}>{formatDate(item.enteredAt)}</time></td>
                  <td><time dateTime={item.updatedAt}>{formatDate(item.updatedAt)}</time></td>
                  <td className="appraisal-actions-cell">
                    <div className="appraisal-row-actions">
                      <button type="button" aria-label={`Sửa ${item.code}`} title="Sửa hồ sơ"
                        onClick={() => openPanel({ mode: "edit", item })}>
                        <svg className="appraisal-icon" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="m4 16-1 5 5-1L21 7l-4-4L4 16Zm11-11 4 4" />
                        </svg>
                      </button>
                      <button className="appraisal-delete-action" type="button" aria-label={`Xóa ${item.code}`}
                        title="Xóa hồ sơ" onClick={() => openPanel({ mode: "delete", item })}>
                        <svg className="appraisal-icon" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" />
                        </svg>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {visibleCases.length === 0 && (
                <tr><td colSpan={5}>
                  {invalidRange && "Hãy kiểm tra lại khoảng ngày nhập."}
                  {!invalidRange && codeQuery && "Không có hồ sơ phù hợp với mã và khoảng ngày đã nhập."}
                  {!invalidRange && !codeQuery && "Không có hồ sơ trong khoảng ngày đã chọn."}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="appraisal-total" aria-live="polite">{visibleCases.length} hồ sơ</p>
        <p className="appraisal-demo-note">Dữ liệu mẫu. Thay đổi sẽ mất khi tải lại trang.</p>
      </main>
    </div>
  );
}
