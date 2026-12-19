import { describe, expect, it } from "vitest";
import { orderFromHeader, parseCoordinatePoints, parseCoordinateRows } from "./coordinateInput";
import { cadCoordinateOptions } from "./cadPilot";

describe("tọa độ nhập tay và OCR", () => {
  it("đọc CSV, khoảng trắng, tab Excel, dấu phẩy thập phân và CRLF", () => {
    expect(parseCoordinatePoints("15.2,30.4\r\n16,2\t31,4\r\n17,2 32,4\r\n18,2;33,4\r\n\"19,2\",\"34,4\""))
      .toEqual([[15.2, 30.4], [16.2, 31.4], [17.2, 32.4], [18.2, 33.4], [19.2, 34.4]]);
  });

  it("báo số dòng thực và từ chối dấu phẩy nhập nhằng", () => {
    expect(() => parseCoordinateRows("1, 2\n\n3,4,5,6\n6 7", 500)).toThrow("Dòng 3");
    expect(() => parseCoordinateRows("1\t\t2\n3 4\n5 6", 500)).toThrow("Dòng 1");
    expect(() => parseCoordinateRows("1 2\n3 4\n5 6\n7 8", 3)).toThrow("Dòng 4");
  });

  it("nhận ra tọa độ CAD khi cột đầu nằm trong phạm vi Đông và giữ hai lựa chọn khi nhập nhằng", () => {
    const text = "400001,2300001\n400009\t2300001\n400001 2300009";
    const candidates = cadCoordinateOptions(text, [400000, 2300000, 400100, 2300100]);
    expect(candidates.map(item => item.axis)).toEqual(["EAST_NORTH"]);
    expect(cadCoordinateOptions("10 12\n20 12\n10 25", [0, 0, 50, 50])).toHaveLength(2);
    expect(orderFromHeader("STT X (m) Y (m)")).toBe("NORTH_EAST");
    expect(orderFromHeader("Bảng tọa độ chưa nhận diện")).toBeUndefined();
  });

  it("bỏ lại đỉnh đóng ranh khi backend cần danh sách đỉnh không lặp", () => {
    expect(parseCoordinatePoints("1, 2\n3 4\n5 6\n1 2")).toEqual([[1, 2], [3, 4], [5, 6]]);
  });
});
