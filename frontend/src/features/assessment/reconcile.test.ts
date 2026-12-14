import { describe, expect, it } from "vitest";
import type { CaseDetail } from "../appraisal/appraisalApi";
import type { ParcelAttribute } from "../gis/mapApi";
import { reconcile, type HistoricalSource, type ReconciliationInput } from "./reconcile";

const caseDetail: CaseDetail = {
  id: "case-1", code: "HS-MAU", title: "Hồ sơ tổng hợp", status: "IN_PROGRESS",
  notes: null, sheetNumber: "08", parcelNumber: "125", revision: 1, createdAt: "", updatedAt: "",
  activeMapVersionId: "version-2014", selectedParcelVersionId: "parcel-2014",
  selectedParcelMapVersionId: "version-2014", selectedParcelSheetNumber: "08",
  selectedParcelNumber: "125", mapAvailability: "PUBLISHED", coordinates: null,
  declarations: {
    LAND_USER: { value: "  NGUYỄN   VĂN AN ", documentId: null, sourceRegionId: null },
    LAND_TYPE: { value: "ONT", documentId: null, sourceRegionId: null },
    DECLARED_AREA_M2: { value: "100.00", documentId: null, sourceRegionId: null },
  },
};

function attribute(code: string, value: unknown, unit: string | null = null): ParcelAttribute {
  return {
    id: "fixture-" + code, code, label: code, value, unit, state: "VERIFIED",
    assertionType: "DOCUMENT_RECORDED", validFrom: null, validTo: null, evidence: [],
  };
}

function source(overrides: Partial<ParcelAttribute>[] = []): Extract<HistoricalSource, { correspondence: "CONFIRMED" }> {
  const fields = [
    attribute("FIXTURE_USER", "Nguyễn Văn An"),
    attribute("FIXTURE_LAND_CODE", "ONT"),
    attribute("FIXTURE_LEDGER_AREA", 100, "m²"),
  ];
  return {
    caseId: caseDetail.id, correspondence: "CONFIRMED", datasetVersionId: "version-2014",
    parcel: { id: "parcel-2014", sheetNumber: "08", parcelNumber: "125" },
    attributes: { attributes: fields.map((field, index) => ({ ...field, ...overrides[index] })), computedAreaM2: 104 },
    attributeCodes: { landUser: fields[0].code, landType: fields[1].code, ledgerArea: fields[2].code },
  };
}

function compare(source2014 = source(), overrides: Partial<ReconciliationInput> = {}) {
  const input = {
    caseDetail, declaredIdentifierVersionId: "version-2014", declaredLandTypeCodes: new Set(["ONT"]),
    historicalSources: { CADASTRAL_2014: source2014 }, ...overrides,
  };
  return reconcile(input);
}

describe("Đối soát địa chính", () => {
  it("khớp cả năm trường khi định danh đúng phiên bản và tên đã chuẩn hóa", () => {
    expect(compare().rows.map(row => row.comparisons[1].status)).toEqual(Array(5).fill("MATCH"));
  });

  it("phát hiện người sử dụng khác nhau dù tên gần giống", () => {
    expect(compare(source([{ value: "Nguyễn Văn Ân" }])).rows.find(row => row.key === "landUser")?.comparisons[1])
      .toMatchObject({ status: "MISMATCH", value: "Nguyễn Văn Ân" });
  });

  it("so sánh nguyên mã loại đất và yêu cầu xác nhận khi khai báo là văn bản tự do", () => {
    const different = source([{}, { value: "ODT" }]);
    expect(compare(different).rows.find(row => row.key === "landType")?.comparisons[1].status).toBe("MISMATCH");
    expect(compare(different, { declaredLandTypeCodes: undefined }).rows.find(row => row.key === "landType")?.comparisons[1].status)
      .toBe("UNVERIFIED");
  });

  it("tính chênh lệch diện tích sổ mục kê theo m² và theo diện tích khai báo", () => {
    const differentBaseline = { ...caseDetail, declarations: {
      ...caseDetail.declarations, DECLARED_AREA_M2: { value: "125", documentId: null, sourceRegionId: null },
    } };
    const result = compare(source([{}, {}, { value: 75 }]), { caseDetail: differentBaseline });
    expect(result.rows.find(row => row.key === "ledgerArea")?.comparisons[1])
      .toMatchObject({ status: "MISMATCH", difference: { squareMeters: 50, percent: 40 } });
    expect(result.periods[1].geometryArea).toBe(104);
    const zero = { ...caseDetail, declarations: {
      ...caseDetail.declarations, DECLARED_AREA_M2: { value: "0", documentId: null, sourceRegionId: null },
    } };
    const comparison = compare(source(), { caseDetail: zero }).rows.find(row => row.key === "ledgerArea")?.comparisons[1];
    expect(comparison?.status).toBe("MISSING");
    expect(comparison?.difference).toBeUndefined();
  });

  it("báo thiếu khi không có diện tích sổ mục kê hoặc chưa có mã thuộc tính", () => {
    const result = compare(source([{}, {}, { value: null, state: "NO_DATA" }]));
    expect(result.periods[1].geometryArea).toBe(104);
    expect(result.rows.find(row => row.key === "ledgerArea")?.comparisons[1])
      .toMatchObject({ status: "MISSING", value: null });
    expect(compare({ ...source(), attributeCodes: {} }).rows.find(row => row.key === "landUser")?.comparisons[1].status)
      .toBe("MISSING");
  });

  it("giữ trạng thái chưa xác minh kể cả khi API chưa trả giá trị hoặc có nhiều bản ghi", () => {
    const name = compare(source([{ state: "UNVERIFIED", id: null, value: null }]));
    expect(name.rows.find(row => row.key === "landUser")?.comparisons[1].status).toBe("UNVERIFIED");
    const multiple = source();
    multiple.attributes?.attributes.push({ ...attribute("FIXTURE_USER", "Tên tổng hợp"), id: "another-record" });
    expect(compare(multiple).rows.find(row => row.key === "landUser")?.comparisons[1].status).toBe("UNVERIFIED");
    expect(compare(source([{}, {}, { unit: "ha" }])).rows.find(row => row.key === "ledgerArea")?.comparisons[1].status)
      .toBe("UNVERIFIED");
  });

  it("chỉ so sánh thửa tương ứng và giữ định danh riêng theo phiên bản", () => {
    const historical = {
      ...source(), datasetVersionId: "version-1997",
      parcel: { id: "parcel-1997", sheetNumber: "08", parcelNumber: "125" },
    };
    const pending = compare(source(), { historicalSources: {
      CADASTRAL_1997: { caseId: caseDetail.id, correspondence: "UNVERIFIED" },
      CADASTRAL_2014: source(),
    } });
    expect(pending.rows.map(row => row.comparisons[0].status)).toEqual(Array(5).fill("UNVERIFIED"));
    const confirmed = compare(source(), { historicalSources: { CADASTRAL_1997: historical, CADASTRAL_2014: source() } });
    expect(confirmed.rows.map(row => row.comparisons.map(item => item.status))).toEqual([
      ["UNVERIFIED", "MATCH"], ["UNVERIFIED", "MATCH"], ["MATCH", "MATCH"], ["MATCH", "MATCH"], ["MATCH", "MATCH"],
    ]);
    const stale = compare(source(), { historicalSources: { CADASTRAL_1997: { ...historical, caseId: "other-case" } } });
    expect(stale.rows.map(row => row.comparisons[0].status)).toEqual(Array(5).fill("MISSING"));
  });
});
