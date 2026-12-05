// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseDetail } from "../appraisal/appraisalApi";
import { ExtractionReviewPanel, type ExtractionReviewPanelProps } from "./ExtractionReviewPanel";
import { validateReviewValue } from "./extractionReview";

const caseDetail: CaseDetail = {
  id: "case-1", code: "HS-MAU", title: "Hồ sơ tổng hợp", notes: null, status: "DRAFT",
  sheetNumber: null, parcelNumber: null, revision: 7, createdAt: "", updatedAt: "",
  activeMapVersionId: null, selectedParcelVersionId: null, selectedParcelMapVersionId: null,
  selectedParcelSheetNumber: null, selectedParcelNumber: null, mapAvailability: null, coordinates: null,
};

function props(): ExtractionReviewPanelProps {
  return {
    caseDetail,
    document: {
      id: "doc-1", originalName: "Mẫu.pdf", mediaType: "application/pdf", sizeBytes: 1024,
      documentType: "Mẫu", provider: "Kiểm thử", pageCount: 2, createdAt: "",
    },
    selection: { caseId: caseDetail.id, revision: 7, field: "DECLARED_AREA_M2", candidate: {
      documentId: "doc-1", page: 2, originalValue: "120,50 m²", normalizedValue: "120.5",
      evidence: { method: "OCR", excerpt: "Diện tích: 120,50 m²", locatorType: "PDF_REGION",
        locator: { v: 1, page: 2, bbox: [.1, .2, .4, .5] } },
    } },
    onSessionExpired: vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn(),
  };
}

function edit(value: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Giá trị xác nhận" }), { target: { value } });
}

function confirm() {
  fireEvent.click(screen.getByRole("button", { name: /^Xác nhận$/u }));
}

afterEach(cleanup);

describe("Rà soát đề xuất trích xuất", () => {
  it("hiển thị giá trị và chứng cứ, chỉ trả đề xuất sau khi chuyên viên xác nhận", () => {
    const input = props();
    render(<ExtractionReviewPanel {...input} />);
    expect(screen.getByText("120,50 m²")).toBeTruthy();
    expect(screen.getByText("120.5")).toBeTruthy();
    expect(screen.getByText("Chưa khai báo")).toBeTruthy();
    expect(screen.getByText("Diện tích: 120,50 m²")).toBeTruthy();
    expect(screen.getByText(/Trang 2 · vùng đánh dấu/)).toBeTruthy();
    expect(input.onConfirm).not.toHaveBeenCalled();
    confirm();
    expect(input.onConfirm).toHaveBeenCalledExactlyOnceWith({
      caseId: "case-1", revision: 7, field: "DECLARED_AREA_M2", documentId: "doc-1",
      originalValue: "120,50 m²", confirmedValue: "120.5", evidence: input.selection.candidate.evidence,
      edited: false, evidenceRequiresReview: false,
    });
  });

  it("chuẩn hóa giá trị sửa và giữ nguyên chứng cứ nguồn để rà soát lại", () => {
    const input = props();
    render(<ExtractionReviewPanel {...input} />);
    edit("0030,250");
    confirm();
    expect(input.onConfirm).toHaveBeenCalledWith(expect.objectContaining({
      originalValue: "120,50 m²", confirmedValue: "30.25", evidence: input.selection.candidate.evidence,
      edited: true, evidenceRequiresReview: true,
    }));
    expect(screen.getByText("Giá trị đã chỉnh sửa. Cần rà soát lại chứng cứ trước khi lưu.")).toBeTruthy();
  });

  it("gọi hủy khi chuyên viên từ chối và không trả dữ liệu xác nhận", () => {
    const input = props();
    render(<ExtractionReviewPanel {...input} />);
    edit("50");
    fireEvent.click(screen.getByRole("button", { name: "Từ chối đề xuất" }));
    expect(input.onCancel).toHaveBeenCalledTimes(1);
    expect(input.onConfirm).not.toHaveBeenCalled();
  });

  it("chặn giá trị sai định dạng và áp dụng giới hạn theo năm trường CORE-03", () => {
    const input = props();
    render(<ExtractionReviewPanel {...input} />);
    edit("0,00");
    confirm();
    expect(screen.getByRole("alert").textContent).toContain("lớn hơn 0");
    expect(input.onConfirm).not.toHaveBeenCalled();
    expect(validateReviewValue("SHEET_NUMBER", " 08 ")).toEqual({ value: "08" });
    expect(validateReviewValue("PARCEL_NUMBER", "9".repeat(31))).toHaveProperty("error");
    expect(validateReviewValue("LAND_USER", "x".repeat(256))).toHaveProperty("error");
    expect(validateReviewValue("LAND_TYPE", "A\0B")).toHaveProperty("error");
    expect(validateReviewValue("DECLARED_AREA_M2", "1e2")).toHaveProperty("error");
  });

  it("yêu cầu xác nhận thay thế giá trị có sẵn và bỏ xác nhận nếu lại chỉnh sửa", () => {
    const input = props();
    input.caseDetail = { ...caseDetail, declarations: {
      DECLARED_AREA_M2: { value: "110", sourceRegionId: "region-1", documentId: "doc-1" },
    } };
    render(<ExtractionReviewPanel {...input} />);
    expect(screen.getByText("110")).toBeTruthy();
    confirm();
    expect(screen.getByRole("alert").textContent).toContain("xác nhận thay thế");
    expect(input.onConfirm).not.toHaveBeenCalled();
    const replacement = screen.getByRole("checkbox");
    fireEvent.click(replacement);
    edit("125");
    expect((replacement as HTMLInputElement).checked).toBe(false);
    fireEvent.click(replacement);
    confirm();
    expect(input.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ confirmedValue: "125" }));
  });

  it("đặt lại bản sửa khi đổi ứng viên và chặn ngữ cảnh cũ", () => {
    const input = props();
    const { rerender } = render(<ExtractionReviewPanel {...input} />);
    edit("999");
    const next = { ...input.selection, candidate: {
      ...input.selection.candidate, originalValue: "130 m²", normalizedValue: "130",
    } };
    rerender(<ExtractionReviewPanel {...input} selection={next} />);
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("130");
    for (const stale of [
      { caseDetail: { ...caseDetail, id: "case-2" } },
      { caseDetail: { ...caseDetail, revision: 8 } },
      { document: { ...input.document, id: "doc-2" } },
    ]) {
      rerender(<ExtractionReviewPanel {...input} {...stale} selection={next} />);
      expect(screen.getByRole("status").textContent).toContain("Đề xuất đã cũ");
      expect(screen.queryByRole("textbox")).toBeNull();
    }
    expect(input.onConfirm).not.toHaveBeenCalled();
  });
});
