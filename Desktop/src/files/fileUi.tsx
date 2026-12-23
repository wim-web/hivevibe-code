import { Toggle } from "../ui/toggle";
import { Button, type ButtonSize } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, LoaderCircle } from "lucide-react";
import { t } from "../i18n";
import type { FileErrorCode } from "./contract";

export function fileErrorMessage(code: FileErrorCode): string {
  switch (code) {
    case "missing": return t("The file or folder is missing.", "ファイルまたはフォルダーが見つかりません。");
    case "unsupportedPath": return t("This path cannot be opened from the workspace.", "このパスはワークスペースから開けません。");
    case "readOnly": return t("This file is read-only. Unsaved edits are kept until write access returns.", "このファイルは読み取り専用です。書き込み権限が戻るまで編集内容を保持します。");
    case "changed": return t("The file changed on disk. Copy your edits or discard them to reload the file.", "ファイルがディスク上で変更されました。編集内容をコピーするか、破棄して読み込み直してください。");
    case "editTooLarge": return t("This edit exceeds the 1 MiB save limit.", "編集内容が保存上限の1 MiBを超えています。");
    case "previewTooLarge": return t("Preview limited to files of 50 MiB or smaller.", "プレビューできるのは50 MiB以下のファイルです。");
    case "invalidText": return t("This part of the file is not valid UTF-8 text.", "この部分は有効なUTF-8テキストではありません。");
    case "lineNotFound": return t("There is no line with that number.", "指定された行番号が見つかりません。");
    case "invalidImage": return t("Unable to load image.", "画像を読み込めません。");
    case "unsafeSvg": return t("This SVG refers to external resources.", "このSVGは外部リソースを参照しています。");
    case "invalidPdf": return t("Unable to open PDF.", "PDFを開けません。");
    case "invalidArchive": return t("This archive is unreadable or damaged.", "アーカイブを読み込めません。破損している可能性があります。");
    case "unsupportedArchiveEntry": return t("Only UTF-8 text and images up to 10 MiB can be previewed inside an archive.", "アーカイブ内では10 MiB以下のUTF-8テキストと画像をプレビューできます。");
    case "invalidDatabase": return t("Could not read this SQLite database.", "このSQLiteデータベースを読み込めません。");
    case "journaledDatabase": return t("This database uses a journal or WAL. Open a standalone SQLite copy to preview it.", "このデータベースはジャーナルまたはWALを使用しています。プレビューするには独立したSQLiteのコピーを開いてください。");
    case "unavailableTable": return t("This table or page is unavailable.", "このテーブルまたはページは表示できません。");
    case "timedOut": return t("The operation took too long. Try again.", "処理がタイムアウトしました。再試行してください。");
    case "failed": return t("Unable to complete the file operation.", "ファイル操作を完了できません。");
  }
}

export function FileSurfaceToggle({label, pressed, onPress, children}: {
  label: string; pressed: boolean; onPress: () => void; children: ReactNode;
}) {
  return <Tooltip>
    <TooltipTrigger render={<Toggle className="shrink-0" pressed={pressed} onPressedChange={onPress}
      aria-label={label} variant="ghost" size="sm" />}>
      {children}
    </TooltipTrigger>
    <TooltipPopup side="bottom">{label}</TooltipPopup>
  </Tooltip>;
}

export function FileIconButton({
  label, tip, size = "icon-sm", children, className = "", ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {label: string; tip?: string; size?: ButtonSize}) {
  return <Tooltip>
    <TooltipTrigger render={<Button variant="ghost" size={size} className={"hvc-files-icon-button " + className}
      aria-label={label} {...props} />}>
      {children}
    </TooltipTrigger>
    <TooltipPopup side="bottom">{tip ?? label}</TooltipPopup>
  </Tooltip>;
}

export function FileLoading({ label = t("Loading file…", "ファイルを読み込み中…") }: { label?: string }) {
  return <div className="hvc-files-empty" role="status" aria-label={label}><LoaderCircle className="hvc-files-spin" size={18} /></div>;
}

export function FileFailure({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="hvc-files-empty hvc-files-failure">
    <p role="alert">{message}</p>
    {retry && <Button size="sm" variant="outline" onClick={retry}>{t("Try again", "再試行")}</Button>}
  </div>;
}

export function FilePager({ previous, next, children, previousLabel, nextLabel }: {
  previous?: () => void;
  next?: () => void;
  children: ReactNode;
  previousLabel?: string;
  nextLabel?: string;
}) {
  return <div className="hvc-files-controls">
    <FileIconButton label={previousLabel ?? t("Previous page", "前のページ")} disabled={!previous} onClick={previous}><ChevronLeft size={16} /></FileIconButton>
    <span className="hvc-files-page-count">{children}</span>
    <FileIconButton label={nextLabel ?? t("Next page", "次のページ")} disabled={!next} onClick={next}><ChevronRight size={16} /></FileIconButton>
  </div>;
}

export function useFileSetting(key: string, initial: boolean) {
  const storageKey = `hvc.files.${key}`;
  const [value, setValue] = useState<boolean | undefined>(() => {
    try {
      const remembered = localStorage.getItem(storageKey);
      return remembered === null ? undefined : remembered === "true";
    } catch {
      return undefined;
    }
  });
  const update = (next: boolean) => {
    setValue(next);
    try { localStorage.setItem(storageKey, String(next)); } catch { /* Storage can be unavailable. */ }
  };
  return [value ?? initial, update] as const;
}

export function useBlobUrl(bytes: Uint8Array, mimeType: string): string | undefined {
  const [source, setSource] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [bytes, mimeType]);
  return source;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  return bytes < 1024 * 1024 ? `${formatted.format(bytes / 1024)} KiB` : `${formatted.format(bytes / (1024 * 1024))} MiB`;
}
