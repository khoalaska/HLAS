import { MIN_PASSWORD_LENGTH } from "./authApi";

export function CreateAccountForm({ busy, onSubmit, sample = false }: Readonly<{
  busy: boolean;
  sample?: boolean;
  onSubmit: (fields: Record<string, string>) => Promise<boolean>;
}>) {
  return (
    <form className="auth-panel" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const displayName = fields.get("displayName");
      const username = fields.get("username");
      const role = fields.get("role");
      const temporaryPassword = fields.get("temporaryPassword");
      if (typeof displayName !== "string" || typeof username !== "string"
          || typeof role !== "string" || typeof temporaryPassword !== "string") {
        return;
      }

      const created = await onSubmit({
        displayName: displayName.trim(),
        username: username.trim(),
        role,
        temporaryPassword,
      });
      if (created) form.reset();
    }}>
      <h2>Cấp tài khoản</h2>
      <label>Họ và tên<input required name="displayName" autoComplete="off" defaultValue={sample ? "Chuyên viên mẫu" : ""} /></label>
      <label>Tên đăng nhập mới<input required name="username" autoComplete="off" defaultValue={sample ? "user.demo" : ""} /></label>
      <label>Vai trò<select name="role" defaultValue="APPRAISAL_SPECIALIST">
        <option value="APPRAISAL_SPECIALIST">User</option><option value="ADMIN">Admin</option>
      </select></label>
      <label>Mật khẩu tạm<input required type="password" name="temporaryPassword" autoComplete="new-password"
        minLength={MIN_PASSWORD_LENGTH} aria-describedby="temporary-password-hint"
        defaultValue={sample ? "chi-dung-minh-hoa" : ""} /></label>
      <small id="temporary-password-hint">Ít nhất {MIN_PASSWORD_LENGTH} ký tự</small>
      <button type="submit" disabled={busy}>Tạo tài khoản</button>
    </form>
  );
}
