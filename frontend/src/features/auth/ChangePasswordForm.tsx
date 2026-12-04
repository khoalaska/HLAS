import { MIN_PASSWORD_LENGTH } from "./authApi";

export function ChangePasswordForm({ busy, onSubmit }: Readonly<{
  busy: boolean;
  onSubmit: (fields: Record<string, string>) => Promise<void>;
}>) {
  return (
    <form className="auth-panel" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const currentPassword = fields.get("currentPassword");
      const newPassword = fields.get("newPassword");
      const confirmation = form.elements.namedItem("confirmation");
      if (typeof currentPassword !== "string" || typeof newPassword !== "string"
          || !(confirmation instanceof HTMLInputElement)) {
        return;
      }

      if (newPassword !== confirmation.value) {
        confirmation.setCustomValidity("Hai mật khẩu mới chưa khớp.");
        confirmation.reportValidity();
        return;
      }
      await onSubmit({ currentPassword, newPassword });
      form.reset();
    }}>
      <h2>Đổi mật khẩu tạm</h2>
      <label>Mật khẩu hiện tại<input required type="password" name="currentPassword" autoComplete="current-password" /></label>
      <label>Mật khẩu mới<input required type="password" name="newPassword"
        autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} aria-describedby="new-password-hint"
        onInput={event => {
          const confirmation = event.currentTarget.form?.elements.namedItem("confirmation");
          if (confirmation instanceof HTMLInputElement) {
            confirmation.setCustomValidity("");
          }
        }} /></label>
      <small id="new-password-hint">Ít nhất {MIN_PASSWORD_LENGTH} ký tự</small>
      <label>Nhập lại mật khẩu mới<input required type="password" name="confirmation" autoComplete="new-password"
        onInput={event => event.currentTarget.setCustomValidity("")} /></label>
      <button type="submit" disabled={busy}>Lưu mật khẩu mới</button>
    </form>
  );
}
