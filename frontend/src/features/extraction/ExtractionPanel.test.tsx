// @vitest-environment jsdom
import { createRef, useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreApiError } from "../../coreApi";
import type { CaseDocument } from "../document/documentApi";
import { ExtractionPanel, WorkingPdfPanel } from "./ExtractionPanel";
import { createWorkingSession, extractWorkingBatch, extractWorkingRegion, suggestExtraction, uploadWorkingPdf,
  type ExtractionCandidate, type ExtractionResult, type WorkingPdf, type WorkingPdfBatch,
  type WorkingReview, type WorkingSession } from "./extractionApi";

vi.mock("./extractionApi", async importOriginal => ({
  ...await importOriginal<typeof import("./extractionApi")>(),
  suggestExtraction: vi.fn(),
  createWorkingSession: vi.fn(),
  uploadWorkingPdf: vi.fn(),
  extractWorkingBatch: vi.fn(),
  extractWorkingRegion: vi.fn(),
}));

vi.mock("../document/EvidenceViewer", () => ({
  MediaPreview: ({ path, page, bbox, onBboxChange }: {
    path: string; page: number; bbox: number[] | null; onBboxChange?: (bbox: number[]) => void;
  }) => <>
    <output aria-label="Vị trí đang mở">{JSON.stringify({ path, page, bbox })}</output>
    {onBboxChange && <button type="button" onClick={() => onBboxChange([.1, .2, .8, .9])}>Khoanh vùng bảng</button>}
  </>,
}));

const document: CaseDocument = {
  id: "doc-1", originalName: "Tài liệu tổng hợp.pdf", mediaType: "application/pdf", sizeBytes: 100,
  documentType: "Mẫu", provider: "Kiểm thử", pageCount: 3, createdAt: "",
};

const candidate: ExtractionCandidate = {
  originalValue: "125", normalizedValue: "125", documentId: document.id, page: 3,
  evidence: { method: "OCR", excerpt: "Số thửa đất: 125", locatorType: "PDF_REGION",
    locator: { v: 1, page: 3, bbox: [.3, .1, .4, .2] } },
};

const result: ExtractionResult = {
  documentId: document.id, revision: 7, fields: [
    { field: "SHEET_NUMBER", status: "UNDETERMINED", candidates: [] },
    { field: "PARCEL_NUMBER", status: "CONFLICT", candidates: [
      { ...candidate, originalValue: "124", normalizedValue: "124", page: 1, evidence: {
        method: "PDF_TEXT", excerpt: "Số thửa đất: 124", locatorType: "PDF_REGION", locator: { v: 1, page: 1 },
      } },
      candidate,
    ] },
  ],
};

function read() {
  fireEvent.click(screen.getByRole("button", { name: "Đọc tài liệu" }));
}

const extract = vi.mocked(suggestExtraction);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("Đề xuất khai báo", () => {
  it("hiện thiếu thông tin, phương án mâu thuẫn và mở đúng vị trí được chọn", async () => {
    extract.mockResolvedValueOnce(result);
    const review = vi.fn();
    render(<ExtractionPanel caseId="case-1" revision={7} document={document} onSessionExpired={vi.fn()}
      onReviewCandidate={review} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "1, 3" } });
    read();
    await screen.findByText("Có nhiều giá trị mâu thuẫn. Hãy đối chiếu chứng cứ.");
    expect(extract).toHaveBeenCalledWith("case-1", "doc-1", 7, [1, 3], expect.any(AbortSignal));
    expect(within(screen.getByRole("region", { name: "Số tờ bản đồ" })).getByText("Chưa xác định")).toBeTruthy();
    expect(screen.getByText("Số thửa đất: 124")).toBeTruthy();
    expect(screen.getByText("Số thửa đất: 125")).toBeTruthy();
    expect(review).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Xem chứng cứ trang 1" }));
    const previousPreview = screen.getByLabelText("Vị trí đang mở");
    fireEvent.click(screen.getByRole("button", { name: "Xem chứng cứ trang 3" }));
    const currentPreview = screen.getByLabelText("Vị trí đang mở");
    expect(previousPreview.isConnected).toBe(false);
    expect(JSON.parse(currentPreview.textContent ?? "")).toEqual({
      path: "/api/appraisal/cases/case-1/documents/doc-1/content", page: 3, bbox: [.3, .1, .4, .2],
    });
    const option = screen.getByText("125").closest("li");
    if (!option) throw new Error("Thiếu phương án 125");
    fireEvent.click(within(option).getByRole("button", { name: "Chọn để rà soát" }));
    expect(review).toHaveBeenCalledWith({ field: "PARCEL_NUMBER", candidate, revision: 7 });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("báo lỗi trang và timeout OCR với hai thông báo khác nhau", async () => {
    extract.mockRejectedValueOnce(new CoreApiError(504));
    render(<ExtractionPanel caseId="case-1" revision={7} document={document} onSessionExpired={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "4" } });
    read();
    expect(screen.getByRole("alert").textContent).toContain("trang hợp lệ");
    expect(extract).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "1" } });
    read();
    await screen.findByText("Đọc tài liệu mất quá nhiều thời gian. Hãy thử quét riêng vùng bảng.");
    expect(screen.queryByText("Chưa xác định")).toBeNull();
  });

  it("bỏ yêu cầu cũ khi chuyển tài liệu hoặc đổi revision", async () => {
    let release: (result: ExtractionResult) => void = () => {};
    extract.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const sessionExpired = vi.fn();
    const { rerender } = render(<ExtractionPanel caseId="case-1" revision={7} document={document}
      onSessionExpired={sessionExpired} />);
    read();
    expect(screen.getByRole("status").textContent).toContain("Đang đọc");
    const signal = extract.mock.calls[0][4];
    rerender(<ExtractionPanel caseId="case-1" revision={8} document={{ ...document, id: "doc-2" }}
      onSessionExpired={sessionExpired} />);
    expect(signal?.aborted).toBe(true);
    release(result);
    await Promise.resolve();
    expect(screen.queryByText("125")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

const createSession = vi.mocked(createWorkingSession);
const upload = vi.mocked(uploadWorkingPdf);
const readBatch = vi.mocked(extractWorkingBatch);
const readRegion = vi.mocked(extractWorkingRegion);

function workingDocument(name = "coordinates.pdf", mediaType = "application/pdf"): WorkingPdf {
  return { id: "coordinate-document", name, mediaType, pageCount: mediaType === "application/pdf" ? 3 : 1,
    completedPages: 0, batches: [] };
}

function workingSession(documents: WorkingPdf[] = [], id = "working-session", revision = 1): WorkingSession {
  return { id, revision, expiresAt: "2099-01-01T00:00:00Z", documents };
}

function coordinateTable(): WorkingPdfBatch["coordinateTables"][number] {
  return { page: 2, points: [["100.120", "200.50"], ["110.20", "200.50"], ["100.120", "210.75"]],
    crsText: null, expectedPointCount: 3, evidence: { method: "OCR", excerpt: "STT X Y",
      locatorType: "PDF_REGION", locator: { v: 1, page: 2, bbox: [.1, .2, .8, .9] } } };
}

function WorkingScan({ initial = null, reviews = [], onSessionChange = vi.fn(), onCoordinates = vi.fn(), onCoordinateFile = vi.fn() }: {
  initial?: WorkingSession | null; reviews?: WorkingReview[];
  onSessionChange?: (session: WorkingSession) => void;
  onCoordinateFile?: () => void;
  onCoordinates?: (table: WorkingPdfBatch["coordinateTables"][number], review: WorkingReview) => void;
}) {
  const [session, setSession] = useState(initial);
  const picker = createRef<HTMLInputElement>();
  return <>
    <output aria-label="Phiên quét đang giữ">{JSON.stringify(session)}</output>
    <WorkingPdfPanel session={session} coordinatePicker={picker} onSession={next => {
      setSession(next); onSessionChange(next);
    }} current={{}} reviews={reviews} onReview={vi.fn()} onCoordinates={onCoordinates} onCoordinateFile={onCoordinateFile}
      onSessionExpired={vi.fn()} disabled={false} onBusy={vi.fn()} />
  </>;
}

function chooseCoordinateFile(file: File) {
  fireEvent.change(screen.getByLabelText("Tệp trích lục PDF hoặc ảnh"), { target: { files: [file] } });
}

describe("Quét bảng tọa độ trong workspace", () => {
  it("keeps the OCR timeout and scans a chosen PDF region before all pages finish", async () => {
    const pdf = workingDocument();
    const created = workingSession();
    const uploaded = workingSession([pdf], created.id, 2);
    createSession.mockResolvedValueOnce(created);
    upload.mockResolvedValueOnce({ session: uploaded, documentId: pdf.id, duplicate: false });
    readBatch.mockRejectedValueOnce(new CoreApiError(504));
    const table = coordinateTable();
    const batch: WorkingPdfBatch = { documentId: pdf.id, revision: 2, pageCount: 3, fields: [], coordinateTables: [table] };
    const regionResult = workingSession([{ ...pdf, batches: [batch] }], created.id, 3);
    readRegion.mockResolvedValueOnce(regionResult);
    const onCoordinates = vi.fn();
    render(<WorkingScan onCoordinates={onCoordinates} />);
    const selectedFile = new File(["local PDF fixture"], pdf.name, { type: "application/pdf" });
    chooseCoordinateFile(selectedFile);
    await screen.findByText("Đọc tài liệu mất quá nhiều thời gian. Hãy thử quét riêng vùng bảng.");
    expect(upload).toHaveBeenCalledWith(created, selectedFile, expect.any(AbortSignal), true);
    fireEvent.click(screen.getByRole("button", { name: "Chọn lại vùng quét" }));
    expect(within(screen.getByRole("combobox", { name: "Trang" })).getAllByRole("option")).toHaveLength(3);
    fireEvent.change(screen.getByRole("combobox", { name: "Trang" }), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Khoanh vùng bảng" }));
    fireEvent.click(screen.getByRole("button", { name: "Quét vùng này" }));
    await screen.findByText("Đã đọc vùng đã chọn. Kiểm tra số điểm trước khi dựng ranh.");
    expect(readRegion).toHaveBeenCalledWith(uploaded, pdf.id, 2, [.1, .2, .8, .9], expect.any(AbortSignal));
    fireEvent.click(screen.getByRole("button", { name: "Kiểm tra bảng tọa độ" }));
    expect(onCoordinates).toHaveBeenCalledWith(table, expect.objectContaining({
      documentId: pdf.id, batch: 0, item: 0, field: "COORDINATES",
    }));
    expect(regionResult.documents[0].completedPages).toBe(0);
  });

  for (const [extension, mediaType] of [["png", "image/png"], ["jpg", "image/jpeg"]]) {
    it("keeps " + extension + " available for region selection after an OCR service error", async () => {
      const image = workingDocument("coordinates." + extension, mediaType);
      const created = workingSession();
      createSession.mockResolvedValueOnce(created);
      upload.mockResolvedValueOnce({ session: workingSession([image], created.id, 2), documentId: image.id, duplicate: false });
      readBatch.mockRejectedValueOnce(new CoreApiError(503));
      render(<WorkingScan />);
      chooseCoordinateFile(new File(["local image fixture"], image.name, { type: mediaType }));
      await screen.findByText("Dịch vụ đọc tài liệu chưa sẵn sàng. Anh có thể nhập tọa độ trực tiếp.");
      fireEvent.click(screen.getByRole("button", { name: "Chọn lại vùng quét" }));
      expect(screen.queryByRole("combobox", { name: "Trang" })).toBeNull();
      expect(screen.getByRole("button", { name: "Khoanh vùng bảng" })).toBeTruthy();
      expect(upload.mock.calls[0][3]).toBe(true);
    });
  }

  it("recovers one missing empty session with exactly the file still selected", async () => {
    const previous = workingSession([], "expired-session");
    const fresh = workingSession([], "fresh-session");
    const image = workingDocument("coordinates.png", "image/png");
    upload.mockRejectedValueOnce(new CoreApiError(404));
    createSession.mockResolvedValueOnce(fresh);
    upload.mockResolvedValueOnce({ session: workingSession([image], fresh.id, 2), documentId: image.id, duplicate: false });
    readBatch.mockRejectedValueOnce(new CoreApiError(504));
    render(<WorkingScan initial={previous} />);
    const selectedFile = new File(["local PNG fixture"], image.name, { type: "image/png" });
    chooseCoordinateFile(selectedFile);
    await screen.findByText("Đọc tài liệu mất quá nhiều thời gian. Hãy thử quét riêng vùng bảng.");
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls.map(call => [call[0].id, call[1]])).toEqual([
      ["expired-session", selectedFile], ["fresh-session", selectedFile],
    ]);
  });

  it("does not loop when the replacement session also returns 404", async () => {
    createSession.mockResolvedValueOnce(workingSession([], "replacement"));
    upload.mockRejectedValue(new CoreApiError(404));
    render(<WorkingScan initial={workingSession([], "expired")} />);
    chooseCoordinateFile(new File(["fixture"], "coordinates.png", { type: "image/png" }));
    await screen.findByText("Phiên quét không còn khả dụng. Tài liệu và giá trị đã đối chiếu được giữ nguyên. Hãy mở phiên mới để quét lại.");
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(readBatch).not.toHaveBeenCalled();
  });

  it("preserves earlier documents and confirmed reviews instead of replacing a lost session", async () => {
    const oldDocument = { ...workingDocument("already-reviewed.pdf"), completedPages: 3 };
    const oldSession = workingSession([oldDocument], "old-with-evidence", 9);
    const reviews: WorkingReview[] = [{ documentId: oldDocument.id, batch: 0, item: 0,
      field: "SHEET_NUMBER", value: "51" }];
    upload.mockRejectedValueOnce(new CoreApiError(404));
    const changed = vi.fn();
    const resetCoordinateDraft = vi.fn();
    render(<WorkingScan initial={oldSession} reviews={reviews} onSessionChange={changed} onCoordinateFile={resetCoordinateDraft} />);
    chooseCoordinateFile(new File(["new fixture"], "new.png", { type: "image/png" }));
    await screen.findByText("Phiên quét không còn khả dụng. Tài liệu và giá trị đã đối chiếu được giữ nguyên. Hãy mở phiên mới để quét lại.");
    expect(createSession).not.toHaveBeenCalled();
    expect(resetCoordinateDraft).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0]).toEqual(oldSession);
    expect(JSON.parse(screen.getByLabelText("Phiên quét đang giữ").textContent ?? "null")).toEqual(oldSession);
    expect(reviews).toEqual([{ documentId: oldDocument.id, batch: 0, item: 0, field: "SHEET_NUMBER", value: "51" }]);
  });
});
