// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreApiError } from "../../coreApi";
import type { CaseDocument } from "../document/documentApi";
import { ExtractionPanel } from "./ExtractionPanel";
import { suggestExtraction, type ExtractionCandidate, type ExtractionResult } from "./extractionApi";

vi.mock("./extractionApi", async importOriginal => ({
  ...await importOriginal<typeof import("./extractionApi")>(),
  suggestExtraction: vi.fn(),
}));

vi.mock("../document/EvidenceViewer", () => ({
  MediaPreview: ({ path, page, bbox }: { path: string; page: number; bbox: number[] | null }) => (
    <output aria-label="Vị trí đang mở">{JSON.stringify({ path, page, bbox })}</output>
  ),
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
    await screen.findByText("Xử lý tài liệu vượt quá thời gian cho phép. Hãy thử với ít trang hơn.");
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
