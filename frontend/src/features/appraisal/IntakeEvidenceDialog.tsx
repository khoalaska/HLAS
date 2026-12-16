import { useEffect, useRef, useState, type ReactNode } from "react";
import { MediaPreview } from "../document/EvidenceViewer";
import type { Bbox } from "../document/documentApi";

export interface IntakeEvidenceSource {
  path: string;
  name: string;
  page: number;
  bbox: Bbox | null;
  initialZoom?: number;
}

interface ViewerProps {
  source: IntakeEvidenceSource;
  onClose: () => void;
  onSessionExpired: () => void;
}

const tools = {
  previous: <path d="m14 5-7 7 7 7" />, next: <path d="m10 5 7 7-7 7" />,
  minus: <path d="M5 12h14" />, plus: <path d="M5 12h14m-7-7v14" />,
  rotate: <path d="M4 10a8 8 0 1 1 1 7M4 4v6h6" />,
  fit: <><path d="M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4" /><rect x="9" y="8" width="6" height="8" /></>,
  fullscreen: <path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
} satisfies Record<string, ReactNode>;

export function IntakePdfViewer({ source, onClose, onSessionExpired }: ViewerProps) {
  const viewer = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(source.page);
  const [pageCount, setPageCount] = useState(0);
  const [zoom, setZoom] = useState(source.initialZoom ?? 1);
  const [rotation, setRotation] = useState(0);
  const [notice, setNotice] = useState("");

  useEffect(() => { setPage(source.page); }, [source]);
  useEffect(() => { setPageCount(0); }, [source.path]);

  function tool(icon: keyof typeof tools, label: string, action: () => void, disabled = false, className?: string) {
    return <button type="button" aria-label={label} title={label} onClick={action} disabled={disabled} className={className}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{tools[icon]}</svg>
    </button>;
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === viewer.current) await document.exitFullscreen();
      else await viewer.current?.requestFullscreen();
      setNotice("");
    } catch {
      setNotice("Trình duyệt chưa cho phép mở toàn màn hình.");
    }
  }

  return <div className="intake-pdf-viewer" ref={viewer}>
    <header>
      <h2>{source.name}</h2>
      {tool("close", "Đóng chứng cứ", onClose, false, "intake-pdf-close")}
      <div className="intake-pdf-toolbar" role="group" aria-label="Công cụ PDF">
        {tool("previous", "Trang trước", () => setPage(page - 1), page <= 1)}
        <output aria-label="Số trang">{page} / {pageCount || "…"}</output>
        {tool("next", "Trang sau", () => setPage(page + 1), page >= pageCount)}
        {tool("minus", "Thu nhỏ", () => setZoom(Math.max(.5, zoom - .2)), zoom <= .5)}
        <output aria-label="Tỷ lệ zoom">{Math.round(zoom * 100)}%</output>
        {tool("plus", "Phóng to", () => setZoom(Math.min(3, zoom + .2)), zoom >= 3)}
        {tool("rotate", "Xoay trang", () => setRotation((rotation + 90) % 360))}
        {tool("fit", "Vừa trang", () => setZoom(1))}
        {tool("fullscreen", "Toàn màn hình", () => void toggleFullscreen())}
      </div>
      {notice && <p role="status">{notice}</p>}
      {!source.bbox && <p className="intake-pdf-page-only">Chứng cứ cấp trang</p>}
    </header>
    <div className="intake-pdf-viewport atlas-evidence-scroll">
      <MediaPreview key={source.path} path={source.path} mediaType="application/pdf" sizeBytes={0}
        page={page} bbox={page === source.page ? source.bbox : null} rotation={rotation} cacheRenderedPages
        fit="page" zoom={zoom} onPageCount={setPageCount} onSessionExpired={onSessionExpired} />
    </div>
  </div>;
}

export function IntakeEvidenceDialog({ source, open, onClose, onSessionExpired }: ViewerProps & { open: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);

  return <dialog ref={dialog} className="intake-evidence" aria-label="Chứng cứ PDF"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    {open && <IntakePdfViewer source={source} onClose={onClose} onSessionExpired={onSessionExpired} />}
  </dialog>;
}
