export type ChatShortcut = "find" | "stash" | "sendAlternate";
export const chatShortcutEvent = "hvc:chat-shortcut";

export function dispatchChatShortcut(shortcut: ChatShortcut) {
  const target = document.activeElement ?? document;
  return !target.dispatchEvent(new CustomEvent<ChatShortcut>(chatShortcutEvent, {
    detail: shortcut, bubbles: true, cancelable: true,
  }));
}
