import { useEffect, useEffectEvent, useRef, useState, type DragEvent } from "react";
import { Check, ImagePlus } from "lucide-react";
import type { Desktop } from "../bridge";
import { ChatDialog } from "../chat/ChatDialog";
import { appendAttachments, attachmentImage, imageMime, prepareAttachment } from "../chat/attachments";
import { maxAttachmentCount } from "../chat/contract";
import { newID, type ComposerAttachment, type Snapshot } from "../domain";
import { t } from "../i18n";
import { actionError } from "../ui/actionError";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { dropTargets, matches } from "./model";

type Batch = { id: string; files: File[]; threadID?: string };

function accepts(event: DragEvent) {
  return !event.defaultPrevented && !(event.target as Element).closest("[data-composer-surface],.tn-sidebar-thread") &&
    Array.from(event.dataTransfer.items ?? []).some(item => item.kind === "file" && /^image\/(png|jpeg)$/.test(item.type));
}

export function useImageInbox(bridge: Desktop) {
  const [pending, setPending] = useState<Batch[]>([]);
  const [over, setOver] = useState(false);
  useEffect(() => bridge.on("image", ({ bytes, name, threadID }) => {
    const file = new File([new Uint8Array(bytes)], name, { type: imageMime(bytes) });
    setPending(queue => [...queue, { id: newID(), files: [file], threadID }]);
  }), [bridge]);

  return {
    batch: pending[0],
    dismiss: () => setPending(queue => queue.slice(1)),
    over,
    handlers: {
      onDragOverCapture(event: DragEvent) {
        // Thread rows consume dragover before it bubbles back up to the window.
        if (over && (event.target as Element).closest(".tn-sidebar-thread")) setOver(false);
      },
      onDragOver(event: DragEvent) {
        const allow = accepts(event);
        setOver(allow);
        if (!allow) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      },
      onDragLeave(event: DragEvent) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false);
      },
      onDropCapture() { setOver(false); },
      onDrop(event: DragEvent) {
        if (!accepts(event)) return;
        event.preventDefault();
        const files = Array.from(event.dataTransfer.files).filter(file => /^image\/(png|jpeg)$/.test(file.type));
        if (files.length) setPending(queue => [...queue, { id: newID(), files }]);
      },
    },
  };
}

export function ImageInbox({ batch, snapshot, bridge, dismiss, attached }: {
  batch: Batch; snapshot: Snapshot; bridge: Desktop; dismiss(): void; attached(threadID: string): void;
}) {
  const [images, setImages] = useState<ComposerAttachment[]>([]);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<string>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const running = useRef(false);

  async function attach(threadID: string, files: ComposerAttachment[]) {
    if (running.current) return;
    running.current = true;
    setSaving(true);
    try {
      await bridge.workspace({ action: "attachImages", threadID, images: files });
      attached(threadID);
      dismiss();
    } catch (reason) {
      setError(actionError(reason));
      running.current = false;
      setSaving(false);
    }
  }

  const prepared = useEffectEvent((files: ComposerAttachment[]) => {
    setImages(files);
    if (batch.threadID) void attach(batch.threadID, files);
  });

  useEffect(() => {
    let live = true;
    async function prepare() {
      if (batch.files.length > maxAttachmentCount) throw new Error(t("Attach up to 100 files.", "添付できるファイルは100個までです。"));
      let result: ComposerAttachment[] = [];
      for (const file of batch.files) {
        const image = await prepareAttachment(file, true);
        if (!live) return;
        result = appendAttachments(result, [image]);
      }
      prepared(result);
    }
    void prepare().catch(reason => { if (live) setError(actionError(reason)); });
    return () => { live = false; };
  }, [batch]);

  if (batch.threadID && !error) return null;
  const choices = dropTargets(snapshot).filter(item => matches(item, query));
  const selected = choices.find(choice => choice.threadID === target);
  return <ChatDialog title={t("Choose a thread", "添付先のスレッドを選択")} onClose={() => { if (!running.current) dismiss(); }}
    actions={<>
      <Button variant="outline" disabled={saving} onClick={dismiss}>{t("Cancel", "キャンセル")}</Button>
      <Button disabled={!selected || !images.length || saving} onClick={() => selected && void attach(selected.threadID, images)}>
        {t("Attach", "添付する")}
      </Button>
    </>}>
    <div className="flex items-center gap-2 overflow-x-auto">
      {images.map(image => <img key={image.id} className="h-16 max-w-32 rounded-lg border object-contain"
        src={image.payload && attachmentImage(image.payload)} alt={image.name} />)}
      {!images.length && !error && <ImagePlus size={20} />}
    </div>
    {error && <p role="alert">{error}</p>}
    <Input nativeInput type="search" placeholder={t("Search threads or projects", "スレッド・プロジェクトを検索")}
      value={query} onChange={event => { setQuery(event.target.value); setTarget(undefined); }}/>
    <div className="max-h-[38vh] overflow-y-auto">
      {choices.map(item => <button key={item.threadID} type="button" aria-pressed={item.threadID === target}
        className="flex! w-full items-center justify-start! gap-3! rounded-lg px-3! py-2! text-start aria-pressed:bg-accent"
        onClick={() => setTarget(item.threadID)}>
        <span className="min-w-0 flex-1"><span className="block truncate text-foreground">{item.title}</span>
          <span className="block truncate text-xs">{item.project}</span></span>
        {item.threadID === target && <Check size={16} />}
      </button>)}
      {!choices.length && <p>{t("No matching threads that accept images.", "画像を添付できるスレッドがありません。")}</p>}
    </div>
  </ChatDialog>;
}
