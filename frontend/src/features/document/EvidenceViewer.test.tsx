// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidenceViewer, evidencePageScale, locatorLabel, worksheetContentBox, type EvidenceSelection } from "./EvidenceViewer";
import { bboxIsValid, type Evidence } from "./documentApi";

const fetchMock = vi.fn<typeof fetch>();
const selection: EvidenceSelection = {
  linkId: "evidence-id",
  attributeId: "attribute-id",
  parcelVersionId: "parcel-version-id",
  datasetVersionId: "dataset-version-id",
};
const workbookEvidence: Evidence = {
  id: selection.linkId,
  attributeId: selection.attributeId,
  parcelVersionId: selection.parcelVersionId,
  datasetVersionId: selection.datasetVersionId,
  originalName: "muc-ke-mau.xlsx",
  mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  sizeBytes: 1200,
  locatorType: "EXCEL_CELL",
  locator: { v: 1, sheet: "Mục kê mẫu", range: "B3:C3" },
  relationType: "SUPPORTS",
  workbookPreviewAvailable: true,
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("EvidenceViewer", () => {
  it("tính vừa trang, vừa chiều rộng và render theo tỷ lệ zoom", () => {
    expect(evidencePageScale(800, 600, 600, 300, "page", 1)).toBe(.5);
    expect(evidencePageScale(800, 600, 600, 300, "width", 1)).toBe(.75);
    expect(evidencePageScale(800, 600, 600, 300, "width", 1.5)).toBe(1.125);
    expect(evidencePageScale(0, 600, 600, 300, "page", 1)).toBe(1);
  });
  it("fit bảng tính bỏ phần giấy trắng và giữ toàn bộ bảng", () => {
    const width = 160;
    const height = 160;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    expect(worksheetContentBox(pixels, width, height)).toBeNull();
    for (let y = 22; y < 82; y++) {
      for (let x = 24; x < 124; x++) {
        if (y !== 22 && y !== 81 && x !== 24 && x !== 123) continue;
        const index = (y * width + x) * 4;
        pixels.fill(0, index, index + 3);
      }
    }
    expect(worksheetContentBox(pixels, width, height)).toEqual([.1, .0875, .825, .5625]);
  });

  it("chỉ đọc đúng sheet và dải ô bằng liên kết chứng cứ", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(workbookEvidence)).mockResolvedValueOnce(Response.json({
      sheet: "Mục kê mẫu",
      range: "B3:C3",
      rows: [{ row: 3, cells: [{ address: "B3", value: "tài liệu tổng hợp" }, { address: "C3", value: 12 }] }],
    }));

    render(<EvidenceViewer selection={selection} onSessionExpired={vi.fn()} />);

    const table = await screen.findByRole("table", { name: "Mục kê mẫu · B3:C3" });
    expect(within(table).getByText("B3")).toBeTruthy();
    expect(within(table).getByText("tài liệu tổng hợp")).toBeTruthy();
    expect(within(table).getByText("C3")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Tải tệp gốc" }).getAttribute("href"))
      .toBe("/api/evidence/evidence-id/content");
    expect(fetchMock.mock.calls.map(([url]) => url))
      .toEqual(["/api/evidence/evidence-id", "/api/evidence/evidence-id/preview"]);
  });

  it("từ chối chứng cứ trả về sai phiên bản", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...workbookEvidence, datasetVersionId: "different-version" }));
    render(<EvidenceViewer selection={selection} onSessionExpired={vi.fn()} />);

    await screen.findByText("Liên kết chứng cứ không thuộc thông tin đang xem.");
    expect(screen.queryByRole("link", { name: "Tải tệp gốc" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("hiển thị locator PDF, CAD và nhận vùng bao hợp lệ", () => {
    expect(locatorLabel("PDF_REGION", { v: 1, page: 2, bbox: [0.1, 0.2, 0.4, 0.5] }))
      .toBe("Trang 2 · vùng đánh dấu");
    expect(locatorLabel("CAD_ENTITY", { v: 1, entity_handles: ["A8", "B9"] }))
      .toBe("Mã thực thể A8, B9");
    expect(bboxIsValid([0, 0, 1, 1])).toBe(true);
    expect(bboxIsValid([0.5, 0, 0.5, 1])).toBe(false);
    expect(bboxIsValid([0, 0, 1.1, 1])).toBe(false);
  });
});
