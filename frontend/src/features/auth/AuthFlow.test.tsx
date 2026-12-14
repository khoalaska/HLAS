// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../App";
import type { Session } from "./authApi";

vi.mock("../gis/MapCanvas", () => ({
  hasConfiguredBasemap: () => false,
  MapCanvas: () => <div aria-label="Bản đồ thẩm định" />,
}));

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
    if (url === "/api/maps") return Response.json([]);
    if (url === "/api/map-library") return Response.json({ scans: [], sources: [] });
    if (url.startsWith("/api/appraisal/cases?")) return Response.json({ items: [], nextCursor: null });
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
    const intro = await screen.findByRole("region", { name: "Khởi động HLAS" });
    fireEvent.click(within(intro).getByRole("button", { name: "Bỏ qua giới thiệu" }));
    await screen.findByRole("heading", { name: "Không gian thẩm định địa chính" });
    fireEvent.click(screen.getByRole("button", { name: "Mở bản đồ địa chính" }));
    expect(screen.getByRole("navigation", { name: "Tác vụ thẩm định chính" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Tài khoản"));
  }
  await screen.findByRole("button", { name: "Đăng xuất" });
  expect(Boolean(screen.queryByText("Cấp tài khoản"))).toBe(session.role === "ADMIN");
  fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
  await screen.findByLabelText("Tên đăng nhập");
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
