// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../App";
import type { Session } from "./authApi";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const admin: Session = { role: "ADMIN", mustChangePassword: false };
const user: Session = { role: "APPRAISAL_SPECIALIST", mustChangePassword: false };

function server(initial: Session | null, afterLogin = user, postStatus = 204) {
  let session = initial;
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    if (url === "/api/auth/session") {
      return session ? Response.json(session) : new Response(null, { status: 401 });
    }
    if (url === "/api/auth/csrf") return Response.json({ token: "unit-test" });
    if (url === "/api/health") return Response.json({ backend: "UP", database: "UP", postgis: "UP" });
    expect(options.method).toBe("POST");
    expect(new Headers(options.headers).get("X-CSRF-TOKEN")).toBe("unit-test");
    if (postStatus === 204) {
      if (url === "/api/auth/login") session = afterLogin;
      if (url === "/api/auth/password") session = user;
      if (url === "/api/auth/logout") session = null;
    }
    return new Response(null, { status: postStatus });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function login() {
  fireEvent.change(await screen.findByLabelText("Tên đăng nhập"), { target: { value: "demo" } });
  fireEvent.change(screen.getByLabelText("Mật khẩu"), { target: { value: "test-only" } });
  fireEvent.click(screen.getByRole("button", { name: "Đăng nhập" }));
}

it.each([admin, user])("opens the confirmed $role session", async session => {
  server(null, session);
  render(<App />);
  await login();
  if (session.role === "APPRAISAL_SPECIALIST") {
    await screen.findByRole("heading", { name: "Hồ sơ thẩm định" });
    fireEvent.click(screen.getByText("Chuyên viên 01", { selector: "summary" }));
  }
  await screen.findByRole("button", { name: "Đăng xuất" });
  expect(Boolean(screen.queryByText("Cấp tài khoản"))).toBe(session.role === "ADMIN");
  fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
  await screen.findByLabelText("Tên đăng nhập");
});

it("filters by entry date, opens details, and creates a sample case", async () => {
  const api = server(user);
  render(<App />);
  const fromDate = await screen.findByLabelText("Từ ngày");
  const toDate = screen.getByLabelText("Đến ngày");
  expect(screen.getAllByRole("columnheader").map(header => header.textContent))
    .toEqual(["Mã hồ sơ", "Nội dung thẩm định", "Ngày nhập hồ sơ", "Cập nhật", "Thao tác"]);
  fireEvent.change(fromDate, { target: { value: "2026-12-05" } });
  fireEvent.change(toDate, { target: { value: "2026-12-05" } });
  const caseButton = screen.getByRole("button", { name: "Đối chiếu thửa 125, tờ 08" });
  expect(screen.queryByText("Rà soát hồ sơ địa chính")).toBeNull();
  fireEvent.click(caseButton);
  expect(screen.getByRole("region", { name: "Chi tiết hồ sơ mẫu" })).toBeTruthy();
  fireEvent.change(toDate, { target: { value: "2026-12-04" } });
  expect(screen.getByText("Ngày kết thúc phải bằng hoặc sau ngày bắt đầu.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Xóa ngày lọc" }));
  expect(screen.getByText("Rà soát hồ sơ địa chính")).toBeTruthy();
  fireEvent.change(toDate, { target: { value: "2026-11-30" } });
  expect(screen.getByText("Không có hồ sơ trong khoảng ngày đã chọn.")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Tạo hồ sơ" }));
  fireEvent.change(screen.getByLabelText("Nội dung thẩm định"), { target: { value: "Hồ sơ thử" } });
  fireEvent.change(screen.getByLabelText("Số thửa"), { target: { value: "200" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu hồ sơ mẫu" }));
  expect(screen.getByRole("button", { name: "Hồ sơ thử" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Xóa ngày lọc" })).toBeNull();
  expect(api.mock.calls.every(([path]) => path === "/api/auth/session")).toBe(true);
});

it("updates a sample case and deletes it only after confirmation", async () => {
  const api = server(user);
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Sửa HS-2026-008" }));
  const title = screen.getByLabelText("Nội dung thẩm định");
  expect(title).toHaveProperty("value", "Đối chiếu thửa 125, tờ 08");
  fireEvent.change(title, { target: { value: "Hồ sơ đã cập nhật" } });
  fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));
  expect(screen.getByRole("button", { name: "Hồ sơ đã cập nhật" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Xóa HS-2026-008" }));
  fireEvent.click(screen.getByRole("button", { name: "Giữ hồ sơ" }));
  expect(screen.getByRole("button", { name: "Hồ sơ đã cập nhật" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Xóa HS-2026-008" }));
  fireEvent.click(screen.getByRole("button", { name: "Xác nhận xóa" }));
  expect(screen.queryByRole("button", { name: "Hồ sơ đã cập nhật" })).toBeNull();
  expect(api.mock.calls.every(([path]) => path === "/api/auth/session")).toBe(true);
});

it("shows a common login error for rejected credentials", async () => {
  server(null, user, 401);
  render(<App />);
  await login();
  await screen.findByText(/Đăng nhập không thành công/);
  expect(screen.queryByText("Cấp tài khoản")).toBeNull();
});

it("requires matching new passwords before leaving the temporary session", async () => {
  const api = server({ ...admin, mustChangePassword: true });
  render(<App />);
  fireEvent.change(await screen.findByLabelText("Mật khẩu hiện tại"), { target: { value: "temporary" } });
  fireEvent.change(screen.getByLabelText("Mật khẩu mới"), { target: { value: "replacement" } });
  const repeat = screen.getByLabelText("Nhập lại mật khẩu mới");
  fireEvent.input(repeat, { target: { value: "different" } });
  fireEvent.click(screen.getByText("Lưu mật khẩu mới"));
  expect(api.mock.calls.some(([path]) => path === "/api/auth/password")).toBe(false);
  expect(screen.queryByText("Cấp tài khoản")).toBeNull();
  fireEvent.input(repeat, { target: { value: "replacement" } });
  fireEvent.click(screen.getByText("Lưu mật khẩu mới"));
  await waitFor(() => expect(screen.queryByText("Đổi mật khẩu tạm")).toBeNull());
});

it.each([
  [201, "Đã tạo tài khoản."],
  [403, "Yêu cầu bị từ chối."],
  [401, "Phiên đã hết hạn."],
] as const)("handles account creation response %s", async (status, message) => {
  const api = server(admin, user, status);
  render(<App />);
  fireEvent.change(await screen.findByLabelText("Họ và tên"), { target: { value: "Test User" } });
  fireEvent.change(screen.getByLabelText("Tên đăng nhập mới"), { target: { value: "testuser" } });
  fireEvent.change(screen.getByLabelText("Mật khẩu tạm"), { target: { value: "temporary" } });
  fireEvent.click(screen.getByText("Tạo tài khoản"));
  await screen.findByText(text => text.startsWith(message));
  expect(api.mock.calls.find(([url]) => url === "/api/admin/accounts")?.[1].body)
    .toBe(JSON.stringify({ displayName: "Test User", username: "testuser", role: user.role, temporaryPassword: "temporary" }));
  if (status === 401) expect(screen.queryByLabelText("Vai trò")).toBeNull();
});

it("keeps the workspace closed when offline", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  render(<App />);
  await screen.findByText(/Không kết nối được dịch vụ/);
  expect(screen.queryByText("Đăng xuất")).toBeNull();
});
