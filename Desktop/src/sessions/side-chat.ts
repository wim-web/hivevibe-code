import type { ChatMessage, ComposerAttachment } from "../domain";

const contextLimit = 8_000;
const referenceLimit = 64 * 1024;
const framing = "You are in a side chat beside the main thread. Answer the user's question without continuing the main thread's task.";
const header = framing + "\n\nMain thread activity since this side chat's starting point:\n";

function excerpt(messages: readonly ChatMessage[], byteLimit: number): string {
  let remaining = byteLimit;
  const lines: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message?.text || message.incompleteReply === "interrupted") continue;
    const prefix = message.role === "user" ? "User: " : "Assistant: ";
    remaining -= Buffer.byteLength(prefix) + 2;
    if (remaining <= 0) break;
    const bytes = Buffer.from(message.text);
    let start = Math.max(bytes.length - remaining, 0);
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
    const text = bytes.toString("utf8", start).replaceAll("\0", "?");
    lines.push(prefix + text);
    remaining -= Buffer.byteLength(text);
  }
  return lines.reverse().join("\n\n");
}

export function sideChatContext(messages: readonly ChatMessage[], cutoff?: string): string {
  const start = cutoff ? messages.findIndex(({ id }) => id === cutoff) + 1 : 0;
  const text = excerpt(messages.slice(start), contextLimit - Buffer.byteLength(header));
  return text ? header + text : framing;
}

export function sideChatReference(title: string, id: string, messages: readonly ChatMessage[]): ComposerAttachment {
  return {
    id, name: "Side chat: " + title, sideChatReference: true,
    payload: { mimeType: "text/plain", data: Buffer.from(excerpt(messages, referenceLimit)).toString("base64") },
  };
}
