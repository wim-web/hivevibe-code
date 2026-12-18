import { maxTextAttachmentBytes } from "../chat/contract";
import { displayAssistant } from "../chat/logic";
import { newID, type ChatMessage, type ComposerAttachment, type Conversation } from "../domain";
import { t } from "../i18n";

export function quoteAttachments(thread: Conversation, messages: ChatMessage[], messageIDs: string[], sideChatID?: string): ComposerAttachment[] {
  const side = thread.sideChats?.find(s => s.id === sideChatID);
  const ids = new Set(messageIDs);
  const selected = messages.filter(message => ids.has(message.id));
  if ((sideChatID && !side) || !ids.size || ids.size !== messageIDs.length || selected.length !== ids.size) {
    throw new Error(t("The selected messages are no longer available.", "選択したメッセージは引用できません。"));
  }
  const title = (side?.title ?? thread.title).replaceAll("\0", "").slice(0, 512);
  return selected.map(message => {
    if (!message.text.trim() || message.widget || message.isProgress || message.idleCompaction) {
      throw new Error(t("This message is no longer available.", "このメッセージは引用できません。"));
    }
    const user = message.role === "user";
    const body = user ? message.text : displayAssistant(message.text, false);
    if (!body.trim() || Buffer.byteLength(body) > maxTextAttachmentBytes || body.includes("\0")) {
      throw new Error(t("Quote a text message of 64 KB or less.", "引用できるのは64 KB以下のテキストです。"));
    }
    return {
      id: newID(), messageQuote: { threadID: thread.id, sideChatID, messageID: message.id },
      name: t(`Quote · ${title} · ${user ? "You" : "Assistant"}`, `引用 · ${title} · ${user ? "あなた" : "アシスタント"}`),
      payload: { mimeType: "text/plain", data: Buffer.from(body).toString("base64") },
    };
  });
}
