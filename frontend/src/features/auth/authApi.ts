export type Role = "ADMIN" | "APPRAISAL_SPECIALIST";

export const MIN_PASSWORD_LENGTH = 6;

export interface Session {
  role: Role;
  mustChangePassword: boolean;
}

export class AuthError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

async function request(path: string, options: RequestInit = {}) {
  try {
    return await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...options,
    });
  } catch {
    throw new Error("Không kết nối được dịch vụ tài khoản. Vui lòng thử lại.");
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error("Phản hồi từ dịch vụ tài khoản không hợp lệ.");
  }
}

export async function getSession(): Promise<Session | null> {
  const response = await request("/api/auth/session");
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Dịch vụ xác thực chưa sẵn sàng.");
  const session = await readJson(response);
  if (typeof session !== "object" || session === null
      || !("role" in session) || (session.role !== "ADMIN" && session.role !== "APPRAISAL_SPECIALIST")
      || !("mustChangePassword" in session) || typeof session.mustChangePassword !== "boolean") {
    throw new Error("Không xác nhận được phiên đăng nhập.");
  }
  return { role: session.role, mustChangePassword: session.mustChangePassword };
}

type Action = "login" | "password" | "logout" | "createAccount";

const endpoints: Record<Action, string> = {
  login: "/api/auth/login",
  password: "/api/auth/password",
  logout: "/api/auth/logout",
  createAccount: "/api/admin/accounts",
};

export async function getCsrfToken(signal?: AbortSignal) {
  const csrfResponse = await request("/api/auth/csrf", signal ? { signal } : {});
  if (!csrfResponse.ok) {
    throw new AuthError(csrfResponse.status, "Không thể xác nhận yêu cầu. Vui lòng thử lại.");
  }
  const csrf = await readJson(csrfResponse);
  if (typeof csrf !== "object" || csrf === null || !("token" in csrf)
      || typeof csrf.token !== "string" || !csrf.token.trim()) {
    throw new Error("Không thể xác nhận yêu cầu. Vui lòng thử lại.");
  }
  return csrf.token;
}

export async function submitAuth(action: Action, fields: Record<string, string>) {
  const csrfToken = await getCsrfToken();
  const response = await request(endpoints[action], {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": csrfToken },
    body: JSON.stringify(fields),
  });
  if (response.status === (action === "createAccount" ? 201 : 204)) return;
  let message = "Dịch vụ tài khoản chưa xác nhận thao tác.";
  if (action === "login" && [401, 403].includes(response.status)) {
    message = "Đăng nhập không thành công. Vui lòng kiểm tra thông tin hoặc liên hệ Admin.";
  } else if (response.status === 403) {
    message = "Yêu cầu bị từ chối. Vui lòng kiểm tra quyền hoặc tải lại trang.";
  } else if ([400, 409, 422].includes(response.status)) {
    message = "Thông tin chưa được chấp nhận. Vui lòng kiểm tra lại.";
  } else if (response.status === 429) {
    message = "Có quá nhiều yêu cầu. Vui lòng thử lại sau.";
  }
  throw new AuthError(response.status, message);
}
