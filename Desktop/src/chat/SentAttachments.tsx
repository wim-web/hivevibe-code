// Adapted from T3 Code v0.1.16, components/chat/TimelineUserMessageRow.tsx and contextChipParts.tsx (MIT).
import { useEffect, useRef, useState } from "react";
import { Download, Paperclip, Quote } from "lucide-react";
import type { ChatMessage } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { ContextChip, ContextChipLabel } from "../ui/ContextChip";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { attachmentImage, fileSizeLabel } from "./attachments";
import type { AttachmentPreviewItem } from "./AttachmentPreview";
import { middleTruncateAttachmentName } from "./composerInlineChip";

export interface SentFile {
  attachment: NonNullable<ChatMessage["attachments"]>[number];
  preview: AttachmentPreviewItem;
}

type Open = (item: AttachmentPreviewItem) => void;

const previewLabel = (name: string) => t("Preview " + name, name + " をプレビュー");

// The card shows bytes, while the inline chip rounds up to whole KB, like the draft editor.
function fileSize(bytes: number) {
  if (bytes >= 1024 ** 2) return fileSizeLabel(bytes);
  if (bytes < 1024) return bytes + " B";
  const kb = bytes / 1024;
  return kb.toFixed(Number(kb.toFixed(2)) < 10 ? 2 : 1) + " KB";
}

export function SentFileChip({ file, open }: { file: SentFile; open: Open }) {
  const { name, sizeBytes } = file.attachment;
  const size = sizeBytes != null ? fileSizeLabel(sizeBytes) : undefined;
  const label = [t("File attachment", "添付ファイル"), name, size].filter(Boolean).join(t(", ", "、"));
  return <Tooltip>
    <TooltipTrigger data-slot="context-chip" render={
      <ContextChip render={<button type="button" />} aria-label={label} onClick={() => open(file.preview)}>
        {file.attachment.messageQuote ? <Quote/> : <Paperclip />}
        <ContextChipLabel>{middleTruncateAttachmentName(name)}</ContextChipLabel>
      </ContextChip>
    } />
    <TooltipPopup className="whitespace-pre-wrap">{[name, size].filter(Boolean).join("\n")}</TooltipPopup>
  </Tooltip>;
}

function SentFileCard({ file, open, last }: { file: SentFile; open: Open; last: boolean }) {
  const { name, sizeBytes, hasText } = file.attachment;
  const { save } = file.preview;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const download = t("Download " + name, name + " をダウンロード");
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase() ?? t("File", "ファイル");
  return <>
    <div className={cn("flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground", last && "rounded-br-md")}>
      <button type="button" data-slot="sent-file-preview" aria-label={previewLabel(name)} onClick={() => open(file.preview)}
        className="group/file focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60">
          {file.attachment.messageQuote ? <Quote size={16}/> : <PierreEntryIcon pathValue={name} kind="file" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium group-hover/file:underline">{name}</span>
          <span className="block text-xs text-muted-foreground tabular-nums">
            {extension}{sizeBytes != null && " · " + fileSize(sizeBytes)}
          </span>
        </span>
      </button>
      {save && (hasText || file.attachment.storedFile) && <Tooltip>
        <TooltipTrigger render={<Button size="icon-xs" variant="ghost-muted" aria-label={download} disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            try { await save(); }
            catch { setError(t("Could not save the attachment.", "添付を保存できませんでした。")); }
            finally { setBusy(false); }
          }} />}><Download /></TooltipTrigger>
        <TooltipPopup>{download}</TooltipPopup>
      </Tooltip>}
    </div>
    {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
  </>;
}

export function SentFileCards({ files, open, withText }: { files: SentFile[]; open: Open; withText: boolean }) {
  return <div className="flex max-w-[80%] flex-col items-end gap-1" data-slot="sent-file-cards">
    {files.map((file, index) => <SentFileCard key={file.attachment.id} file={file} open={open} last={withText && index === files.length - 1} />)}
  </div>;
}

const mediaEdge = "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

export function SentImages({ files, open, withText }: { files: SentFile[]; open: Open; withText: boolean }) {
  const count = files.length;
  const frame = cn(mediaEdge, "overflow-hidden rounded-2xl", withText && "rounded-br-md");
  return <div className="flex max-w-[80%] justify-end" data-slot="sent-images">
    <div className={cn("grid max-w-full", count > 1 && [frame,
      "w-80 gap-px bg-black/9 dark:bg-white/12",
      count === 2 ? "auto-rows-[12rem] grid-cols-2"
        : count === 3 ? "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]" : "auto-rows-[6rem] grid-cols-2",
    ])}>
      {files.map((file, index) => <div key={file.attachment.id} className={cn("bg-background/70", count === 1 ? frame :
        ["overflow-hidden bg-background", count === 3 && index === 0 && "row-span-2",
          count > 3 && count % 2 === 1 && index === count - 1 && "col-span-2"])}>
        <SentImage file={file} open={open} lone={count === 1} />
      </div>)}
    </div>
  </div>;
}

function SentImage({ file, open, lone }: { file: SentFile; open: Open; lone: boolean }) {
  const { attachment, preview } = file;
  const { load } = preview;
  const [src, setSrc] = useState<string>();
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!load || !ref.current) return;
    let active = true;
    const read = () => void load().then(value => {
      if (active && value) setSrc(attachmentImage(value));
    }, () => {});
    if (typeof IntersectionObserver !== "function") {
      read();
      return () => { active = false; };
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      read();
    }, { rootMargin: "200px" });
    observer.observe(ref.current);
    return () => { active = false; observer.disconnect(); };
  }, [load]);
  return <button ref={ref} type="button" data-slot="sent-image" aria-label={previewLabel(attachment.name)}
    onClick={() => open(preview)} className="block h-full w-full cursor-zoom-in">
    {src ? <img src={src} alt={attachment.name} decoding="async" loading="lazy"
      className={cn("block transform-gpu", lone ? "h-48 w-auto min-w-24 max-w-full object-contain" : "size-full object-cover")} />
      : <span className={cn("flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground/70",
        lone ? "h-48 w-64 max-w-full" : "h-full")}>{attachment.name}</span>}
  </button>;
}
