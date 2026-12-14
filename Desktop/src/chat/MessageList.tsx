import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { ChatMessage } from "../domain";

// Adapted from T3 Code v0.1.16, apps/web/src/components/chat/MessagesTimeline.tsx (MIT).
export function messageType(item: ChatMessage) {
  const bucket = Math.max(0, Math.floor(Math.log2(item.text.length / 1000)));
  return bucket < 2 ? "message:" + item.role + ":" + bucket : "message:" + item.id;
}

const key = (item: ChatMessage) => item.id;
const maintainPosition = { data: true, size: true };
export const virtualizeAfter = 80;

export function pinnedRows(messages: ChatMessage[], selection: string[], target?: string) {
  const selected = new Set(selection);
  const first = selection.length ? messages.findIndex(m => selected.has(m.id)) : -1;
  const last = first < 0 ? -1 : messages.findLastIndex(m => selected.has(m.id));
  const indices = first < 0 ? [] : Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  const index = target ? messages.findIndex(m => m.id === target) : -1;
  if (index >= 0 && (index < first || index > last)) indices.push(index);
  return indices;
}

export function selectedMessageIDs(viewport: HTMLElement, range: Range | null) {
  if (!range?.intersectsNode(viewport)) return [];
  const selected: string[] = [];
  for (const row of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (row.dataset.messageId && range.intersectsNode(row)) selected.push(row.dataset.messageId);
  }
  return selected;
}

function useSelectedRows(viewport: HTMLElement | null) {
  const [ids, setIDs] = useState<string[]>([]);
  useEffect(() => {
    if (!viewport) return;
    const owner = viewport.ownerDocument;
    const update = () => {
      const selection = owner.getSelection();
      const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
      const next = selectedMessageIDs(viewport, range);
      setIDs(current => current.length === next.length && current.every((id, i) => id === next[i]) ? current : next);
    };
    owner.addEventListener("selectionchange", update);
    return () => {
      owner.removeEventListener("selectionchange", update);
      setIDs([]);
    };
  }, [viewport]);
  return ids;
}

export interface ScrollAnchor { id: string; top: number }

// T3 Code v0.1.16 apps/web/src/components/chat/useTimelinePositionRestore.ts
export function visibleAnchor(viewport: HTMLElement): ScrollAnchor | undefined {
  const bounds = viewport.getBoundingClientRect();
  let result: ScrollAnchor | undefined;
  for (const row of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const id = row.dataset.messageId;
    const { top, bottom } = row.getBoundingClientRect();
    if (!id || bottom <= bounds.top || top >= bounds.bottom) continue;
    const offset = top - bounds.top;
    if (!result || Math.abs(offset) < Math.abs(result.top)) result = { id, top: offset };
  }
  return result;
}

export type TimelineScroll = {
  viewport: HTMLElement | null;
  list: Ref<LegendListRef>;
  initialOffset?: number;
  anchor?: ScrollAnchor;
};

export function MessageList({ viewport, list, initialOffset, anchor, messages, target, render }: TimelineScroll & {
  messages: ChatMessage[];
  target?: string;
  render(message: ChatMessage, index: number): ReactNode;
}) {
  const [position] = useState(() => {
    if (!anchor || target) return;
    const index = messages.findIndex(message => message.id === anchor.id);
    if (index >= 0) return { index, viewPosition: 0, viewOffset: anchor.top };
  });
  const restored = useRef(false);
  const selected = useSelectedRows(viewport);
  const indices = useMemo(() => pinnedRows(messages, selected, target), [messages, selected, target]);
  return <LegendList<ChatMessage>
    ref={list}
    data={messages}
    keyExtractor={key}
    getItemType={messageType}
    scrollElement={viewport}
    estimatedItemSize={90}
    initialScrollAtEnd={!target && initialOffset === undefined}
    initialScrollIndex={position}
    initialScrollOffset={position || target ? undefined : initialOffset}
    onLoad={() => {
      if (restored.current || !position || !anchor || !viewport) return;
      restored.current = true;
      requestAnimationFrame(() => {
        if (!viewport.isConnected) return;
        const row = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-id]"))
          .find(node => node.dataset.messageId === anchor.id);
        if (row) viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.top;
      });
    }}
    dataVersion={indices.join(",")}
    alwaysRender={indices.length ? { indices } : undefined}
    maintainVisibleContentPosition={maintainPosition}
    extraData={render}
    renderItem={({ item, index }) => render(item, index)}
  />;
}
