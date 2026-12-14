import { AtlasIcon, type AtlasIconName } from "./AtlasIcons";

export type AtlasTask = "coordinates" | "upload" | "find" | "case" | "documents";

interface Props {
  task: AtlasTask | null;
  onTask: (task: AtlasTask) => void;
  onCases: () => void;
  caseOpen: boolean;
  onCreateCase: () => void;
  panelOpen: boolean;
  onLayers: () => void;
  dark: boolean;
  onTheme: () => void;
  onArrival: () => void;
  canArrive: boolean;
  canCompare: boolean;
  comparing: boolean;
  onCompare: () => void;
}

export function AtlasToolbar({ task, onTask, onCases, caseOpen, onCreateCase, panelOpen, onLayers, dark, onTheme, onArrival, canArrive, canCompare, comparing, onCompare }: Props) {
  const commands: { task: AtlasTask; label: string; icon: AtlasIconName }[] = [
    { task: "coordinates", label: "Xác định thửa", icon: "coordinates" },
    { task: "find", label: "Tìm thửa", icon: "search" },
  ];

  return <>
    <div className="atlas-command-rail">
      <nav className="atlas-command atlas-surface" aria-label="Tác vụ thẩm định chính">
        {commands.map(command => (
          <button className="atlas-action" data-primary={command.task === "coordinates"} key={command.task} type="button"
            data-atlas-identify={command.task === "coordinates" ? true : undefined}
            data-atlas-find={command.task === "find" ? true : undefined}
            aria-label={command.label} aria-controls="atlas-inspector"
            aria-haspopup="dialog"
            aria-pressed={task === command.task || command.task === "coordinates" && task === "upload"}
            onClick={() => onTask(command.task)}>
            <AtlasIcon name={command.icon} /><span>{command.label}</span>
          </button>
        ))}
        <button className="atlas-action" type="button" aria-label="Đối chiếu bản gốc"
          aria-pressed={comparing} disabled={!canCompare} onClick={onCompare}>
          <AtlasIcon name="compare" /><span>Đối chiếu bản gốc</span>
        </button>
      </nav>
    </div>
    <nav className="atlas-dock atlas-surface" aria-label="Công cụ bản đồ">
      <div data-atlas-zoom />
      <DockButton icon="arrival" label="Định vị trên bản đồ" onClick={onArrival} disabled={!canArrive} />
      {caseOpen
        ? <DockButton icon="parcel" label="Hồ sơ đang thẩm định" active={task === "case" || task === "upload" || task === "documents"} onClick={() => onTask("case")} />
        : <DockButton icon="parcel" label="Tạo hồ sơ từ kết quả" onClick={onCreateCase} />}
      <DockButton icon="layers" label="Nguồn bản đồ" active={panelOpen} onClick={onLayers} />
      <DockButton icon="cases" label="Danh sách hồ sơ" onClick={onCases} />
      <span className="atlas-dock-divider" aria-hidden="true" />
      <DockButton icon={dark ? "sun" : "moon"} label={dark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
        onClick={onTheme} />
    </nav>
  </>;
}

function DockButton({ icon, label, active, onClick, disabled }: {
  icon: AtlasIconName; label: string; active?: boolean; onClick: () => void; disabled?: boolean;
}) {
  return <button className="atlas-tool" type="button" aria-label={label} aria-pressed={active}
    disabled={disabled} onClick={onClick}>
    <AtlasIcon name={icon} />
    <span className="atlas-tooltip" aria-hidden="true">{label}</span>
  </button>;
}
