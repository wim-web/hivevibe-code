// Adapted from T3 Code v0.1.16 ComposerStashBadge.tsx and ComposerStashMenu.tsx (MIT).
import { Bookmark, Check, File, FileText, RotateCcw } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { now, type Workspace } from "../domain";
import { t } from "../i18n";
import { relativeTime } from "../sidebar/model";
import { Button } from "../ui/button";
import { attachmentImage } from "./attachments";
import { ComposerBanner as Banner } from "./ComposerBanner";
import { ComposerCommandMenuLayer } from "./ComposerCommandMenuLayer";

type Entries = NonNullable<Workspace["stashedPrompts"]>;
interface Props {
  entries: Entries;
  limits?: ReactNode;
  /** Set while the thread is settled. */
  unsettle?: () => void;
  anchor: HTMLElement | null;
  statuses: string[];
  open: boolean;
  enabled: boolean;
  setOpen(open: boolean): void;
  restore(id: string): void;
  remove(id: string): void;
}

function snippet(entry: Entries[number]) {
  const text = Array.from(entry.prompt.trim().replace(/\s+/g, " "));
  if (text.length) return text.slice(0, 90).join("") + (text.length > 90 ? "…" : "");
  const count = entry.attachments.length;
  if (!count) return t("(empty)", "（空）");
  const images = entry.attachments.filter(item => item.payload?.mimeType.startsWith("image/")).length;
  const noun = images === count ? t("image", "画像") : images ? t("attachment", "添付ファイル") : t("file", "ファイル");
  return t("(" + count + " " + noun + (count === 1 ? "" : "s") + ")", "（" + noun + " " + count + "件）");
}

export function ComposerStash(props: Props) {
  const { entries, anchor, open, enabled, setOpen, statuses, limits, unsettle } = props;
  const count = entries.length;
  const previous = useRef(count);
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    if (count > previous.current) setPulse(key => key + 1);
    if (!count && previous.current && open) setOpen(false);
    previous.current = count;
  }, [count, open, setOpen]);
  return <>
    {(count > 0 || statuses.length > 0 || !!limits || !!unsettle) && <Banner.Dock
      className="grid grid-cols-[minmax(min-content,1fr)_minmax(0,max-content)_auto] gap-0 has-data-[composer-limits-panel]:px-(--chat-composer-drawer-inset)">
      {(statuses.length > 0 || unsettle) && <Banner.Column className="col-start-1 row-start-1 me-1.5">
        {statuses.length > 0 && <Banner.Attachment>
          <Banner.Root density="comfortable"><span className="block truncate px-2 text-muted-foreground" title={statuses.join("\n")}>
            {statuses.join(" · ")}
          </span></Banner.Root>
        </Banner.Attachment>}
        {unsettle && <Banner.Attachment><SettledBanner unsettle={unsettle} /></Banner.Attachment>}
      </Banner.Column>}
      {limits}
      {count > 0 && <Banner.Root density="comfortable" width="content" data-composer-shoulder-tab className="hvc-chat-stash col-start-3 row-start-1 ms-1.5">
        <Banner.Row render={<button type="button" data-slot="stash-badge" disabled={!enabled} />}
          data-prompt-stash-badge="true" aria-expanded={open}
          aria-label={t("Stashed prompts: " + count + ". Open stash.", "退避したプロンプト: " + count + "。退避一覧を開きます。")}
          className={"text-muted-foreground transition-colors duration-200 hover:text-foreground " +
            (!pulse ? "" : pulse % 2 ? "animate-stash-pulse-row-alt" : "animate-stash-pulse-row")}
          onPointerDown={event => event.preventDefault()} onClick={() => setOpen(!open)}>
          <Banner.Icon><Bookmark /></Banner.Icon>
          <Banner.Content className="whitespace-nowrap @max-[23rem]/composer-surface:sr-only">{t("Stash", "退避")}</Banner.Content>
          <Banner.Actions><Banner.Count key={pulse} className={pulse ? "animate-stash-pulse-count" : undefined}>{count}</Banner.Count></Banner.Actions>
        </Banner.Row>
      </Banner.Root>}
    </Banner.Dock>}
    {open && <ComposerCommandMenuLayer anchor={anchor} canOverflowTop><StashDrawer {...props} /></ComposerCommandMenuLayer>}
  </>;
}

// The limits and stash tabs share the row, so the hint gives way first and the button keeps its width.
function SettledBanner({ unsettle }: { unsettle: () => void }) {
  const hint = t("Send a message to make it active again", "メッセージを送ると進行中に戻ります");
  return <Banner.Root density="comfortable" width="content" className="w-full" data-testid="settled-banner">
    <Banner.Row className="grid-cols-[var(--composer-banner-icon-column)_minmax(min-content,1fr)_auto]">
      <Banner.Icon><Check /></Banner.Icon>
      <Banner.Content>
        <span className="flex-none whitespace-nowrap">{t("Settled", "対応済み")}</span>
        <span className="w-0 flex-1 truncate text-muted-foreground @max-[36rem]/composer-surface:hidden" title={hint}>{hint}</span>
      </Banner.Content>
      <Banner.Actions>
        <Button size="xs" variant="ghost" type="button" onPointerDown={event => event.preventDefault()} onClick={unsettle}>
          <RotateCcw />{t("Un-settle", "対応済みを解除")}</Button>
      </Banner.Actions>
    </Banner.Row>
  </Banner.Root>;
}

function StashDrawer({ entries, anchor, enabled, setOpen, restore, remove }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(entries[0]?.id);
  const active = entries.find(item => item.id === highlight) ?? entries[0];
  const close = () => { setOpen(false); anchor?.focus({ preventScroll: true }); };
  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    const drawer = panel.current;
    if (!drawer || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
    if (target instanceof Element && target !== document.body && !drawer.contains(target) &&
      !anchor?.contains(target) && !target.closest("[data-prompt-stash-badge]")) return;
    const modifier = event.ctrlKey || event.metaKey;
    const deleting = modifier && event.key === "Backspace";
    if (modifier && !deleting) return;
    const moving = event.key === "ArrowUp" || event.key === "ArrowDown";
    if (!moving && !deleting && event.key !== "Enter" && event.key !== "Escape") return;
    if (event.key === "Enter" && target instanceof Element && target.closest("button:not([data-stash-restore])")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") { close(); return; }
    if (!active || !enabled) return;
    if (moving) {
      const next = (entries.indexOf(active) + (event.key === "ArrowUp" ? -1 : 1) + entries.length) % entries.length;
      setHighlight(entries[next]?.id);
      const button = drawer.querySelectorAll<HTMLButtonElement>("[data-stash-restore]")[next];
      button?.scrollIntoView?.({ block: "nearest" });
      if (drawer.contains(document.activeElement)) button?.focus({ preventScroll: true });
    } else if (!event.repeat) {
      if (deleting) remove(active.id);
      else restore(active.id);
    }
  });
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Element && !panel.current?.contains(e.target) && !e.target.closest("[data-prompt-stash-badge]")) setOpen(false);
    };
    const key = (e: KeyboardEvent) => handleKey(e);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [setOpen]);

  const clock = now();
  return <Banner.Root ref={panel} tabIndex={-1} className="flex min-h-0 flex-col focus:outline-none after:shrink-0"
    data-composer-stash-drawer="true">
    <Banner.Row render={<button data-slot="stash-header" type="button" />} aria-label={t("Close stash", "退避一覧を閉じる")}
      aria-expanded="true" onPointerDown={event => event.preventDefault()} onClick={close}>
      <Banner.Icon><Bookmark /></Banner.Icon>
      <Banner.Content className="text-muted-foreground">{t("Stash", "退避")}</Banner.Content>
      <Banner.Actions><Banner.Count>{entries.length}</Banner.Count><Banner.ToggleIcon expanded /></Banner.Actions>
    </Banner.Row>
    <Banner.Scroll className="flex flex-col">
      <Banner.Children render={<ul role="list" />} aria-label={t("Stashed prompts", "退避したプロンプト")}>
        {!entries.length && <Banner.Row render={<li />}>
          <Banner.Icon><FileText /></Banner.Icon>
          <Banner.Content className="text-muted-foreground">{t("Nothing stashed yet.", "退避したプロンプトはありません。")}</Banner.Content>
        </Banner.Row>}
        {entries.map(entry => {
          const title = snippet(entry);
          const images = entry.attachments.flatMap(file => (file.payload && attachmentImage(file.payload)) || []);
          const fileCount = entry.attachments.length - images.length;
          return <Banner.Row key={entry.id} render={<li />} data-highlighted={active === entry || undefined}
            className="relative rounded-sm data-highlighted:bg-accent data-highlighted:text-accent-foreground"
            onMouseMove={() => setHighlight(entry.id)} onFocus={() => setHighlight(entry.id)}>
            <Banner.Icon><FileText /></Banner.Icon>
            <Banner.Content>
              <button type="button" data-slot="stash-restore" data-stash-restore={entry.id} dir="auto" disabled={!enabled}
                className="min-w-0 flex-1 cursor-pointer truncate text-start text-foreground/80 outline-none before:absolute before:inset-0 before:rounded-sm focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
                aria-label={t("Restore stashed prompt: ", "退避したプロンプトを復元: ") + title}
                onPointerDown={e => e.preventDefault()} onClick={() => restore(entry.id)}>{title}</button>
            </Banner.Content>
            <Banner.Actions>
              {!!images.length && <span className="flex shrink-0 -space-x-1.5">{images.slice(0, 3).map((image, i) =>
                <img key={i} alt="" src={image} className="size-4 rounded border border-border/70 object-cover" />)}</span>}
              {fileCount > 0 && <span className="flex shrink-0 items-center gap-1 text-muted-foreground"><File className="size-3" />{fileCount}</span>}
              <time className="shrink-0 text-muted-foreground tabular-nums max-sm:hidden">
                {clock - entry.createdAt < 60 ? t("just now", "たった今") : relativeTime(entry.createdAt, clock)}
              </time>
              <Banner.Dismiss className="z-10" disabled={!enabled} aria-label={t("Delete stashed prompt", "退避したプロンプトを削除")}
                onPointerDown={event => event.preventDefault()} onClick={() => remove(entry.id)} />
            </Banner.Actions>
          </Banner.Row>;
        })}
      </Banner.Children>
    </Banner.Scroll>
  </Banner.Root>;
}
