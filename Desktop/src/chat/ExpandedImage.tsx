import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const fitHeight = "max-h-[min(86vh,calc(100dvh-212px))]";

export function MediaAction({ label, icon: Icon, disabled, pressed, onClick }: {
  label: string; icon: typeof X; disabled?: boolean; pressed?: boolean; onClick: () => void;
}) {
  return <Tooltip><TooltipTrigger render={<Button type="button" aria-label={label} aria-pressed={pressed}
    variant="media-close" size="icon" disabled={disabled} onClick={onClick} />}>
    <Icon className="size-4" />
  </TooltipTrigger><TooltipPopup>{label}</TooltipPopup></Tooltip>;
}

// Media popup from T3 Code v0.1.16 ExpandedImageDialog. Selecting the image switches between
// fitting the window and a magnified view that scrolls, like the Swift attachment preview.
export function ExpandedImage({ src, name, close, actions, children }: {
  src: string; name: string; close: () => void; actions?: ReactNode; children?: ReactNode;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [zoom, setZoom] = useState<{ width: number; x: number; y: number }>();
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!zoom || !view) return;
    view.scrollLeft = zoom.x * view.scrollWidth - view.clientWidth / 2;
    view.scrollTop = zoom.y * view.scrollHeight - view.clientHeight / 2;
  }, [zoom]);
  const toggle = (x = 0.5, y = 0.5) => {
    const shown = image.current;
    if (zoom || !shown) return setZoom(undefined);
    setZoom({ width: Math.max(shown.naturalWidth, shown.clientWidth * 2), x, y });
  };
  const frame = "rounded-lg ring-1 ring-white/20";
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup ref={popup} initialFocus={popup} variant="media" showCloseButton={false} bottomStickOnMobile={false}
      className="row-start-1 h-full max-h-[92vh] w-[92vw] max-w-[92vw] items-center justify-center overflow-visible"
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <DialogTitle className="sr-only">{t("Enlarged image preview", "拡大した画像のプレビュー")}</DialogTitle>
      <div className="absolute end-0 top-0 z-20 flex items-center gap-2">
        {actions}
        <MediaAction label={zoom ? t("Fit to screen", "画面に合わせる") : t("Zoom in", "拡大")}
          icon={zoom ? ZoomOut : ZoomIn} pressed={!!zoom} onClick={() => toggle()} />
        <MediaAction label={t("Close image preview", "画像のプレビューを閉じる")} icon={X} onClick={close} />
      </div>
      <div ref={viewport} data-slot="expanded-image" data-zoomed={zoom ? "" : undefined} tabIndex={zoom ? 0 : undefined}
        className={zoom ? `${fitHeight} max-w-full overflow-auto outline-none [&::-webkit-scrollbar-corner]:bg-transparent ${frame}` : "contents"}>
        <img ref={image} src={src} alt={name} style={zoom && { width: zoom.width }}
          className={zoom ? "block max-w-none cursor-zoom-out" : `block ${fitHeight} max-w-full cursor-zoom-in ${frame}`}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            toggle(box.width ? (event.clientX - box.left) / box.width : 0.5, box.height ? (event.clientY - box.top) / box.height : 0.5);
          }} />
      </div>
      <span className="mt-2 max-w-full truncate text-xs leading-5 text-white/80">{name}</span>
      {children}
    </DialogPopup>
  </Dialog>;
}
