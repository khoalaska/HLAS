import { AuthError, getCsrfToken } from "./features/auth/authApi";

const errors: Record<number, string> = {
  400: "Thông tin gửi đi chưa hợp lệ.",
  401: "Phiên đã hết hạn. Vui lòng đăng nhập lại.",
  403: "Anh/chị không có quyền thực hiện thao tác này.",
  404: "Không tìm thấy dữ liệu hoặc dữ liệu không còn khả dụng.",
  409: "Dữ liệu đã thay đổi. Hãy tải lại trước khi sửa.",
  413: "Tệp vượt quá giới hạn tải lên.",
  415: "Định dạng tệp chưa được hỗ trợ.",
  422: "Dữ liệu chưa đáp ứng điều kiện nghiệp vụ.",
  503: "Dịch vụ chưa sẵn sàng. Vui lòng thử lại.",
};

export class CoreApiError extends Error {
  constructor(public readonly status: number) {
    super(errors[status] ?? "Không thực hiện được yêu cầu. Vui lòng thử lại.");
  }
}

export function isExpiredSession(error: unknown) {
  return (error instanceof CoreApiError || error instanceof AuthError) && error.status === 401;
}

export function requestError(error: unknown) {
  if (error instanceof CoreApiError || error instanceof AuthError) return error.message;
  return "Không đọc được dữ liệu. Vui lòng thử lại.";
}

export async function requestCore(path: string, options: RequestInit = {}, acceptedStatus?: number) {
  if (!path.startsWith("/api/")) throw new Error("Đường dẫn dịch vụ không hợp lệ.");
  const headers = new Headers(options.headers);
  const timeout = AbortSignal.timeout(60000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  if (options.method && options.method !== "GET") {
    headers.set("X-CSRF-TOKEN", await getCsrfToken(signal));
  }

  const response = await fetch(path, {
    ...options,
    headers,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
  });
  if (!response.ok && response.status !== acceptedStatus) {
    throw new CoreApiError(response.status);
  }
  return response;
}

export function jsonBody(method: "POST" | "PATCH", body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}
