import { describe, expect, it } from "vitest";
import { appendAttachments, attachmentText, prepareAttachment, pastedText } from "./attachments";
import { chatRequest, maxDraftLength, maxTextAttachmentBytes } from "./contract";
import { detectTrigger, enterAction, findHits, replaceTrigger, sharedPromptURL } from "./logic";

describe("chat IPC", () => {
  it("requires known actions, scoped IDs, and nonempty submissions", () => {
    const request = { action: "send", threadID: "thread", text: "hello", attachments: [], mode: "send" };
    expect(chatRequest.parse(request)).toEqual(request);
    expect(chatRequest.safeParse({ ...request, path: "/etc/passwd" }).success).toBe(false);
    expect(chatRequest.safeParse({ ...request, text: " " }).success).toBe(false);
    expect(chatRequest.safeParse({ ...request, text: "x".repeat(maxDraftLength + 1) }).success).toBe(false);
    expect(chatRequest.safeParse({ ...request, threadID: "" }).success).toBe(false);
  });

  it("rejects unsupported types, oversized text and duplicate attachments", () => {
    const attachment = { id: "a", name: "a.txt", payload: { mimeType: "text/plain", data: "d29yZA==" } };
    const draft = { action: "draft", threadID: "thread", text: "", attachments: [attachment] };
    expect(chatRequest.safeParse(draft).success).toBe(true);
    expect(chatRequest.safeParse({ ...draft, attachments: [attachment, attachment] }).success).toBe(false);
    for (const payload of [
      { mimeType: "text/html", data: "d29yZA==" },
      { mimeType: "text/plain", data: "?" },
      { mimeType: "text/plain", data: Buffer.alloc(maxTextAttachmentBytes + 1).toString("base64") },
    ]) expect(chatRequest.safeParse({ ...draft, attachments: [{ ...attachment, payload }] }).success).toBe(false);
  });

  it("accepts structured question replies without mixing in arbitrary text or paths", () => {
    const request = { action: "question", threadID: "thread", turnID: "turn", requestID: "question" };
    expect(chatRequest.safeParse({ ...request, reply: { decision: "save", values: [" key "] } }).success).toBe(true);
    expect(chatRequest.safeParse({ ...request, reply: { decision: "save", files: ["/chosen"] } }).success).toBe(false);
    expect(chatRequest.safeParse({ ...request, reply: { decision: "answer",
      answers: [{ questionID: "q", kind: "options", selected: [0, 0] }] } }).success).toBe(false);
  });
});

describe("composer text", () => {
  it("distinguishes mentions and slash commands from money and absolute paths", () => {
    expect(detectTrigger("日本語 @Sources", 12)?.query).toBe("Sources");
    expect(detectTrigger("open /tmp/file", 9)).toBeUndefined();
    expect(detectTrigger("it costs $10k", 13)).toBeUndefined();
    expect(detectTrigger("try ($claude", 12)).toBeUndefined();
    expect(detectTrigger("€deploy", 7)?.query).toBe("deploy");
    expect(detectTrigger("see (#42", 8)?.kind).toBe("pull-request");
    const text = "see @folDR then";
    const trigger = detectTrigger(text, 8);
    expect(trigger && replaceTrigger(text, trigger, "[folder](./folder)").text).toBe("see [folder](./folder) then");
  });

  it("preserves the configured send and alternate follow-up shortcuts", () => {
    expect(enterAction("enter", "x", { modifier: false, shift: false, followUp: false })).toBe("primary");
    expect(enterAction("enter", "x", { modifier: false, shift: true, followUp: true })).toBeUndefined();
    expect(enterAction("enter", "x", { modifier: true, shift: false, followUp: true })).toBe("alternate");
    expect(enterAction("mod-enter-multiline", "x\ny", { modifier: false, shift: false, followUp: true })).toBeUndefined();
    expect(enterAction("mod-enter-multiline", "x\ny", { modifier: true, shift: true, followUp: true })).toBe("alternate");
    expect(enterAction("mod-enter", "x", { modifier: true, shift: false, followUp: false })).toBe("primary");
  });

  it("finds case-insensitive literal occurrences including link labels", () => {
    expect(findHits([{ id: "one", role: "assistant", text: "**A+B** and [a+b](https://x.invalid)" }], "a+b"))
      .toEqual([{ id: "one", occurrence: 0 }, { id: "one", occurrence: 1 }]);
    expect(sharedPromptURL("a & 日本語")).toContain("prompt=");
    expect(sharedPromptURL(" ")).toBeUndefined();
    expect(sharedPromptURL("a".repeat(8_001))).toBeUndefined();
  });
});

describe("draft attachments", () => {
  it("counts paste threshold in UTF-8 bytes and preserves the exact text", () => {
    const text = "日".repeat(11_000);
    const item = pastedText(text);
    expect(item?.payload && attachmentText(item.payload)).toBe(text);
    expect(pastedText("a".repeat(32_767))).toBeUndefined();
    expect(pastedText("a".repeat(65_537))).toBeUndefined();
  });

  it("keeps small UTF-8 files inline and stages binary files and larger text by key", async () => {
    const file = new File(["こんばんは"], "notes.txt", { type: "text/plain" });
    const prepared = await prepareAttachment(file, false);
    expect(prepared.payload && attachmentText(prepared.payload)).toBe("こんばんは");
    await expect(prepareAttachment(new File([""], "empty"), true)).rejects.toThrow("empty");
    const store = async (file: File) => ({ key: crypto.randomUUID(), sizeBytes: file.size });
    for (const source of [
      new File([new Uint8Array([0, 7, 34])], "binary"),
      new File(["%PDF-1.4"], "test.pdf"),
      new File(["a".repeat(maxTextAttachmentBytes + 1)], "large.log"),
      new File([new Uint8Array([80, 75, 3, 4, 0])], "test.zip", { type: "application/zip" }),
    ]) {
      const item = await prepareAttachment(source, false, store);
      expect(item.payload).toBeUndefined();
      expect(item.storedFile?.sizeBytes).toBe(source.size);
      expect(item.name).toBe(source.name);
    }
  });

  it("restricts file references to generated keys up to 2 GB outside the inline byte budget", () => {
    const item = { id: "file", name: "test.zip", storedFile: { key: crypto.randomUUID() + ".zip", sizeBytes: 2 * 1024 ** 3 } };
    const send = { action: "send", threadID: "thread", text: "", mode: "send", attachments: appendAttachments([], [item]) };
    expect(chatRequest.parse(send)).toEqual(send);
    for (const storedFile of [
      { ...item.storedFile, sizeBytes: item.storedFile.sizeBytes + 1 },
      { ...item.storedFile, key: "../secret" }, { ...item.storedFile, path: "/tmp/secret" },
    ]) expect(chatRequest.safeParse({ ...send, attachments: [{ ...item, storedFile }] }).success).toBe(false);
    expect(chatRequest.safeParse({ ...send, attachments: [{ ...item, payload: { mimeType: "text/plain", data: "YQ==" } }] }).success).toBe(false);
  });
});
