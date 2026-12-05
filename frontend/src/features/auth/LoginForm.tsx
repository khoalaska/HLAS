export function LoginForm({ busy, onSubmit }: Readonly<{
  busy: boolean;
  onSubmit: (fields: Record<string, string>) => Promise<void>;
}>) {
  return (
    <form className="auth-panel" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const username = fields.get("username");
      const password = fields.get("password");
      const passwordInput = form.elements.namedItem("password");
      if (typeof username !== "string" || typeof password !== "string") {
        return;
      }

      await onSubmit({ username: username.trim(), password });
      if (passwordInput instanceof HTMLInputElement) {
        passwordInput.value = "";
      }
    }}>
      <div className="login-field">
        <svg className="login-field-icon" width="18" height="18" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
          <circle cx="12" cy="7" r="3.5" />
          <path d="M5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2" />
        </svg>
        <input required name="username" autoComplete="username" aria-label="Tên đăng nhập" placeholder="Tên đăng nhập" />
      </div>
      <div className="login-field">
        <svg className="login-field-icon" width="18" height="18" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
          <rect x="5" y="10" width="14" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
        </svg>
        <input required name="password" type="password" autoComplete="current-password" aria-label="Mật khẩu" placeholder="Mật khẩu" />
      </div>
      <button type="submit" disabled={busy}>Đăng nhập</button>
    </form>
  );
}
