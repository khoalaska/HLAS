import { AtlasIcon, type AtlasIconName } from "./AtlasIcons";

export type AtlasTask = "coordinates" | "upload" | "find" | "case" | "documents";

interface Props {
  task: AtlasTask | null;
  onTask: (task: AtlasTask) => void;
  onCases: () => void;
  caseOpen: boolean;
  onCreateCase: () => void;
  panelOpen: boolean;
  showLayerTool: boolean;
  onLayers: () => void;
  dark: boolean;
  onTheme: () => void;
  onArrival: () => void;
  canArrive: boolean;
  canAnalyze: boolean;
  showAnalyze: boolean;
  arrivalLabel: string;
  onAnalyze: () => void;
  canCompare: boolean;
  compareHint?: string;
  compareLabel: string;
  comparing: boolean;
  onCompare: () => void;
}

export function AtlasToolbar({ task, onTask, onCases, caseOpen, onCreateCase, panelOpen, showLayerTool, onLayers, dark, onTheme, onArrival, canArrive,
  arrivalLabel, canAnalyze, showAnalyze, onAnalyze, canCompare, compareHint, compareLabel, comparing, onCompare }: Props) {

  return <>
    <div className="atlas-command-rail">
      <nav className="atlas-command atlas-surface" aria-label="Tác vụ thẩm định chính">
        <button className="atlas-action" data-primary="true" data-atlas-find type="button"
          onClick={() => onTask("find")} aria-label="Tìm thửa" aria-controls="atlas-inspector"
          aria-haspopup="dialog" aria-pressed={task === "find"}>
          <AtlasIcon name="search" /><span>Tìm thửa</span>
        </button>
        <button className="atlas-action" type="button" data-atlas-identify aria-label="Xác định thửa"
          aria-controls="atlas-inspector" aria-haspopup="dialog"
          aria-pressed={task === "coordinates" || task === "upload"} onClick={() => onTask("coordinates")}>
          <AtlasIcon name="coordinates" /><span>Xác định ranh</span>
        </button>
        {showAnalyze && <button className="atlas-action" type="button" aria-label="Giao cắt" disabled={!canAnalyze} onClick={onAnalyze}>
          <AtlasIcon name="parcel" /><span>Giao cắt</span>
        </button>}
        <button className="atlas-action" type="button" aria-label={compareLabel}
          title={compareHint} aria-description={compareHint} aria-pressed={comparing} disabled={!canCompare} onClick={onCompare}>
          <AtlasIcon name="compare" /><span>{compareLabel}</span>
        </button>
      </nav>
    </div>
    <nav className="atlas-dock atlas-surface" aria-label="Công cụ bản đồ">
      <div data-atlas-zoom />
      {canArrive && <DockButton icon="arrival" label={arrivalLabel} onClick={onArrival} />}
      {caseOpen
        ? <DockButton icon="parcel" label="Hồ sơ đang thẩm định" active={task === "case" || task === "upload" || task === "documents"} onClick={() => onTask("case")} />
        : <DockButton icon="parcel" label="Tạo hồ sơ từ kết quả" onClick={onCreateCase} />}
      {showLayerTool && <DockButton icon="layers" label="Nguồn bản đồ" active={panelOpen} onClick={onLayers} />}
      <DockButton icon="cases" label="Danh sách hồ sơ" onClick={onCases} />
      <span className="atlas-dock-divider" aria-hidden="true" />
      <DockButton icon={dark ? "sun" : "moon"} label={dark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
        onClick={onTheme} />
    </nav>
  </>;
}

function DockButton({ icon, label, active, onClick }: {
  icon: AtlasIconName; label: string; active?: boolean; onClick: () => void;
}) {
  return <button className="atlas-tool" type="button" aria-label={label} aria-pressed={active} onClick={onClick}>
    <AtlasIcon name={icon} />
    <span className="atlas-tooltip" aria-hidden="true">{label}</span>
  </button>;
}
