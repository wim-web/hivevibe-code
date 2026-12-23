import { useEffect, useEffectEvent, useRef, useState, type DragEvent } from "react";
import { ArrowLeft, Check, ChevronRight, Folder, ImagePlus, MessageSquareDashed, Plus } from "lucide-react";
import type { Desktop } from "../bridge";
import { ChatDialog } from "../chat/ChatDialog";
import { appendAttachments, attachmentImage, imageMime, prepareAttachment } from "../chat/attachments";
import { maxAttachmentCount } from "../chat/contract";
import { newID, type ComposerAttachment, type Snapshot } from "../domain";
import { t } from "../i18n";
import { actionError } from "../ui/actionError";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { captureTargets, search, targetKey, type Target } from "./model";

type Batch = { id: string; files: File[]; target?: Target };

function accepts(event: DragEvent) {
  return !event.defaultPrevented && !(event.target as Element).closest("[data-composer-surface],.hvc-sidebar-thread") &&
    Array.from(event.dataTransfer.items ?? []).some(item => item.kind === "file" && /^image\/(png|jpeg)$/.test(item.type));
}

export function useImageInbox(bridge: Desktop) {
  const [pending, setPending] = useState<Batch[]>([]);
  const [over, setOver] = useState(false);
  useEffect(() => bridge.on("image", ({ bytes, name, target }) => {
    const file = new File([new Uint8Array(bytes)], name, { type: imageMime(bytes) });
    setPending(queue => [...queue, { id: newID(), files: [file], target }]);
  }), [bridge]);

  return {
    batch: pending[0],
    dismiss: () => setPending(queue => queue.slice(1)),
    over,
    handlers: {
      onDragOverCapture(event: DragEvent) {
        // Thread rows consume dragover before it bubbles back up to the window.
        if (over && (event.target as Element).closest(".hvc-sidebar-thread")) setOver(false);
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
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<string>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const running = useRef(false);

  async function attach(target: Target, files: ComposerAttachment[]) {
    if (running.current) return;
    running.current = true;
    setSaving(true);
    try {
      const started = "projectID" in target ? await bridge.workspace({ action: "new", projectID: target.projectID }) : undefined;
      const threadID = "threadID" in target ? target.threadID : started?.type === "done" && started.threadID;
      if (!threadID) throw new Error(t("Could not start a new thread.", "新しいスレッドを作成できませんでした。"));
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
    if (batch.target) void attach(batch.target, files);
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

  if (batch.target && !error) return null;
  const { threads, starts } = captureTargets([{ windowID: 0, snapshot }]);
  const starting = picking || !threads.length;
  const choices = search(starting ? starts : threads, query);
  const showList = (projects: boolean) => { setPicking(projects); setQuery(""); setTarget(undefined); };
  const selected = choices.find(choice => targetKey(choice.target) === target);
  return <ChatDialog title={starting ? t("Choose a project for the new thread", "新しいスレッドのプロジェクトを選択") : t("Choose a thread", "添付先のスレッドを選択")} onClose={() => { if (!running.current) dismiss(); }}
    actions={<>
      <Button variant="outline" disabled={saving} onClick={dismiss}>{t("Cancel", "キャンセル")}</Button>
      <Button disabled={!selected || !images.length || saving} onClick={() => selected && void attach(selected.target, images)}>
        {t("Attach", "添付する")}
      </Button>
    </>}>
    <div className="flex items-center gap-2 overflow-x-auto">
      {images.map(image => <img key={image.id} className="h-16 max-w-32 rounded-lg border object-contain"
        src={image.payload && attachmentImage(image.payload)} alt={image.name} />)}
      {!images.length && !error && <ImagePlus size={20} />}
    </div>
    {error && <p role="alert">{error}</p>}
    <Input nativeInput type="search" placeholder={starting ? t("Search projects", "プロジェクトを検索") : t("Search threads", "スレッドを検索")}
      value={query} onChange={event => { setQuery(event.target.value); setTarget(undefined); }}/>
    <div className="max-h-[38vh] overflow-y-auto">
      {choices.map(item => <button key={targetKey(item.target)} type="button" aria-pressed={item === selected}
        className="flex! w-full items-center justify-start! gap-3! rounded-lg px-3! py-2! text-start aria-pressed:bg-accent"
        onClick={() => setTarget(targetKey(item.target))}>
        {starting && (item.projectless ? <MessageSquareDashed size={16} /> : <Folder size={16} />)}
        <span className="min-w-0 flex-1"><span className="block truncate text-foreground">{starting ? item.project : item.title}</span>
          {!starting && <span className="block truncate text-xs">{item.project}</span>}</span>
        {item === selected && <Check size={16} />}
      </button>)}
      {!choices.length && (starting || query) && <p>{t("No matches.", "一致するものがありません。")}</p>}
    </div>
    {threads.length > 0 && <button type="button" className="flex! w-full items-center justify-start! gap-3! rounded-lg px-3! py-2! text-start text-foreground"
      onClick={() => showList(!starting)}>
      {starting ? <><ArrowLeft size={16} />{t("Back to threads", "スレッドの一覧に戻る")}</>
        : <><Plus size={16} /><span className="flex-1">{t("New thread", "新しいスレッド")}</span><ChevronRight size={16} /></>}
    </button>}
  </ChatDialog>;
}
