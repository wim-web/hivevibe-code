import { useEffect, useRef, useState } from "react";
import { ChevronRight, Download, Trash2, X } from "lucide-react";
import type { ComposerAttachment } from "../domain";
import { t } from "../i18n";
import { attachmentImage, attachmentText, attachmentSize } from "./attachments";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CopyButton } from "./Markdown";

type Payload = ComposerAttachment["payload"];

export interface AttachmentPreviewItem {
  name: string;
  draft?: boolean;
  source?: { messageID: string; attachmentID: string };
  payload?: Payload;
  load?: () => Promise<Payload>;
  save?: () => Promise<void>;
  remove?: () => void;
}

// File preview header and media popup from T3 Code v0.1.16 AttachmentFilePreview and ExpandedImageDialog.
export function AttachmentPreview({ item, close, copy, embedded }: {
  item: AttachmentPreviewItem; close: () => void; embedded?: boolean; copy?: (text: string) => Promise<void>;
}) {
  const [result, setResult] = useState<{ value?: Payload }>();
  const popup = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!item.load || item.payload) return;
    let active = true;
    void item.load().then((value) => { if (active) setResult({ value }); },
      () => { if (active) setResult({}); });
    return () => { active = false; };
  }, [item]);

  const value = item.payload ?? result?.value;
  const image = value && attachmentImage(value);
  let text: string | undefined;
  if (value?.mimeType === "text/plain") {
    try { text = attachmentText(value); } catch {}
  }
  const lines = text?.split("\n", 4097);
  const loading = item.load && !result && !item.payload;
  const save = async () => {
    setBusy(true);
    setError("");
    try { await item.save?.(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t("Could not save the attachment.", "添付を保存できませんでした。")); }
    finally { setBusy(false); }
  };
  const action = (label: string, Icon: typeof X, onClick: () => void, disabled = false) =>
    <Tooltip><TooltipTrigger render={<Button type="button" aria-label={label}
      variant={image ? "media-close" : "ghost-muted"} size={image ? "icon" : "icon-sm"}
      disabled={disabled} onClick={onClick} />}>
      <Icon className={image ? "size-4" : "size-3.5"} />
    </TooltipTrigger><TooltipPopup>{label}</TooltipPopup></Tooltip>;
  const actions = <>
    {text !== undefined && <CopyButton text={text} label={t("Copy contents", "内容をコピー")} write={copy} size="icon-sm" />}
    {item.save && value && action(t("Save File", "ファイルを保存"), Download, save, busy)}
    {item.remove && action(t("Remove from Draft", "下書きから削除"), Trash2, () => { item.remove?.(); close(); })}
    {!embedded && action(image ? t("Close image preview", "画像のプレビューを閉じる") : t("Close", "閉じる"), X, close)}
  </>;
  const content = <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background" data-slot="attachment-preview">
    <div className="flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-background px-3">
      <div className="flex min-w-0 flex-1 items-center text-xs">
        <span className="shrink-0 px-0.5 text-muted-foreground">{item.draft ? t("Draft", "下書き") : t("Attachment", "添付ファイル")}</span>
        <ChevronRight className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
        <span className="min-w-0 truncate px-0.5 font-medium text-foreground">{item.name}</span>
        {value && <span className="ml-2 shrink-0 text-muted-foreground">{attachmentSize(value)}</span>}
      </div>
      {actions}
    </div>
    {text !== undefined ? <pre className="tn-chat-text-file min-h-0 overflow-auto whitespace-pre-wrap wrap-anywhere py-2 font-mono text-[length:var(--code-size)] leading-5">
      {lines && lines.length <= 4096
        ? lines.map((line, index) => <span className="relative block min-h-5 ps-[42px] pe-3" key={index} data-line={index + 1}>
          {line}{index < lines.length - 1 ? "\n" : ""}
        </span>) : text}
    </pre>
      : <p className="p-4 text-sm text-muted-foreground">{loading ? t("Loading attachment…", "添付を読み込み中…") : t("Attachment unavailable", "添付を利用できません")}</p>}
    {error && <p role="alert" className="p-3 text-sm text-destructive-foreground">{error}</p>}
  </div>;
  if (embedded) return content;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    {image ? <DialogPopup ref={popup} initialFocus={popup} variant="media" showCloseButton={false} bottomStickOnMobile={false}
      className="row-start-1 h-full max-h-[92vh] w-[92vw] max-w-[92vw] items-center justify-center overflow-visible"
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <DialogTitle className="sr-only">{t("Enlarged image preview", "拡大した画像のプレビュー")}</DialogTitle>
      <div className="absolute end-0 top-0 z-20 flex items-center gap-2">{actions}</div>
      <img src={image} alt={item.name} className="block max-h-[min(86vh,calc(100dvh-212px))] max-w-full rounded-lg ring-1 ring-white/20" />
      <span className="mt-2 max-w-full truncate text-xs leading-5 text-white/80">{item.name}</span>
      {error && <p role="alert" className="text-white">{error}</p>}
    </DialogPopup> : <DialogPopup ref={popup} initialFocus={popup} className="h-[min(85vh,52rem)] max-w-4xl overflow-hidden" showCloseButton={false}>
      <DialogTitle className="sr-only">{item.name}</DialogTitle>
      {content}
    </DialogPopup>}
  </Dialog>;
}
