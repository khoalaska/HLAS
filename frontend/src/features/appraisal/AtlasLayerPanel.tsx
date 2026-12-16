import type { ReactNode } from "react";
import { cadastralPaint } from "../gis/CadPilotMap";
import type { CadastralSymbol, MapGroup, MapVersion } from "../gis/mapApi";

const groups = [
  { code: "CADASTRAL_1997", label: "Địa chính 1997", short: "97" },
  { code: "CADASTRAL_2014", label: "Địa chính 2014", short: "14" },
  { code: "GENERAL_PLANNING", label: "Quy hoạch chung", short: "QC" },
  { code: "ZONING_PLANNING", label: "Quy hoạch phân khu", short: "PK" },
  { code: "LAND_USE_PLANNING", label: "Quy hoạch sử dụng đất", short: "SD" },
] as const;

export function AtlasSourceGlyph({ code }: { code: string }) {
  const lines: Record<string, string> = {
    CADASTRAL_1997: "M3 4h18v16H3zM3 12h18M10 4v8M15 12v8",
    CADASTRAL_2014: "M3 4h18v16H3zM3 10h18M3 15h18M9 4v16M15 4v16",
    GENERAL_PLANNING: "M3 17V7l8-4 10 4v10l-10 4zM3 7l8 4 10-4M11 11v10",
    ZONING_PLANNING: "M3 4h18v16H3zM3 13l9-2 3-7M12 11l4 9",
    LAND_USE_PLANNING: "M3 4h18v16H3zM3 17l6-7 4 3 4-6 4 4",
  };
  return <svg width="23" height="23" viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d={lines[code]} />
  </svg>;
}

interface Props {
  catalogue: MapGroup[];
  current: MapGroup | null;
  version: MapVersion | null;
  open: boolean;
  disabled: boolean;
  onBrowse: (group: MapGroup, versionId: string | null) => void;
  children: ReactNode;
  libraryControls?: ReactNode;
  compactControls?: ReactNode;
  symbols?: Record<string, CadastralSymbol>;
  hiddenContext: string[];
  onToggleContext: (kind: string) => void;
}

export function AtlasLayerPanel({
  catalogue, current, version, open, disabled, onBrowse, children, libraryControls, compactControls, symbols, hiddenContext, onToggleContext,
}: Props) {
  const sourceButtons = compactControls ?? groups.map(item => {
    const source = catalogue.find(entry => entry.code === item.code);
    return <button type="button" className="atlas-compact-map" key={item.code}
      aria-pressed={current?.code === item.code} disabled={!source || disabled}
      onClick={() => {
        if (source) onBrowse(source, current?.code === source.code ? version?.id ?? null : source.defaultVersionId);
      }}>
      <AtlasSourceGlyph code={item.code} /><span>{item.label}</span>
    </button>;
  });
  return <section className="atlas-layers atlas-surface" aria-label="Bản đồ nguồn" data-open={open}
    hidden={!open && !compactControls && catalogue.length === 0}>
      {!open && <nav className="atlas-compact-maps" aria-label="Chọn nguồn bản đồ">{sourceButtons}</nav>}
      <div className="atlas-layer-motion" data-open={open}>
        <div id="atlas-layer-content" className="atlas-layer-content" inert={!open} aria-hidden={!open}>
          {libraryControls ? <div className="cad-pilot-controls">{libraryControls}</div> : <>
          {groups.map(item => {
            const source = catalogue.find(group => group.code === item.code);
            const chosen = current?.code === item.code;
            const picked = chosen ? version : source?.publishedVersions.find(entry => entry.id === source.defaultVersionId);
            const preview = picked?.sourceRasters.find(raster =>
              raster.contentUrl.startsWith("/api/map-versions/" + encodeURIComponent(picked.id) + "/rasters/"));
            return <button key={item.code} className="atlas-source" type="button" aria-pressed={chosen}
              disabled={!source || disabled} onClick={() => { if (source) onBrowse(source, current?.code === source.code ? version?.id ?? null : source.defaultVersionId); }}>
              <span className="atlas-source-mark" data-ready={chosen && Boolean(picked)} aria-hidden="true">{chosen && picked ? "✓" : ""}</span>
              <span className="atlas-source-thumb" aria-hidden="true">
                {preview ? <img src={preview.contentUrl} alt="" loading="lazy" /> : item.short}
              </span>
              <span className="atlas-source-name">{item.label}</span>
            </button>;
          })}
          {children}
          </>}
          {symbols && <>
            <label className="atlas-check"><input type="checkbox" checked={!hiddenContext.includes("TECHNICAL")}
              onChange={() => onToggleContext("TECHNICAL")} />Chi tiết kỹ thuật</label>
            <details className="atlas-map-legend">
            <summary>Chú giải địa chính</summary>
            <ul>{Object.entries(symbols).filter(([kind]) =>
              ["PARCEL", "CANDIDATE", "BOUNDARY_REFERENCE", "ROAD", "WATER", "BUILDING", "ADMIN", "SHEET_FRAME", "MARK", "LABEL"].includes(kind))
              .map(([kind, symbol]) => <li key={kind}>
              <svg viewBox="0 0 32 12" width="32" height="12" aria-hidden="true">
                {kind === "PARCEL" || kind === "CANDIDATE" ? <rect x="3" y="1" width="26" height="10" rx="1"
                  className="atlas-legend-parcel" data-reviewed={kind === "PARCEL"} />
                : kind === "MARK" ? <circle cx="16" cy="6" r="3" fill="none" stroke={symbol.stroke} />
                : <path d="M1 6H31" stroke={symbol.stroke} strokeWidth={1.5} strokeDasharray={symbol.dash?.join(" ")} />}
              </svg>
              {["BOUNDARY_REFERENCE", "ROAD", "WATER", "BUILDING", "ADMIN", "SHEET_FRAME", "MARK", "LABEL"].includes(kind)
                ? <label><input type="checkbox" checked={!hiddenContext.includes(kind)}
                    onChange={() => onToggleContext(kind)} /> {symbol.label}</label>
                : symbol.label}
            </li>)}
            {([
              [cadastralPaint.residential, "Đất ở theo nguồn"], [cadastralPaint.agriculture, "Đất nông nghiệp theo nguồn"],
              [cadastralPaint.rice, "Đất trồng lúa theo nguồn"],
              [cadastralPaint.publicUse, "Công trình công cộng theo nguồn"], [cadastralPaint.unknown, "Chưa rõ loại đất"],
            ] as const).map(([color, label]) => <li key={label}>
              <svg viewBox="0 0 32 12" width="32" height="12" aria-hidden="true">
                <rect x="3" y="1" width="26" height="10" fill={color} stroke="#686b65" />
              </svg>{label}
            </li>)}
            <li><svg viewBox="0 0 32 12" width="32" height="12" aria-hidden="true">
              <rect x="3" y="1" width="26" height="10" rx="1" className="atlas-legend-selected" />
            </svg>Đang chọn</li></ul>
          </details></>}
        </div>
      </div>
    </section>;
}
