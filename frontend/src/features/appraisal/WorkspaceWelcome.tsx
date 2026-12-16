import { useEffect, useState } from "react";
import idleUrl from "../../assets/v14-welcome-idle.mp4";
import greetingUrl from "../../assets/v14-welcome-talk.mp4";
import { AtlasIcon, type AtlasIconName } from "./AtlasIcons";

interface Props {
  onStart: () => void;
  onFind: () => void;
  onClose: () => void;
  onLogout: () => void;
  busy: boolean;
  notice: string;
  intake?: { onPdf: () => void; onManual: () => void; onBack: () => void };
}

export function WorkspaceWelcome({ onStart, onFind, onClose, onLogout, busy, notice, intake }: Props) {
  const title = intake ? "Tiếp nhận hồ sơ" : "Chào chuyên viên.";
  const description = intake ? "Vui lòng lựa chọn hình thức cung cấp thông tin."
    : "Hôm nay anh/chị muốn xử lý hồ sơ mới, tra cứu hồ sơ cũ hay xem bản đồ?";
  const [greeting, setGreeting] = useState(true);
  const [ready, setReady] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState("");
  const choices: { label: string; icon: AtlasIconName; action: () => void }[] = intake
    ? [{ label: "Tải tài liệu PDF", icon: "document", action: intake.onPdf },
      { label: "Nhập thông tin trực tiếp", icon: "parcel", action: intake.onManual },
      { label: "Quay lại", icon: "arrival", action: intake.onBack }]
    : [{ label: "Tiếp nhận hồ sơ mới", icon: "document", action: onStart },
      { label: "Tra cứu hồ sơ đang xử lý", icon: "search", action: onFind },
      { label: "Mở bản đồ địa chính", icon: "layers", action: onClose }];

  useEffect(() => () => window.speechSynthesis?.cancel(), []);

  function readGreeting() {
    const speech = window.speechSynthesis;
    const voice = speech?.getVoices().find(item => item.localService && /^vi[-_]?/i.test(item.lang));
    if (!voice) {
      setVoiceNotice("Máy này chưa có giọng đọc tiếng Việt cục bộ.");
      return;
    }
    setVoiceNotice("");
    speech.cancel();
    const prompt = new SpeechSynthesisUtterance(title + " " + description);
    prompt.voice = voice;
    prompt.lang = "vi-VN";
    speech.speak(prompt);
  }

  return <section className="rebuild-welcome" data-intake={Boolean(intake)} aria-labelledby="rebuild-welcome-title">
    <div className="rebuild-welcome-scene">
      <video key={greeting ? "greeting" : "idle"} className="rebuild-welcome-motion"
        src={greeting ? greetingUrl : idleUrl} autoPlay muted playsInline loop={!greeting} aria-hidden="true"
        data-ready={ready} onPlaying={() => setReady(true)} onError={() => setReady(false)}
        onEnded={() => { setReady(false); setGreeting(false); }} />
      <div className="rebuild-speech">
        <h1 id="rebuild-welcome-title">{title}</h1>
        <p>{description}</p>
        {voiceNotice && <p className="rebuild-voice-notice" role="status">{voiceNotice}</p>}
      </div>
      <button type="button" className="rebuild-voice" aria-label="Đọc lời thoại" onClick={readGreeting}>Đọc lời thoại</button>
      <nav className="rebuild-entry-actions" aria-label="Tác vụ chuyên viên">
        {choices.map(choice => <button type="button" key={choice.label} onClick={choice.action}>
          <AtlasIcon name={choice.icon} /><span>{choice.label}</span>
        </button>)}
      </nav>
      <details className="rebuild-welcome-menu rebuild-welcome-notices">
        <summary aria-label="Thông báo">Thông báo</summary>
        <p>{notice || "Không có thông báo mới."}</p>
      </details>
      <details className="rebuild-welcome-menu rebuild-welcome-account">
        <summary aria-label="Tài khoản">Tài khoản</summary>
        <div><button type="button" disabled={busy} onClick={onLogout}>Đăng xuất</button></div>
      </details>
      <button type="button" className="rebuild-skip" onClick={onClose}>Bỏ qua màn chào ↗</button>
    </div>
  </section>;
}
