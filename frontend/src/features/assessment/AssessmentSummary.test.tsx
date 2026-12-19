// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseDetail } from "../appraisal/appraisalApi";
import { EvidenceViewer, type EvidenceSelection } from "../document/EvidenceViewer";
import { AssessmentSummary, type AssessmentSummaryProps } from "./AssessmentSummary";

const caseDetail: CaseDetail = {
  id: "case-1", code: "HS-MAU", title: "Hồ sơ tổng hợp", status: "IN_PROGRESS",
  notes: "Ghi chú tổng hợp", sheetNumber: "3", parcelNumber: "10", revision: 1,
  createdAt: "", updatedAt: "", activeMapVersionId: "version-1997", selectedParcelVersionId: null,
  selectedParcelMapVersionId: null, selectedParcelSheetNumber: null, selectedParcelNumber: null,
  mapAvailability: "PUBLISHED", coordinates: null,
  declarations: {
    LAND_USER: { value: "Tên tổng hợp", sourceRegionId: "region-user", documentId: "doc-1" },
    DECLARED_AREA_M2: { value: "100", sourceRegionId: "region-area", documentId: "doc-1" },
  },
};

function props(): AssessmentSummaryProps {
  return {
    caseDetail,
    onOpenEvidence: vi.fn(),
    onOpenDocumentRegion: vi.fn(),
    historicalSources: { CADASTRAL_1997: {
      caseId: "case-1", correspondence: "CONFIRMED", datasetVersionId: "version-1997",
      parcel: { id: "parcel-1997", parcelNumber: "10", sheetNumber: "3" },
      attributeCodes: { landUser: "FIXTURE_USER" },
      attributes: { computedAreaM2: null, attributes: [{
        id: "attribute-user", code: "FIXTURE_USER", label: "Người sử dụng", unit: null,
        state: "VERIFIED", value: "Tên tổng hợp", assertionType: "DOCUMENT_RECORDED",
        validFrom: null, validTo: null, evidence: [{ id: "link-user", relationType: "SUPPORTS" }],
      }] },
    } },
  };
}

function comparisonRow(label: string) {
  return within(screen.getByRole("table", { name: "Bảng đối chiếu địa chính" }))
    .getByRole("row", { name: new RegExp("^" + label) });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Tổng hợp kết quả thẩm định", () => {
  it("mở đúng vùng khai báo từng trường và chứng cứ GIS đúng sheet, ô", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(Response.json({
      id: "link-user", attributeId: "attribute-user", parcelVersionId: "parcel-1997", datasetVersionId: "version-1997",
      originalName: "Mục kê tổng hợp.xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 10, locatorType: "EXCEL_CELL", locator: { v: 1, sheet: "Mục kê mẫu", range: "C5" },
      relationType: "SUPPORTS", workbookPreviewAvailable: true,
    })).mockResolvedValueOnce(Response.json({
      sheet: "Mục kê mẫu", range: "C5", rows: [{ row: 5, cells: [{ address: "C5", value: "Tên tổng hợp" }] }],
    }));
    const input = props();
    const onSessionExpired = vi.fn();
    function ViewerHarness() {
      const [selection, setSelection] = useState<EvidenceSelection | null>(null);
      return <>
        <AssessmentSummary {...input} onOpenEvidence={setSelection} />
        {selection && <EvidenceViewer selection={selection} onSessionExpired={onSessionExpired} />}
      </>;
    }

    render(<ViewerHarness />);
    expect(fetchMock).not.toHaveBeenCalled();
    const name = within(comparisonRow("Người sử dụng đất"));
    fireEvent.click(within(name.getAllByRole("cell")[0]).getByRole("button", { name: "Tên tổng hợp" }));
    fireEvent.click(within(comparisonRow("Diện tích khai báo")).getByRole("button", { name: /^100/ }));
    expect(input.onOpenDocumentRegion).toHaveBeenNthCalledWith(1, { documentId: "doc-1", regionId: "region-user" });
    expect(input.onOpenDocumentRegion).toHaveBeenNthCalledWith(2, { documentId: "doc-1", regionId: "region-area" });
    fireEvent.click(within(name.getAllByRole("cell")[1]).getByRole("button", { name: "Tên tổng hợp" }));
    const preview = await screen.findByRole("table", { name: "Mục kê mẫu · C5" });
    expect(within(preview).getByText("C5")).toBeTruthy();
    expect(within(preview).getByText("Tên tổng hợp")).toBeTruthy();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/evidence/link-user", "/api/evidence/link-user/preview"]);
  });

  it("hiển thị cả ba nhóm, phân biệt chưa phân tích, thiếu dữ liệu và số 0 thực", () => {
    const input = props();
    const { rerender } = render(<AssessmentSummary {...input} />);
    const planning = within(screen.getByRole("region", { name: "Kết quả quy hoạch" }));
    expect(planning.getAllByText("Chưa phân tích")).toHaveLength(3);
    expect(planning.queryByText("0%")).toBeNull();

    const onOpenMapPosition = vi.fn();
    rerender(<AssessmentSummary {...input} onOpenMapPosition={onOpenMapPosition} planningResults={{
      GENERAL_PLANNING: { status: "INSUFFICIENT_DATA" },
      ZONING_PLANNING: { status: "ANALYZED", items: [{
        id: "zone-1", landUseCode: "MAU", intersectionAreaM2: 0, intersectionPercent: null,
        sourceVersion: { id: "planning-version", label: "Bản tổng hợp 1" },
        evidence: [{ kind: "MAP", position: { datasetVersionId: "planning-version", featureId: "zone-1" } }],
      }] },
    }} />);
    expect(within(planning.getByRole("region", { name: "Quy hoạch chung" })).getByText("Chưa đủ dữ liệu")).toBeTruthy();
    const zoning = within(planning.getByRole("region", { name: "Quy hoạch phân khu" }));
    expect(zoning.getByText("MAU")).toBeTruthy();
    expect(zoning.getByText("0 m²")).toBeTruthy();
    expect(zoning.getByText("Chưa đủ dữ liệu")).toBeTruthy();
    expect(zoning.getByText("Bản tổng hợp 1")).toBeTruthy();
    fireEvent.click(zoning.getByRole("button", { name: "Xem vị trí trên bản đồ" }));
    expect(onOpenMapPosition).toHaveBeenCalledWith({ datasetVersionId: "planning-version", featureId: "zone-1" });
    expect(within(planning.getByRole("region", { name: "Quy hoạch sử dụng đất" })).getByText("Chưa phân tích")).toBeTruthy();
    expect(planning.queryByText("0%")).toBeNull();
  });

  it("mở ô chứng cứ của thửa khảo sát mà không xác nhận liên hệ lịch sử", () => {
    const onOpenSurveyField = vi.fn();
    const field = { code: "REGISTER_LAND_USER", label: "Người sử dụng", value: "Tên tổng hợp",
      unit: null, source: "nguồn", worksheet: "Tờ 51", cell: "F33" };
    render(<AssessmentSummary {...props()} historicalSources={{}} onOpenSurveyField={onOpenSurveyField}
      surveySources={{ CADASTRAL_2014: { id: "vector", sheet: "51", parcel: "27", fields: [field] } }} />);
    const row = within(comparisonRow("Người sử dụng đất"));
    expect(row.getByText("Cần xác minh")).toBeTruthy();
    expect(row.queryByText("Khớp", { exact: true })).toBeNull();
    fireEvent.click(within(row.getAllByRole("cell")[2]).getByRole("button", { name: "Tên tổng hợp" }));
    expect(onOpenSurveyField).toHaveBeenCalledWith(field);
  });

  it("cập nhật kết quả và nhóm cần rà soát khi dữ liệu hồ sơ thay đổi", () => {
    const input = props();
    const { rerender } = render(<AssessmentSummary {...input} />);
    const nameRow = within(comparisonRow("Người sử dụng đất"));
    expect(nameRow.getByText("Khớp", { exact: true })).toBeTruthy();
    expect(screen.getByText("Ghi chú tổng hợp")).toBeTruthy();

    rerender(<AssessmentSummary {...input} caseDetail={{ ...caseDetail, revision: 2, declarations: {
      ...caseDetail.declarations,
      LAND_USER: { value: "Tên đã sửa", sourceRegionId: null, documentId: null },
    } }} />);
    expect(nameRow.getByText("Sai lệch", { exact: true })).toBeTruthy();
    expect(nameRow.queryByText("Khớp", { exact: true })).toBeNull();
    expect(nameRow.queryByRole("button", { name: "Tên đã sửa" })).toBeNull();
    expect(screen.getByText("Người sử dụng đất · Năm 1997")).toBeTruthy();
  });
});
