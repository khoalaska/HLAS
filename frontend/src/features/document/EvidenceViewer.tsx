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

export type EvidenceFit = "page" | "width" | "content";

export function EvidenceViewer({ selection, fit, zoom, onSessionExpired }: {
  selection: EvidenceSelection;
  fit?: EvidenceFit;
  zoom?: number;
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
            fit={fit} zoom={zoom} onSessionExpired={onSessionExpired}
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
  cachePage?: boolean;
  cacheRenderedPages?: boolean;
  rotation?: number;
  rangeSource?: boolean;
  fit?: EvidenceFit;
  zoom?: number;
  locateCell?: boolean;
  onOriginalName?: (name: string) => void;
  onPageChange?: (page: number) => void;
  onPageCount?: (count: number) => void;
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

async function readPreview(path: string, signal: AbortSignal, onOriginalName?: (name: string) => void) {
  const response = await requestCore(path, { signal });
  const disposition = response.headers.get("content-disposition");
  const name = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (onOriginalName && name && !signal.aborted) onOriginalName(decodeURIComponent(name));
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

const pageCache = new Map<string, { data: ArrayBuffer; name?: string }>();

export function evidencePageScale(width: number, height: number, availableWidth: number, availableHeight: number,
  fit: EvidenceFit, zoom: number) {
  if (![width, height, availableWidth, availableHeight, zoom].every(value => Number.isFinite(value) && value > 0)) return 1;
  const widthScale = availableWidth / width;
  const fitted = fit === "width" ? widthScale : Math.min(widthScale, availableHeight / height);
  return fitted * zoom;
}

export function worksheetContentBox(pixels: Uint8ClampedArray, width: number, height: number): Bbox | null {
  const columns = new Uint32Array(width);
  const rows = new Uint32Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (pixels[offset + 3] < 200 || Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 165) continue;
      columns[x]++;
      rows[y]++;
    }
  }
  const left = columns.findIndex(value => value >= 2);
  const right = columns.reduce((last, value, index) => value >= 2 ? index : last, -1);
  const top = rows.findIndex(value => value >= 2);
  const bottom = rows.reduce((last, value, index) => value >= 2 ? index : last, -1);
  if (left < 0 || top < 0 || right - left < width * .1 || bottom - top < height * .06) return null;
  const padding = 8;
  return [
    Math.max(0, left - padding) / width,
    Math.max(0, top - padding) / height,
    Math.min(width, right + 1 + padding) / width,
    Math.min(height, bottom + 1 + padding) / height,
  ];
}

function PdfPreview({ path, page, bbox, cachePage, cacheRenderedPages, rangeSource, fit, zoom = 1, rotation = 0,
  locateCell, onOriginalName,
  onPageChange, onPageCount, onBboxChange, onSessionExpired }: MediaProps) {
  const host = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const lastFocus = useRef("");
  const rendered = useRef(new Map<string, HTMLCanvasElement>());
  const contentBoxes = useRef(new Map<string, Bbox | null>());
  const lastPdfPage = useRef<import("pdfjs-dist").PDFPageProxy | null>(null);
  const callbacks = useRef({ onOriginalName, onSessionExpired });
  callbacks.current = { onOriginalName, onSessionExpired };
  const [space, setSpace] = useState({ width: 0, height: 0 });
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const displayedBounds = rotateEvidenceBox(bbox, rotation);
  const [derivedCell, setDerivedCell] = useState<Bbox | null>(null);

  useEffect(() => {
    if (document) onPageCount?.(document.numPages);
  }, [document, onPageCount]);

  useEffect(() => {
    const abort = new AbortController();
    let loading: PDFDocumentLoadingTask | undefined;
    rendered.current.clear();
    contentBoxes.current.clear();
    async function load() {
      try {
        const cached = cachePage ? pageCache.get(path) : undefined;
        let name = cached?.name;
        const data = rangeSource ? undefined : cached?.data ?? await readPreview(path, abort.signal, title => { name = title; });
        if (name && !abort.signal.aborted) callbacks.current.onOriginalName?.(name);
        if (cachePage && !cached && data && !abort.signal.aborted && data.byteLength <= 2 * 1024 * 1024) {
          if (pageCache.size >= 5) {
            const oldest = pageCache.keys().next().value;
            if (oldest) pageCache.delete(oldest);
          }
          pageCache.set(path, { data, name });
        }
        const [pdf, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (abort.signal.aborted) return;
        pdf.GlobalWorkerOptions.workerSrc = worker.default;
        // Chỉ dựng ảnh trang; bỏ biểu mẫu XFA và không nạp trình chạy JavaScript của PDF.
        loading = pdf.getDocument({
          ...(data ? { data: new Uint8Array(cachePage ? data.slice(0) : data) }
            : { url: path, disableAutoFetch: true, disableStream: true, rangeChunkSize: 65536 }),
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
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : null;
        if (isExpiredSession(error) || status === 401) callbacks.current.onSessionExpired();
        else setNotice(status === 403 ? "Anh không có quyền xem tài liệu này." : "Không xem được PDF. Hãy thử tải tệp gốc.");
        setBusy(false);
      }
    }
    void load();
    return () => {
      abort.abort();
      void loading?.destroy().catch(() => undefined);
    };
  }, [path, cachePage, rangeSource]);

  useEffect(() => {
    if (!fit || !surface.current) return;
    const measured = surface.current;
    const scroll = measured.closest(".atlas-evidence-scroll");
    let frame = 0;
    function measure() {
      const width = Math.floor(measured.clientWidth);
      let height = Math.floor(window.innerHeight * .74);
      if (scroll) {
        const offset = measured.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
        const padding = Number.parseFloat(getComputedStyle(scroll).paddingBottom) || 0;
        height = Math.floor(scroll.clientHeight - Math.max(0, offset) - padding);
      }
      const availableHeight = Math.max(140, height);
      if (width > 0) setSpace(previous => previous.width === width && previous.height === availableHeight
        ? previous : { width, height: availableHeight });
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(scroll ?? measured);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [fit]);

  useEffect(() => {
    const target = host.current;
    if (!document || !target || fit && space.width === 0) return;
    let active = true;
    let renderTask: RenderTask | undefined;
    if (!target.firstChild) setBusy(true);
    setNotice("");
    const renderPage = async () => {
      try {
        if (!Number.isInteger(page) || page < 1 || page > document!.numPages) {
          throw new Error("Missing page");
        }
        const pdfPage = await document!.getPage(page);
        if (!active) return;
        const pageRotation = (pdfPage.rotate + rotation) % 360;
        const viewportAtOne = pdfPage.getViewport({ scale: 1, rotation: pageRotation });
        const widest = Math.max(viewportAtOne.width, viewportAtOne.height);
        if (!Number.isFinite(widest) || widest <= 0) throw new Error("Invalid page");
        const pdf = await import("pdfjs-dist");
        if (!active) return;
        const wantsContent = fit === "content" && locateCell && !bbox;
        const cropKey = page + ":" + pageRotation;
        if (wantsContent && !contentBoxes.current.has(cropKey)) {
          const sampling = pdfPage.getViewport({ scale: 576 / widest, rotation: pageRotation });
          const sample = window.document.createElement("canvas");
          sample.width = Math.ceil(sampling.width);
          sample.height = Math.ceil(sampling.height);
          const context = sample.getContext("2d", { willReadFrequently: true });
          if (context) {
            renderTask = pdfPage.render({ canvas: sample, viewport: sampling, annotationMode: pdf.AnnotationMode.DISABLE });
            await renderTask.promise;
            if (!active) return;
            const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
            contentBoxes.current.set(cropKey, worksheetContentBox(pixels, sample.width, sample.height));
          } else {
            contentBoxes.current.set(cropKey, null);
          }
        }
        const crop = wantsContent ? contentBoxes.current.get(cropKey) : null;
        const widthFraction = crop ? crop[2] - crop[0] : 1;
        const heightFraction = crop ? crop[3] - crop[1] : 1;
        const scale = fit ? evidencePageScale(viewportAtOne.width * widthFraction,
          viewportAtOne.height * heightFraction, space.width, space.height, fit, zoom) : Math.min(2, 1600 / widest);
        const viewport = pdfPage.getViewport({ scale, rotation: pageRotation });
        const visibleWidth = viewport.width * widthFraction;
        const visibleHeight = viewport.height * heightFraction;
        const outputScale = Math.min(window.devicePixelRatio || 1, 4096 / Math.max(visibleWidth, visibleHeight),
          Math.sqrt(12_000_000 / (visibleWidth * visibleHeight)));
        const key = [page, pageRotation, fit, scale, outputScale].join(":");
        let canvas = cacheRenderedPages ? rendered.current.get(key) : undefined;
        if (!canvas) {
          canvas = window.document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(visibleWidth * outputScale));
          canvas.height = Math.max(1, Math.floor(visibleHeight * outputScale));
          if (fit) {
            canvas.style.width = Math.round(visibleWidth) + "px";
            canvas.style.maxWidth = "none";
          }
          canvas.setAttribute("aria-label", "Trang PDF " + page);
          const shiftX = crop ? -crop[0] * viewport.width * outputScale : 0;
          const shiftY = crop ? -crop[1] * viewport.height * outputScale : 0;
          renderTask = pdfPage.render({ canvas, viewport, transform: [outputScale, 0, 0, outputScale, shiftX, shiftY],
            annotationMode: pdf.AnnotationMode.DISABLE });
          await renderTask.promise;
          if (!active) return;
          const pixels = canvas.width * canvas.height;
          if (cacheRenderedPages && pixels <= 6_000_000) {
            let total = pixels;
            for (const cached of rendered.current.values()) total += cached.width * cached.height;
            while (rendered.current.size >= 3 || total > 9_000_000) {
              const oldest = rendered.current.entries().next().value;
              if (!oldest) break;
              total -= oldest[1].width * oldest[1].height;
              rendered.current.delete(oldest[0]);
            }
            rendered.current.set(key, canvas);
          }
        }
        target.replaceChildren(canvas);
        if (fit) {
          const focusBox = rotateEvidenceBox(bbox, rotation);
          const focus = focusBox?.join(",") ?? (locateCell ? "ô trong bản xem" : "");
          const focusKey = fit + ":" + zoom + ":" + rotation + ":" + focus;
          const recenter = lastPdfPage.current !== pdfPage || lastFocus.current !== focusKey;
          lastPdfPage.current = pdfPage;
          lastFocus.current = focusKey;
          if (recenter && focus) {
            const mark = focusBox ?? (locateCell ? highlightedExcelCell(canvas) : null);
            setDerivedCell(focusBox ? null : mark);
            const center = mark ? [(mark[0] + mark[2]) / 2, (mark[1] + mark[3]) / 2] : null;
            const scroll = target.closest(".atlas-evidence-scroll");
            if (center && scroll) {
              const frame = canvas.getBoundingClientRect();
              const area = scroll.getBoundingClientRect();
              scroll.scrollTo?.({
                left: scroll.scrollLeft + frame.left - area.left + frame.width * center[0] - area.width / 2,
                top: scroll.scrollTop + frame.top - area.top + frame.height * center[1] - area.height / 2,
              });
            }
          }
        }
      } catch {
        if (active) setNotice("Không hiển thị được trang PDF này.");
      } finally {
        if (active) setBusy(false);
      }
    };
    void renderPage();
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [document, page, fit, zoom, rotation, space.width, space.height, bbox, locateCell, cacheRenderedPages]);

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
      <div ref={surface} className={fit ? "atlas-pdf-surface" : undefined}>
        <RegionFrame bbox={busy || notice ? null : displayedBounds ?? (locateCell ? derivedCell : null)}
          onBboxChange={busy || notice ? undefined : onBboxChange}
          fitCanvas={Boolean(fit)}>
          <div ref={host} />
        </RegionFrame>
      </div>
    </>
  );
}

function rotateEvidenceBox(box: Bbox | null, rotation: number): Bbox | null {
  if (!box) return null;
  const [left, top, right, bottom] = box;
  if (rotation === 90) return [1 - bottom, left, 1 - top, right];
  if (rotation === 180) return [1 - right, 1 - bottom, 1 - left, 1 - top];
  if (rotation === 270) return [top, 1 - right, bottom, 1 - left];
  return box;
}

function highlightedExcelCell(canvas: HTMLCanvasElement): Bbox | null {
  // Bản xem Excel đã có ô tô vàng. Chỉ dùng dấu này để đưa ô vào tầm nhìn.
  const sample = window.document.createElement("canvas");
  sample.width = 240;
  sample.height = Math.max(1, Math.round(240 * canvas.height / canvas.width));
  if (sample.height > 360) return null;
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(canvas, 0, 0, sample.width, sample.height);
  const { data } = context.getImageData(0, 0, sample.width, sample.height);
  let xMin = sample.width, xMax = 0, yMin = sample.height, yMax = 0, found = 0;
  for (let y = 0; y < sample.height; y++) {
    for (let x = 0; x < sample.width; x++) {
      const index = (y * sample.width + x) * 4;
      if (data[index] < 225 || data[index + 1] < 225 || data[index + 2] > 75 || data[index + 3] < 220) continue;
      xMin = Math.min(xMin, x);
      xMax = Math.max(xMax, x);
      yMin = Math.min(yMin, y);
      yMax = Math.max(yMax, y);
      found++;
    }
  }
  const area = (xMax - xMin + 1) * (yMax - yMin + 1);
  if (found < 6 || found / area < .55) return null;
  return [xMin / sample.width, yMin / sample.height, (xMax + 1) / sample.width, (yMax + 1) / sample.height];
}

function RegionFrame({ bbox, onBboxChange, fitCanvas, children }: {
  bbox: Bbox | null;
  onBboxChange?: (bbox: Bbox) => void;
  fitCanvas?: boolean;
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
    <div className="core-doc-page" data-drawing={Boolean(onBboxChange)} data-fit-canvas={fitCanvas || undefined}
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
