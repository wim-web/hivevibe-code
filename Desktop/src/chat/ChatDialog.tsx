import type { ReactNode } from "react";
import { Dialog, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";

interface ChatDialogProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
  actions?: ReactNode;
  className?: string;
}

export function ChatDialog({ title, children, onClose, actions, className }: ChatDialogProps) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogPopup aria-modal="true" className={"hvc-chat-dialog " + (className ?? "")}>
      <DialogHeader className="pb-3"><DialogTitle>{title}</DialogTitle></DialogHeader>
      <div className="min-h-0 space-y-2 overflow-auto px-6 pb-5 text-sm text-secondary-label [&_[role=alert]]:text-destructive-foreground">
        {children}
      </div>
      {actions && <DialogFooter>{actions}</DialogFooter>}
    </DialogPopup>
  </Dialog>;
}
