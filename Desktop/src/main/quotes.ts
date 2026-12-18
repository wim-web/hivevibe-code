import { maxAttachmentCount, maxTextAttachmentBytes } from "../chat/contract";
import { displayAssistant } from "../chat/logic";
import { newID, type ChatMessage, type ComposerAttachment, type Conversation } from "../domain";
import { t } from "../i18n";

function quoteText(message: ChatMessage) {
  if (message.widget || message.isProgress || message.idleCompaction || !message.text.trim()) return "";
  return message.role === "user" ? message.text : displayAssistant(message.text, false);
}

export function threadQuoteAttachments(thread: Conversation, messages: ChatMessage[]): ComposerAttachment[] {
  const title = thread.title.replaceAll("\0", "").slice(0, 512);
  const lines: string[] = [];
  let bytes = 0;
  for (const message of messages) {
    const text = quoteText(message);
    if (!text.trim()) continue;
    if (text.includes("\0")) throw new Error(t("This thread contains invalid text.", "このスレッドに引用できない文字が含まれています。"));
    const role = message.role === "user" ? t("You", "あなた") : t("Assistant", "アシスタント");
    const line = role + "\n" + text;
    bytes += Buffer.byteLength(line) + (lines.length ? 2 : 0);
    if (bytes > maxAttachmentCount * maxTextAttachmentBytes) {
      throw new Error(t("This thread is too long. Quote individual messages instead.", "スレッドが長すぎます。必要なメッセージを選んで引用してください。"));
    }
    lines.push(line);
  }
  if (!lines.length) throw new Error(t("No messages to quote in this thread.", "このスレッドに引用できるメッセージがありません。"));

  // The provider accepts 64 KiB per text attachment. Never split a UTF-8 code point.
  const body = Buffer.from(lines.join("\n\n"));
  const parts: Buffer[] = [];
  for (let start = 0; start < body.length;) {
    let end = Math.min(start + maxTextAttachmentBytes, body.length);
    while (end < body.length && (body[end]! & 0xc0) === 0x80) end--;
    parts.push(body.subarray(start, end));
    start = end;
  }
  return parts.map((part, index) => ({
    id: newID(), messageQuote: { threadID: thread.id, messageID: null },
    name: t(`Quote · ${title} · Entire thread`, `引用 · ${title} · スレッド全体`) +
      (parts.length > 1 ? ` (${index + 1}/${parts.length})` : ""),
    payload: { mimeType: "text/plain", data: part.toString("base64") },
  }));
}

export function quoteAttachments(thread: Conversation, messages: ChatMessage[], messageIDs: string[], sideChatID?: string): ComposerAttachment[] {
  const side = thread.sideChats?.find(s => s.id === sideChatID);
  const ids = new Set(messageIDs);
  const selected = messages.filter(message => ids.has(message.id));
  if ((sideChatID && !side) || !ids.size || ids.size !== messageIDs.length || selected.length !== ids.size) {
    throw new Error(t("The selected messages are no longer available.", "選択したメッセージは引用できません。"));
  }
  const title = (side?.title ?? thread.title).replaceAll("\0", "").slice(0, 512);
  return selected.map(message => {
    const body = quoteText(message);
    if (!body.trim()) throw new Error(t("This message is no longer available.", "このメッセージは引用できません。"));
    const user = message.role === "user";
    if (Buffer.byteLength(body) > maxTextAttachmentBytes || body.includes("\0")) {
      throw new Error(t("Quote a text message of 64 KB or less.", "引用できるのは64 KB以下のテキストです。"));
    }
    return {
      id: newID(), messageQuote: { threadID: thread.id, sideChatID, messageID: message.id },
      name: t(`Quote · ${title} · ${user ? "You" : "Assistant"}`, `引用 · ${title} · ${user ? "あなた" : "アシスタント"}`),
      payload: { mimeType: "text/plain", data: Buffer.from(body).toString("base64") },
    };
  });
}
