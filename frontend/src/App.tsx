import "@fontsource/be-vietnam-pro/400.css";
import "@fontsource/be-vietnam-pro/600.css";
import "@fontsource/be-vietnam-pro/700.css";
import { HealthStatus } from "./features/health/HealthStatus";
import { AppraisalWorkspace } from "./features/appraisal/AppraisalWorkspace";
import { useCallback, useEffect, useRef, useState } from "react";
import { AuthError, getSession, submitAuth, type Session } from "./features/auth/authApi";
import { ChangePasswordForm } from "./features/auth/ChangePasswordForm";
import { CreateAccountForm } from "./features/auth/CreateAccountForm";
import { LoginForm } from "./features/auth/LoginForm";
import { AtlasIcon } from "./features/appraisal/AtlasIcons";
import "./features/auth/auth.css";

export default function App() {
  const previewEnabled = import.meta.env.MODE === "local-preview" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  if (previewEnabled && new URLSearchParams(window.location.search).get("preview") === "account") {
    return <AccountPreview />;
  }
  return <Workspace previewEnabled={previewEnabled} />;
}

function AccountPreview() {
  const [submitted, setSubmitted] = useState(false);
  return (
    <main className="app-shell">
      <h1>HLAS</h1>
      <p>Bản xem trước với dữ liệu mẫu. Thao tác chỉ diễn ra trên giao diện.</p>
      <CreateAccountForm busy={false} sample onSubmit={async () => {
        setSubmitted(true);
        return true;
      }} />
      {submitted && <p role="status">Đã thử thao tác cấp tài khoản. Không có tài khoản thật nào được tạo.</p>}
      <a href="./">Quay lại đăng nhập</a>
    </main>
  );
}

function Workspace({ previewEnabled }: { previewEnabled: boolean }) {
  const [session, setSession] = useState<Session | null>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const submitting = useRef(false);
  const expireSession = useCallback(() => {
    revision.current++;
    setSession(null);
    setNotice("Phiên đã hết hạn. Vui lòng đăng nhập lại.");
  }, []);

  useEffect(() => {
    let active = true;
    async function refresh() {
      if (submitting.current) return;
      const version = ++revision.current;
      try {
        const verified = await getSession();
        if (!active || version !== revision.current) return;
        setSession(previous => previous?.role === verified?.role &&
          previous?.mustChangePassword === verified?.mustChangePassword && previous !== undefined
          ? previous : verified);
        if (session && !verified) setNotice("Phiên đã hết hạn. Vui lòng đăng nhập lại.");
      } catch (error) {
        if (!active || version !== revision.current) return;
        setSession(null);
        setNotice(error instanceof Error ? error.message : "Không xác nhận được phiên.");
      }
    }
    if (session === undefined) void refresh();
    if (!session) return () => { active = false; };
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 60000);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [session]);

  async function submit(action: Parameters<typeof submitAuth>[0], fields: Record<string, string>) {
    if (submitting.current) return false;
    submitting.current = true;
    revision.current++;
    setBusy(true);
    setNotice("");
    try {
      await submitAuth(action, fields);
      if (action === "logout") {
        setSession(null);
      } else if (action === "createAccount") {
        setNotice("Đã tạo tài khoản.");
      } else {
        setSession(null);
        const verified = await getSession();
        setSession(verified);
        if (!verified) setNotice("Vui lòng đăng nhập lại để xác nhận phiên.");
      }
      return true;
    } catch (error) {
      if (action !== "login" && error instanceof AuthError && error.status === 401) {
        setSession(null);
        setNotice("Phiên đã hết hạn. Vui lòng đăng nhập lại.");
      } else {
        setNotice(error instanceof Error ? error.message : "Không thực hiện được yêu cầu.");
      }
      return false;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (!session) {
    return (
      <main className="login-layout">
        <div className="login-slides" aria-hidden="true">
          <span className="login-riverside" />
          <span className="login-survey-map" />
        </div>
        <section className="login-card" aria-labelledby="login-title">
          <div className="rebuild-login-mark" aria-hidden="true"><AtlasIcon name="logo" /></div>
          <header className="login-heading">
            <p className="login-agency">HLAS</p>
            <h1 id="login-title">Hệ thống hỗ trợ thẩm định địa chính</h1>
          </header>
          <div className="login-content">
            {session === undefined
              ? <p role="status">Đang kiểm tra phiên…</p>
              : <LoginForm busy={busy} onSubmit={async fields => { await submit("login", fields); }} />}
            {notice && <p className="auth-notice" role="status">{notice}</p>}
            {previewEnabled && <a href="?preview=account">Xem mẫu cấp tài khoản</a>}
          </div>
        </section>
      </main>
    );
  }

  if (session.role === "APPRAISAL_SPECIALIST" && !session.mustChangePassword) {
    return <AppraisalWorkspace busy={busy} notice={notice} showWelcome
      onLogout={() => void submit("logout", {})} onSessionExpired={expireSession} />;
  }

  return (
    <main className="app-shell">
      <h1>HLAS</h1>
      {notice && <p className="auth-notice" role="status">{notice}</p>}
        <button className="session-button" disabled={busy} onClick={() => void submit("logout", {})}>Đăng xuất</button>
        {session.mustChangePassword
          ? <ChangePasswordForm busy={busy} onSubmit={async fields => { await submit("password", fields); }} />
          : <>
              {session.role === "ADMIN" &&
                <CreateAccountForm busy={busy} onSubmit={fields => submit("createAccount", fields)} />}
              <HealthStatus />
            </>}
    </main>
  );
}
