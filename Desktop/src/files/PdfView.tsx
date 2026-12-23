import { Input } from "../ui/input";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Download, Minus, Plus, ScanLine, Search } from "lucide-react";
import { AnnotationMode, PDFWorker, TextLayer, getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import PDFParsingWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker&inline";
import { t } from "../i18n";
import { FileFailure, FileIconButton, FileLoading, FilePager } from "./fileUi";

interface PdfPosition { page: number; zoom?: number }
interface Match { page: number; offset: number }

function highlightMatch(spans: HTMLElement[], offset: number, length: number): Highlight | undefined {
  let start: [Text, number] | undefined;
  let remaining = offset;
  let end = offset + length;
  for (const span of spans) {
    const text = span.firstChild;
    if (text instanceof Text) {
      if (!start && remaining >= 0 && remaining <= text.length) start = [text, remaining];
      if (start && end >= 0 && end <= text.length) {
        const range = new Range();
        range.setStart(...start);
        range.setEnd(text, end);
        return new Highlight(range);
      }
      remaining -= text.length + 1;
      end -= text.length + 1;
    }
  }
}
const positions = new Map<string, PdfPosition>();
const pdfAssets = (folder: string) => new URL(`pdfjs/${folder}/`, document.baseURI).href;
const textExtractionLimit = 8 * 1024 * 1024;

export default function PdfView({ bytes, positionKey, retry, save }: {
  bytes: Uint8Array; positionKey: string; retry: () => void; save: () => void;
}) {
  const prior = positions.get(positionKey);
  const [documentProxy, setDocumentProxy] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(prior?.page ?? 1);
  const [zoom, setZoom] = useState(prior?.zoom);
  const [width, setWidth] = useState(0);
  const [error, setError] = useState<string>();
  const [pageError, setPageError] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState({ text: "", version: 0 });
  const [matches, setMatches] = useState<Match[]>();
  const [activeMatch, setActiveMatch] = useState(0);
  const [finding, setFinding] = useState(false);
  const canvasArea = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const displayScale = useRef(1);
  const searchMatch = matches?.[activeMatch];

  useEffect(() => {
    let task: ReturnType<typeof getDocument> | undefined;
    let port: Worker | undefined;
    let disposed = false;
    setDocumentProxy(undefined);
    setError(undefined);
    try {
      port = new PDFParsingWorker();
      task = getDocument({
        data: new Uint8Array(bytes),
        worker: PDFWorker.create({ port }),
        cMapUrl: pdfAssets("cmaps"),
        cMapPacked: true,
        standardFontDataUrl: pdfAssets("standard_fonts"),
        wasmUrl: pdfAssets("wasm"),
        enableXfa: false,
        useWorkerFetch: false,
        maxImageSize: 40_000_000,
        canvasMaxAreaInBytes: 64 * 1024 * 1024,
      });
      task.onPassword = () => {
        if (!disposed) setError(t("This PDF is password protected. Open it in the default app to unlock it.", "このPDFはパスワードで保護されています。既定のアプリで開いて解除してください。"));
        void task?.destroy().catch(() => {});
      };
      void task.promise.then((pdf) => {
        if (disposed) return;
        if (pdf.numPages > 2000) setError(t("Preview limited to 2,000 pages.", "プレビューは2,000ページまでです。"));
        else {
          setPage((value) => Math.max(1, Math.min(value, pdf.numPages)));
          setDocumentProxy(pdf);
        }
      }).catch(() => {
        if (!disposed) setError((current) => current ?? t("Unable to open PDF.", "PDFを開けません。"));
      });
    } catch {
      setError(t("Unable to open PDF.", "PDFを開けません。"));
    }
    return () => {
      disposed = true;
      if (task) void task.destroy().catch(() => {}).finally(() => port?.terminate());
      else port?.terminate();
    };
  }, [bytes]);

  useEffect(() => {
    if (!documentProxy || !canvasArea.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(canvasArea.current);
    return () => observer.disconnect();
  }, [documentProxy]);

  useEffect(() => {
    positions.delete(positionKey);
    positions.set(positionKey, { page, zoom });
    if (positions.size > 50) positions.delete(positions.keys().next().value!);
  }, [page, positionKey, zoom]);

  useEffect(() => {
    const target = canvas.current;
    const layerHost = textLayer.current;
    if (!target || !layerHost || !documentProxy || !width) return;
    let disposed = false;
    let rendering: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    let layer: TextLayer | undefined;
    let highlight: Highlight | undefined;
    setPageError(false);
    void documentProxy.getPage(page).then((source) => {
      if (disposed) return;
      const base = source.getViewport({ scale: 1 });
      const scale = zoom ?? Math.max(0.1, width / Math.max(1, base.width));
      displayScale.current = scale;
      const viewport = source.getViewport({ scale });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pixels = Math.min(dpr, Math.sqrt(16_000_000 / (viewport.width * viewport.height)));
      if (!Number.isFinite(pixels) || pixels <= 0) throw new Error("invalid PDF geometry");
      target.width = Math.min(16_384, Math.max(1, Math.floor(viewport.width * pixels)));
      target.height = Math.min(16_384, Math.max(1, Math.floor(viewport.height * pixels)));
      target.style.width = `${viewport.width}px`;
      target.style.height = `${viewport.height}px`;
      rendering = source.render({ canvas: target, viewport, annotationMode: AnnotationMode.ENABLE,
        transform: [target.width / viewport.width, 0, 0, target.height / viewport.height, 0, 0] });
      layerHost.replaceChildren();
      layerHost.style.setProperty("--total-scale-factor", String(scale * viewport.userUnit));
      layer = new TextLayer({ textContentSource: source.streamTextContent(), container: layerHost, viewport });
      const selectable = layer.render().then(() => {
        if (disposed || !layer || searchMatch?.page !== page || typeof Highlight === "undefined") return;
        highlight = highlightMatch(layer.textDivs, searchMatch.offset, search.text.length);
        if (highlight) CSS.highlights.set("hvc-files-pdf-match", highlight);
      }).catch(() => {});
      return Promise.all([rendering.promise, selectable]);
    }).catch(() => { if (!disposed) setPageError(true); });
    return () => {
      disposed = true;
      rendering?.cancel();
      layer?.cancel();
      if (highlight && CSS.highlights.get("hvc-files-pdf-match") === highlight) CSS.highlights.delete("hvc-files-pdf-match");
    };
  }, [documentProxy, page, search.text.length, searchMatch, width, zoom]);

  useEffect(() => {
    setMatches(undefined);
    setActiveMatch(0);
    if (!documentProxy || !search.text) {
      setFinding(false);
      return;
    }
    let disposed = false;
    setFinding(true);
    const needle = search.text.toLowerCase();
    const find = async () => {
      const hits: Match[] = [];
      let remaining = textExtractionLimit;
      const deadline = performance.now() + 6000;
      for (let number = 1; number <= documentProxy.numPages && remaining > 0 && hits.length < 500; number++) {
        if (disposed) return;
        if (performance.now() >= deadline) break;
        const pdfPage = await documentProxy.getPage(number);
        const content = await pdfPage.getTextContent();
        const text = content.items.flatMap((item) => "str" in item ? [item.str] : []).join(" ").toLowerCase();
        for (let offset = text.indexOf(needle); offset >= 0 && hits.length < 500; offset = text.indexOf(needle, offset + needle.length)) {
          hits.push({ page: number, offset });
        }
        remaining -= text.length;
      }
      if (!disposed) {
        setMatches(hits);
        if (hits[0]) setPage(hits[0].page);
      }
    };
    void find().catch(() => { if (!disposed) setMatches([]); }).finally(() => { if (!disposed) setFinding(false); });
    return () => { disposed = true; };
  }, [documentProxy, search]);

  const handleFind = (event: FormEvent) => {
    event.preventDefault();
    if (query.trim() === search.text && matches?.length) {
      const next = (activeMatch + 1) % matches.length;
      setActiveMatch(next);
      setPage(matches[next]!.page);
    } else setSearch({ text: query.trim(), version: search.version + 1 });
  };

  if (error) return <FileFailure message={error} retry={retry} />;
  if (!documentProxy) return <FileLoading />;
  return <div className="hvc-files-media">
    <div className="hvc-files-controls hvc-files-pdf-controls">
      <FilePager previous={page > 1 ? () => setPage(page - 1) : undefined}
        next={page < documentProxy.numPages ? () => setPage(page + 1) : undefined}>
        {page} / {documentProxy.numPages}
      </FilePager>
      <FileIconButton label={t("Fit PDF width", "PDFを幅に合わせる")} aria-pressed={zoom === undefined} onClick={() => setZoom(undefined)}><ScanLine size={15} /></FileIconButton>
      <FileIconButton label={t("Zoom out", "縮小")} disabled={zoom !== undefined && zoom <= 0.25} onClick={() => setZoom(Math.max(0.25, displayScale.current / 1.25))}><Minus size={15} /></FileIconButton>
      <FileIconButton label={t("Zoom in", "拡大")} disabled={zoom !== undefined && zoom >= 5} onClick={() => setZoom(Math.min(5, displayScale.current * 1.25))}><Plus size={15} /></FileIconButton>
      <FileIconButton label={t("Save PDF", "PDFを保存")} onClick={save}><Download size={15} /></FileIconButton>
    </div>
    <form className="hvc-files-controls hvc-files-pdf-find" onSubmit={handleFind}>
      <Input nativeInput size="sm" className="min-w-0 flex-1" type="search" aria-label={t("Find in PDF", "PDF内を検索")} placeholder={t("Find in PDF", "PDF内を検索")}
        maxLength={256} value={query} onChange={(event) => setQuery(event.target.value)} />
      <FileIconButton type="submit" label={t("Find next", "次を検索")}><Search size={15} /></FileIconButton>
      <span role="status">{finding ? t("Searching…", "検索中…") :
        matches ? t(`${matches.length ? activeMatch + 1 : 0} / ${matches.length} matches`, `${matches.length ? activeMatch + 1 : 0} / ${matches.length}件`) : ""}</span>
    </form>
    <div className="hvc-files-pdf-scroll" ref={canvasArea}>
      {pageError && <FileFailure message={t("Unable to render this page.", "このページを表示できません。")} retry={retry} />}
      <div className="hvc-files-pdf-page" hidden={pageError}>
        <canvas ref={canvas} aria-label={t(`Page ${page}`, `ページ ${page}`)} />
        <div className="hvc-files-pdf-text" ref={textLayer} />
      </div>
    </div>
  </div>;
}
