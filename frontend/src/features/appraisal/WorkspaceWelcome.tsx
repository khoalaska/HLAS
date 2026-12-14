import { lazy, Suspense } from "react";
import { AtlasIcon } from "./AtlasIcons";
import type { CharacterAsset } from "./CharacterController";

const WelcomeCharacter = lazy(() => import("./CharacterController"));

interface Props {
  onStart: () => void;
  onFind: () => void;
  onClose: () => void;
  character?: CharacterAsset;
}

export function WorkspaceWelcome({ onStart, onFind, onClose, character }: Props) {
  return <section className="rebuild-welcome" aria-labelledby="rebuild-welcome-title">
    {character && <Suspense fallback={null}><WelcomeCharacter asset={character} state="GREETING" /></Suspense>}
    <div className="intake-welcome-visual" aria-hidden="true" />
    <div className="rebuild-welcome-card">
      <div className="rebuild-welcome-brand"><AtlasIcon name="logo" /> HLAS</div>
      <h1 id="rebuild-welcome-title">Không gian thẩm định địa chính</h1>
      <p>Tiếp nhận hồ sơ, kiểm tra tài liệu nguồn và đối chiếu dữ liệu địa chính Hà An.</p>
      <div className="rebuild-entry-actions">
        <button type="button" className="rebuild-primary" onClick={onStart}>
          <AtlasIcon name="parcel" />Tiếp nhận hồ sơ mới
        </button>
        <button type="button" onClick={onFind}><AtlasIcon name="cases" />Tra cứu hồ sơ đang xử lý</button>
        <button type="button" onClick={onClose}><AtlasIcon name="layers" />Mở bản đồ địa chính</button>
      </div>
    </div>
    <button type="button" className="rebuild-skip" onClick={onClose}>Bỏ qua giới thiệu</button>
  </section>;
}
