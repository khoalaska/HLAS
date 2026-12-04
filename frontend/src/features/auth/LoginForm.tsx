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
      <input required name="username" autoComplete="username" aria-label="Tên đăng nhập" placeholder="Tên đăng nhập" />
      <input required name="password" type="password" autoComplete="current-password" aria-label="Mật khẩu" placeholder="Mật khẩu" />
      <button type="submit" disabled={busy}>Đăng nhập</button>
    </form>
  );
}
