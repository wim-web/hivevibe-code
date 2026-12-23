// Adapted from T3 Code v0.1.16, apps/web/src/components/AppRouteModal.tsx (MIT).
import { Dialog } from "@base-ui/react/dialog";
import { useRef, useState, type ReactNode } from "react";
import { cn } from "./cn";
import { DialogBackdrop, DialogPortal } from "./dialog";

export function AppRouteModal({label, className, onClose, children}: {
  label: string; className: string; onClose: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const popup = useRef<HTMLDivElement>(null);
  const backdropPress = useRef(false);
  const [opener] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
  const dismiss = () => {
    // Unmounting a focused field skips its blur and would discard the draft.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && popup.current?.contains(focused)) focused.blur();
    setOpen(false);
  };
  return <Dialog.Root open={open} disablePointerDismissal onOpenChange={(next, details) => {
    if (next) return;
    if (details.reason === "escape-key") {
      const {target, repeat, isComposing} = details.event;
      if (repeat || isComposing || (target !== document.body && target instanceof Node && !popup.current?.contains(target))) {
        return details.cancel();
      }
    }
    dismiss();
  }} onOpenChangeComplete={next => { if (!next) onClose(); }}>
    <DialogPortal>
      <DialogBackdrop className="z-[80]" />
      <Dialog.Viewport className="settings-backdrop fixed inset-0 z-[80] flex items-center justify-center [-webkit-app-region:no-drag] sm:p-6 sm:pt-[max(1.5rem,var(--hvc-header-height))] lg:p-10"
        onPointerDown={event => { backdropPress.current = event.target === event.currentTarget; }}
        onPointerUp={event => { if (event.target !== event.currentTarget) backdropPress.current = false; }}
        onClick={event => {
          if (backdropPress.current && event.target === event.currentTarget) dismiss();
          backdropPress.current = false;
        }}>
        <Dialog.Popup ref={popup} initialFocus={popup}
          finalFocus={type => type === "keyboard" && opener?.isConnected && opener !== document.body ? opener : false}
          aria-label={label} data-slot="dialog-popup" data-app-modal=""
          className={cn("relative size-full min-h-0 min-w-0 overflow-hidden bg-background text-foreground outline-none transition-[opacity,scale] duration-150 ease-out [-webkit-app-region:no-drag] data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:scale-[0.985] data-starting-style:opacity-0 max-sm:pt-(--hvc-header-height) sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:shadow-2xl/40", className)}>
          <div aria-hidden className="absolute inset-x-0 top-0 hidden h-(--hvc-header-height) [-webkit-app-region:drag] max-sm:block" />
          {children}
        </Dialog.Popup>
      </Dialog.Viewport>
    </DialogPortal>
  </Dialog.Root>;
}
