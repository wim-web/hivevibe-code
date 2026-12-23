import { useEffect, useRef, useState } from "react";
import { ChevronRight, Download, File, Trash2, X } from "lucide-react";
import type { ComposerAttachment } from "../domain";
import { t } from "../i18n";
import { attachmentImage, attachmentText, attachmentSize, fileSizeLabel } from "./attachments";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CopyButton } from "./Markdown";
import { ExpandedImage, MediaAction } from "./ExpandedImage";

type Payload = ComposerAttachment["payload"];

export interface AttachmentPreviewItem {
  name: string;
  draft?: boolean;
  source?: { messageID: string; attachmentID: string };
  payload?: Payload;
  storedFile?: ComposerAttachment["storedFile"];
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
  const action = (label: string, Icon: typeof X, onClick: () => void, disabled = false) => image
    ? <MediaAction label={label} icon={Icon} disabled={disabled} onClick={onClick} />
    : <Tooltip><TooltipTrigger render={<Button type="button" aria-label={label}
      variant="ghost-muted" size="icon-sm" disabled={disabled} onClick={onClick} />}>
      <Icon className="size-3.5" />
    </TooltipTrigger><TooltipPopup>{label}</TooltipPopup></Tooltip>;
  const tools = <>
    {text !== undefined && <CopyButton text={text} label={t("Copy contents", "内容をコピー")} write={copy} size="icon-sm" />}
    {item.save && (value || item.storedFile) && action(t("Save File", "ファイルを保存"), Download, save, busy)}
    {item.remove && action(t("Remove from Draft", "下書きから削除"), Trash2, () => { item.remove?.(); close(); })}
  </>;
  const actions = <>{tools}{!embedded && action(t("Close", "閉じる"), X, close)}</>;
  const content = <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background" data-slot="attachment-preview">
    <div className="flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-background px-3">
      <div className="flex min-w-0 flex-1 items-center text-xs">
        <span className="shrink-0 px-0.5 text-muted-foreground">{item.draft ? t("Draft", "下書き") : t("Attachment", "添付ファイル")}</span>
        <ChevronRight className="mx-1 size-3.5 shrink-0 text-muted-foreground/60" />
        <span className="min-w-0 truncate px-0.5 font-medium text-foreground">{item.name}</span>
        {item.storedFile && <span className="ml-2 shrink-0 text-muted-foreground">{fileSizeLabel(item.storedFile.sizeBytes)}</span>}
        {value && <span className="ml-2 shrink-0 text-muted-foreground">{attachmentSize(value)}</span>}
      </div>
      {actions}
    </div>
    {item.storedFile ? <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm">
      <File className="size-10 text-muted-foreground" />
      <span className="max-w-full break-all font-medium">{item.name}</span>
      <p className="text-muted-foreground">{t("The agent receives a path to a saved copy.", "エージェントには保存したコピーのパスが渡されます。")}</p>
    </div> : text !== undefined ? <pre className="hvc-chat-text-file min-h-0 overflow-auto whitespace-pre-wrap wrap-anywhere py-2 font-mono text-[length:var(--code-size)] leading-5">
      {lines && lines.length <= 4096
        ? lines.map((line, index) => <span className="relative block min-h-5 ps-[42px] pe-3" key={index} data-line={index + 1}>
          {line}{index < lines.length - 1 ? "\n" : ""}
        </span>) : text}
    </pre>
      : <p className="p-4 text-sm text-muted-foreground">{loading ? t("Loading attachment…", "添付を読み込み中…") : t("Attachment unavailable", "添付を利用できません")}</p>}
    {error && <p role="alert" className="p-3 text-sm text-destructive-foreground">{error}</p>}
  </div>;
  if (embedded) return content;
  if (image) return <ExpandedImage src={image} name={item.name} close={close} actions={tools}>
    {error && <p role="alert" className="text-white">{error}</p>}
  </ExpandedImage>;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup ref={popup} initialFocus={popup} className="h-[min(85vh,52rem)] max-w-4xl overflow-hidden" showCloseButton={false}>
      <DialogTitle className="sr-only">{item.name}</DialogTitle>
      {content}
    </DialogPopup>
  </Dialog>;
}
