// Adapted from T3 Code v0.1.16, apps/web/src/components/chat/QueuedRunsControl.tsx (MIT).
import { ArrowUp, ChevronDown, ChevronUp, FileText, Pencil, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { ComposerAttachment, QueuedMessage, ThreadState } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { attachmentImage } from "./attachments";

interface Props {
  items: QueuedMessage[];
  delivery?: ThreadState["queueDelivery"];
  editing?: string;
  busy: boolean;
  canSend: boolean;
  canEdit: boolean;
  paused: boolean;
  open(attachment: ComposerAttachment): void;
  change(action: "queueSendNow" | "queueMoveFirst" | "queueRemove", queuedID: string): void;
  edit(item: QueuedMessage): void;
  cancel(): void;
}

function QueueAction({ title, label = title, icon: Icon, disabled, onClick }: {
  title: string; label?: string; icon: typeof X; disabled: boolean; onClick(): void;
}) {
  return <Tooltip>
    <TooltipTrigger render={<Button size="icon-xs" variant="ghost-muted" type="button" disabled={disabled}
      aria-label={label} onPointerDown={event => event.preventDefault()} onClick={onClick} />}>
      <Icon />
    </TooltipTrigger>
    <TooltipPopup>{title}</TooltipPopup>
  </Tooltip>;
}

const visibleRows = 3;

export function QueuedRunsControl({ items, delivery, editing, busy, canSend, canEdit, paused, change, edit, cancel, open }: Props) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const collapsible = items.length > visibleRows;
  const hiddenEdit = editing && items.slice(visibleRows - 1).some(item => item.id === editing);
  const showAll = expanded || !!hiddenEdit;
  const visible = collapsible && !showAll ? items.slice(0, visibleRows - 1) : items;
  useEffect(() => { if (!collapsible) setExpanded(false); }, [collapsible]);
  return <section className="hvc-chat-queue relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-6"
    aria-label={t("Queued messages", "キューに入ったメッセージ")}>
    <span className="sr-only" aria-live="polite">
      {t(items.length + " queued", items.length + " 件がキューに入っています")}{paused && t(" · Paused", "・一時停止中")}
    </span>
    <ol className="flex flex-col items-end gap-3" id={id}>
      {visible.map((item, i) => {
        const selected = editing === item.id;
        const status = delivery?.[item.id];
        const label = status === "accepted" ? t("Accepted · Waiting for the agent", "受付済み・エージェントの処理待ち")
          : status === "skipping" ? t("Skipping compaction…", "圧縮をスキップ中…")
          : status === "sending" ? t("Sending…", "送信中…") : undefined;
        return <li key={item.id} aria-posinset={i + 1} aria-setsize={items.length} aria-current={selected || undefined}
          aria-label={label ?? t("Queued message " + (i + 1) + " of " + items.length + ", not sent",
            "キュー内のメッセージ " + (i + 1) + "/" + items.length + "、未送信")}
          className="group/queued flex w-full flex-col items-end gap-1">
          <div className={"flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl border border-dashed px-3 py-2 text-sm " +
            (selected ? "border-primary/60 text-foreground" : "border-muted-foreground/40 text-muted-foreground")}>
            {!!item.attachments?.length && <span className="flex flex-wrap items-center gap-1">
              {item.attachments.map(file => {
                const src = file.payload && attachmentImage(file.payload);
                return <button key={file.id} data-slot="queue-attachment" className="size-8 cursor-pointer overflow-hidden rounded-md border"
                  type="button" aria-label={t("Preview " + file.name, file.name + " をプレビュー")} onClick={() => open(file)}>
                  {src ? <img src={src} alt={file.name} className="size-full object-cover" /> : <FileText className="mx-auto size-4" />}
                </button>;
              })}
            </span>}
            {item.text && <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>}
          </div>
          <div className="flex items-center gap-0.5 pe-1 text-xs text-muted-foreground">
            {label ? <span role="status" className="px-1">{label}</span> : selected ? <>
              <span className="px-1 text-foreground">{t("Editing in the composer", "入力欄で編集中")}</span>
              <Button size="xs" variant="ghost" type="button" disabled={busy} onClick={cancel}
                aria-label={t("Cancel editing queued message", "キュー内のメッセージの編集をキャンセル")}>
                {t("Cancel", "キャンセル")}
              </Button>
            </> : <>
              {i > 0 && <span className="flex opacity-0 transition-opacity duration-200 group-hover/queued:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                <QueueAction icon={ChevronUp} title={t("Move to front", "先頭へ移動")} disabled={busy || !!editing}
                  onClick={() => change("queueMoveFirst", item.id)} />
              </span>}
              {canSend && <Button size="xs" variant="ghost-muted" type="button" disabled={busy || !!editing}
                onPointerDown={event => event.preventDefault()} onClick={() => change("queueSendNow", item.id)}>
                <ArrowUp />{t("Send now", "今すぐ送信")}
              </Button>}
              <QueueAction icon={Pencil} title={t("Edit queued message", "キュー内のメッセージを編集")}
                disabled={!canEdit || !!editing} onClick={() => edit(item)} />
              <QueueAction icon={X} title={t("Remove from queue", "キューから削除")}
                label={t("Remove queued message", "キュー内のメッセージを削除")}
                disabled={busy} onClick={() => change("queueRemove", item.id)} />
            </>}
          </div>
        </li>;
      })}
    </ol>
    {collapsible && <Button size="xs" variant="ghost-muted" type="button" className="me-1 self-end" aria-expanded={showAll}
      aria-controls={id} disabled={!!hiddenEdit} onPointerDown={e => e.preventDefault()} onClick={() => setExpanded(!expanded)}>
      {showAll ? <ChevronUp /> : <ChevronDown />}
      {showAll ? t("Show fewer", "表示を減らす") : t("Show all " + items.length + " queued", "キュー内の " + items.length + " 件をすべて表示")}
    </Button>}
  </section>;
}
