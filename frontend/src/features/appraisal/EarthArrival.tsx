import { useEffect, useEffectEvent, useState } from "react";
import posterUrl from "../../assets/earth-blue-marble.webp";
import globeUrl from "../../assets/v14-earth.mp4";
import { AtlasIcon } from "./AtlasIcons";

export function EarthArrival({ onDone }: { onDone: () => void }) {
  const finish = useEffectEvent(onDone);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    const timeout = window.setTimeout(finish, 3700);
    return () => window.clearTimeout(timeout);
  }, []);

  return <section className="earth-arrival" aria-label="Khởi động HLAS">
    <div className="earth-arrival-art" data-playing={playing}>
      <img src={posterUrl} alt="" />
      <video src={globeUrl} autoPlay muted playsInline aria-hidden="true"
        onPlaying={() => setPlaying(true)} onEnded={onDone} />
    </div>
    <div className="earth-arrival-brand"><AtlasIcon name="logo" /><strong>HLAS</strong>
      <small>Hệ thống hỗ trợ thẩm định hồ sơ đất đai</small>
    </div>
    <div className="earth-arrival-copy">
      <h1>Địa chính.<br /><em>Qua từng thời kỳ.</em></h1>
      <p>Hà An · Quảng Yên · Quảng Ninh</p>
      <span className="earth-arrival-progress" aria-hidden="true" />
    </div>
    <button type="button" className="earth-arrival-skip" onClick={onDone}>Bỏ qua giới thiệu</button>
    <small>Ảnh bề mặt: NASA Earth Observatory · Blue Marble, 2004</small>
  </section>;
}
