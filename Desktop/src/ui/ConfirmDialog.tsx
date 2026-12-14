// Adapted from T3 Code v0.1.16, apps/web/src/components/ConfirmDialogHost.tsx (MIT).
import { useRef } from "react";
import { t } from "../i18n";
import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogPopup, AlertDialogTitle,
} from "./alert-dialog";
import { Button } from "./button";

export function ConfirmDialog({ title, description, cancel, confirm, destructive = true }: {
  title: string;
  description?: string;
  cancel(): void;
  confirm(): void;
  destructive?: boolean;
}) {
  const dismiss = useRef<HTMLButtonElement>(null);
  return <AlertDialog open onOpenChange={open => { if (!open) cancel(); }}>
    <AlertDialogPopup initialFocus={dismiss}>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        {description && <AlertDialogDescription className="whitespace-pre-line">{description}</AlertDialogDescription>}
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose ref={dismiss} render={<Button variant="outline" />}>{t("Cancel", "キャンセル")}</AlertDialogClose>
        <Button variant={destructive ? "destructive" : "default"} onClick={confirm}>{t("Confirm", "確認")}</Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  </AlertDialog>;
}
