import { useEffect, useState } from "react";
import { Expand, Minus, Plus, Scan, X } from "lucide-react";
import { t } from "../i18n";
import type { MediaPreview } from "./contract";
import { FileFailure, FileIconButton, FileLoading, useBlobUrl } from "./fileUi";

export function ImageView({ media, name, retry }: { media: MediaPreview; name: string; retry: () => void }) {
  const url = useBlobUrl(media.bytes, media.mimeType);
  const [zoom, setZoom] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const [size, setSize] = useState({ width: media.width, height: media.height });
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [expanded]);

  if (!url) return <FileLoading />;
  if (failed) return <FileFailure message={t("Unable to load image.", "画像を読み込めません。")} retry={retry} />;
  const picture = (large: boolean) => <div className="hvc-files-image-scroll">
    <img alt={name} src={url} draggable={false}
      style={zoom === undefined || large ? undefined : { width: size.width ? size.width * zoom : undefined, maxWidth: "none", maxHeight: "none" }}
      onLoad={(event) => {
        const width = media.width ?? event.currentTarget.naturalWidth;
        const height = media.height ?? event.currentTarget.naturalHeight;
        if (!width || !height || width > 16_384 || height > 16_384 || width * height > 40_000_000) setFailed(true);
        else setSize({ width, height });
      }}
      onError={() => setFailed(true)} />
  </div>;
  return <div className="hvc-files-media">
    <div className="hvc-files-controls">
      <FileIconButton label={t("Fit image", "画像を領域に合わせる")} aria-pressed={zoom === undefined} onClick={() => setZoom(undefined)}><Scan size={15} /></FileIconButton>
      <FileIconButton label={t("Zoom out", "縮小")} disabled={zoom !== undefined && zoom <= 0.25} onClick={() => setZoom(Math.max(0.25, (zoom ?? 1) / 1.25))}><Minus size={15} /></FileIconButton>
      <button type="button" className="hvc-files-zoom" title={t("Actual size", "実際のサイズ")} onClick={() => setZoom(1)}>{zoom === undefined ? t("Fit", "全体") : `${Math.round(zoom * 100)}%`}</button>
      <FileIconButton label={t("Zoom in", "拡大")} disabled={zoom !== undefined && zoom >= 8} onClick={() => setZoom(Math.min(8, (zoom ?? 1) * 1.25))}><Plus size={15} /></FileIconButton>
      {size.width && size.height && <span className="hvc-files-image-size">{size.width} × {size.height}</span>}
      <FileIconButton label={t("Expand image", "画像プレビューを拡大")} onClick={() => setExpanded(true)}><Expand size={15} /></FileIconButton>
    </div>
    {picture(false)}
    {expanded && <div className="hvc-files-image-modal" role="dialog" aria-modal="true" aria-label={name} onClick={() => setExpanded(false)}>
      <FileIconButton label={t("Close image", "画像を閉じる")} onClick={() => setExpanded(false)} autoFocus><X size={20} /></FileIconButton>
      {picture(true)}
    </div>}
  </div>;
}
