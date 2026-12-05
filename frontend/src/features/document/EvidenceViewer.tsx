import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { isExpiredSession, requestCore, requestError } from "../../coreApi";
import {
  bboxIsValid, evidenceContentPath, readEvidence, readWorkbookPreview,
  type Bbox, type Evidence, type Locator, type LocatorType, type WorkbookPreview,
} from "./documentApi";

const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const relationLabels: Record<string, string> = {
  SUPPORTS: "Nguồn hỗ trợ thông tin",
  CONTRADICTS: "Nguồn có thông tin mâu thuẫn",
  CONTEXT: "Nguồn cung cấp bối cảnh",
};

export interface EvidenceSelection {
  linkId: string;
  attributeId: string;
  parcelVersionId: string;
  datasetVersionId: string;
}

function locatorBbox(locator: Locator) {
  if (!("bbox" in locator) || !locator.bbox || !bboxIsValid(locator.bbox)) return null;
  return locator.bbox;
}

export function locatorLabel(kind: LocatorType, locator: Locator) {
  if (kind === "PDF_REGION" && "page" in locator) return "Trang " + locator.page + (locator.bbox ? " · vùng đánh dấu" : "");
  if (kind === "IMAGE_REGION") return "Vùng ảnh đánh dấu";
  if (kind === "EXCEL_CELL" && "sheet" in locator) return "Sheet " + locator.sheet + " · ô " + locator.range;
  if (kind === "CAD_ENTITY" && "entity_handles" in locator) return "Mã thực thể " + locator.entity_handles.join(", ");
  return "Vị trí chưa được khoanh vùng";
}

export function EvidenceViewer({ selection, onSessionExpired }: {
  selection: EvidenceSelection;
  onSessionExpired: () => void;
}) {
  const [source, setSource] = useState<Evidence | null>(null);
  const [preview, setPreview] = useState<WorkbookPreview | null>(null);
  const [notice, setNotice] = useState("Đang đọc thông tin chứng cứ…");
  const { linkId, attributeId, parcelVersionId, datasetVersionId } = selection;

  useEffect(() => {
    const abort = new AbortController();
    async function open() {
      try {
        const evidence = await readEvidence(linkId, abort.signal);
        if (abort.signal.aborted) return;
        if (evidence.id !== linkId || evidence.attributeId !== attributeId ||
            evidence.parcelVersionId !== parcelVersionId || evidence.datasetVersionId !== datasetVersionId) {
          setNotice("Liên kết chứng cứ không thuộc thông tin đang xem.");
          return;
        }
        setSource(evidence);
        if (evidence.workbookPreviewAvailable && evidence.locatorType === "EXCEL_CELL") {
          setNotice("Đang tải vùng ô Excel…");
          const workbook = await readWorkbookPreview(linkId, abort.signal);
          if (abort.signal.aborted) return;
          setPreview(workbook);
        }
        setNotice("");
      } catch (error) {
        if (abort.signal.aborted) return;
        if (isExpiredSession(error)) onSessionExpired();
        else setNotice(requestError(error));
      }
    }
    void open();
    return () => abort.abort();
  }, [linkId, attributeId, parcelVersionId, datasetVersionId, onSessionExpired]);

  return (
    <section className="core-section" aria-label="Nguồn chứng cứ">
      {notice && <p role="status">{notice}</p>}
      {source && (
        <>
          <h3>{source.originalName}</h3>
          <p>{locatorLabel(source.locatorType, source.locator)}</p>
          {relationLabels[source.relationType] && <p className="core-muted">{relationLabels[source.relationType]}</p>}
          <MediaPreview
            path={evidenceContentPath(source.id)} mediaType={source.mediaType} sizeBytes={source.sizeBytes}
            page={"page" in source.locator ? source.locator.page : 1} bbox={locatorBbox(source.locator)}
            onSessionExpired={onSessionExpired}
          />
          {source.locatorType === "CAD_ENTITY" && <p className="core-muted">Dùng mã thực thể trên để tìm trong tệp gốc bằng phần mềm CAD.</p>}
          {source.locatorType === "EXCEL_CELL" && !source.workbookPreviewAvailable &&
            <p className="core-muted">Mở tệp gốc và đến sheet, ô được ghi bên trên.</p>}
          {preview && (
            <div className="core-table-scroll">
              <table className="core-table">
                <caption>{preview.sheet} · {preview.range}</caption>
                <tbody>
                  {preview.rows.map(row => <tr key={row.row}>
                    <th scope="row">{row.row}</th>
                    {row.cells.map(cell => <td key={cell.address}><small>{cell.address}</small><br />{String(cell.value ?? "")}</td>)}
                  </tr>)}
                </tbody>
              </table>
            </div>
          )}
          <a href={evidenceContentPath(source.id)}>Tải tệp gốc</a>
        </>
      )}
    </section>
  );
}

interface MediaProps {
  path: string;
  mediaType: string;
  sizeBytes: number;
  page: number;
  bbox: Bbox | null;
  onPageChange?: (page: number) => void;
  onBboxChange?: (bbox: Bbox) => void;
  onSessionExpired: () => void;
}

export function MediaPreview(props: MediaProps) {
  const isImage = props.mediaType === "image/jpeg" || props.mediaType === "image/png";
  const isPdf = props.mediaType === "application/pdf";
  if (!isImage && !isPdf) return null;
  if (props.sizeBytes > MAX_PREVIEW_BYTES) return <p>Mở tệp gốc để xem tài liệu trên 20 MiB.</p>;
  return isPdf ? <PdfPreview {...props} /> : <ImagePreview {...props} />;
}

async function readPreview(path: string, signal: AbortSignal) {
  const response = await requestCore(path, { signal });
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_PREVIEW_BYTES) throw new Error("Preview size");
  const data = await response.arrayBuffer();
  if (data.byteLength > MAX_PREVIEW_BYTES || !data.byteLength) throw new Error("Preview size");
  return data;
}

function ImagePreview({ path, mediaType, bbox, onBboxChange, onSessionExpired }: MediaProps) {
  const [url, setUrl] = useState("");
  const [notice, setNotice] = useState("Đang tải ảnh…");
  useEffect(() => {
    const abort = new AbortController();
    let objectUrl = "";
    void readPreview(path, abort.signal).then(data => {
      if (abort.signal.aborted) return;
      objectUrl = URL.createObjectURL(new Blob([data], { type: mediaType }));
      setUrl(objectUrl);
      setNotice("");
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (isExpiredSession(error)) onSessionExpired();
      else setNotice("Không xem được ảnh. Hãy thử tải tệp gốc.");
    });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, mediaType, onSessionExpired]);
  return (
    <>
      {notice && <p role="status">{notice}</p>}
      {url && <RegionFrame bbox={bbox} onBboxChange={onBboxChange}>
        <img alt="Ảnh tài liệu" src={url} draggable={false} onError={() => setNotice("Không hiển thị được ảnh.")} />
      </RegionFrame>}
    </>
  );
}

function PdfPreview({ path, page, bbox, onPageChange, onBboxChange, onSessionExpired }: MediaProps) {
  const host = useRef<HTMLDivElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const abort = new AbortController();
    let loading: PDFDocumentLoadingTask | undefined;
    async function load() {
      try {
        const data = await readPreview(path, abort.signal);
        const [pdf, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (abort.signal.aborted) return;
        pdf.GlobalWorkerOptions.workerSrc = worker.default;
        // Chỉ dựng ảnh trang; bỏ biểu mẫu XFA và không nạp trình chạy JavaScript của PDF.
        loading = pdf.getDocument({
          data: new Uint8Array(data),
          enableXfa: false,
          maxImageSize: 24_000_000,
          canvasMaxAreaInBytes: 32_000_000,
          stopAtErrors: true,
          useWasm: false,
        });
        const loaded = await loading.promise;
        if (!abort.signal.aborted) setDocument(loaded);
      } catch (error) {
        if (abort.signal.aborted) return;
        if (isExpiredSession(error)) onSessionExpired();
        else setNotice("Không xem được PDF. Hãy thử tải tệp gốc.");
        setBusy(false);
      }
    }
    void load();
    return () => {
      abort.abort();
      void loading?.destroy().catch(() => undefined);
    };
  }, [path, onSessionExpired]);

  useEffect(() => {
    const target = host.current;
    if (!document || !target) return;
    let active = true;
    let renderTask: RenderTask | undefined;
    target.replaceChildren();
    setBusy(true);
    setNotice("");
    async function renderPage() {
      try {
        if (!Number.isInteger(page) || page < 1 || page > document!.numPages) {
          throw new Error("Missing page");
        }
        const pdfPage = await document!.getPage(page);
        if (!active) return;
        const viewportAtOne = pdfPage.getViewport({ scale: 1 });
        const widest = Math.max(viewportAtOne.width, viewportAtOne.height);
        if (!Number.isFinite(widest) || widest <= 0) throw new Error("Invalid page");
        const viewport = pdfPage.getViewport({ scale: Math.min(2, 1600 / widest) });
        const canvas = window.document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.setAttribute("aria-label", "Trang PDF " + page);
        const pdf = await import("pdfjs-dist");
        if (!active) return;
        renderTask = pdfPage.render({ canvas, viewport, annotationMode: pdf.AnnotationMode.DISABLE });
        await renderTask.promise;
        if (active) target!.replaceChildren(canvas);
      } catch {
        if (active) setNotice("Không hiển thị được trang PDF này.");
      } finally {
        if (active) setBusy(false);
      }
    }
    void renderPage();
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [document, page]);

  return (
    <>
      {onPageChange && document && (
        <div className="core-actions" aria-label="Điều hướng trang PDF">
          <button type="button" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>Trang trước</button>
          <span>Trang {page}/{document.numPages}</span>
          <button type="button" disabled={page >= document.numPages} onClick={() => onPageChange(page + 1)}>Trang sau</button>
        </div>
      )}
      {busy && <p role="status">Đang dựng trang PDF…</p>}
      {notice && <p role="status">{notice}</p>}
      <RegionFrame bbox={busy || notice ? null : bbox} onBboxChange={busy || notice ? undefined : onBboxChange}>
        <div ref={host} />
      </RegionFrame>
    </>
  );
}

function RegionFrame({ bbox, onBboxChange, children }: {
  bbox: Bbox | null;
  onBboxChange?: (bbox: Bbox) => void;
  children: ReactNode;
}) {
  const start = useRef<[number, number] | null>(null);
  const [draft, setDraft] = useState<Bbox | null>(null);
  const shown = draft ?? bbox;

  function point(event: PointerEvent<HTMLDivElement>): [number, number] {
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)];
  }

  function rectangle(event: PointerEvent<HTMLDivElement>): Bbox | null {
    if (!start.current) return null;
    const [firstX, firstY] = start.current;
    const [lastX, lastY] = point(event);
    return [Math.min(firstX, lastX), Math.min(firstY, lastY), Math.max(firstX, lastX), Math.max(firstY, lastY)];
  }

  return (
    <div className="core-doc-page" data-drawing={Boolean(onBboxChange)}
      onPointerDown={event => {
        if (!onBboxChange || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = point(event);
      }}
      onPointerMove={event => {
        if (start.current) setDraft(rectangle(event));
      }}
      onPointerUp={event => {
        const selected = rectangle(event);
        if (selected && bboxIsValid(selected)) onBboxChange?.(selected);
        start.current = null;
        setDraft(null);
      }}
      onPointerCancel={() => { start.current = null; setDraft(null); }}>
      {children}
      {shown && <span className="core-doc-bbox" role="img" aria-label="Vùng đã đánh dấu" style={{
        left: shown[0] * 100 + "%", top: shown[1] * 100 + "%",
        width: (shown[2] - shown[0]) * 100 + "%", height: (shown[3] - shown[1]) * 100 + "%",
      }} />}
    </div>
  );
}
