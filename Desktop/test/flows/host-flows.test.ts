import { storeAttachment } from "../../src/main/attachments";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { localAccount } from "../../../scripts/fixtures/local-pi-account.mjs";
import { selected } from "../../src/domain";
import { sidebarRows } from "../../src/threads";
import { bundleHost, fixture, textAttachment, waitFor } from "./fixture";

async function permitsLoopback() {
  const server = createServer();
  return new Promise<boolean>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EACCES" || error.code === "EPERM") resolve(false);
      else reject(error);
    });
    server.listen(0, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const hasLoopback = await permitsLoopback();

describe.runIf(hasLoopback)("headless desktop with a saved workspace and a synthetic Codex CLI", () => {
  let bundle: Awaited<ReturnType<typeof bundleHost>>;
  let app: ReturnType<typeof fixture>;

  beforeAll(async () => { bundle = await bundleHost(); });
  beforeEach(() => { app = fixture(bundle); });
  afterEach(async () => { await app?.close(); });
  afterAll(() => { bundle?.close(); });

  function threadState(owner = app.threadID) { return app.snapshot().threads[owner]; }
  const ready = (owner = app.threadID) => waitFor(() =>
    expect(threadState(owner)).toMatchObject({ phase: "idle", sessionReady: true }));
  const texts = (owner = app.threadID) => app.messages(owner).map(({ text }) => text);
  const prompts = (owner = app.threadID) => app.messages(owner).filter(({ role }) => role === "user").map(({ text }) => text);
  const selection = () => selected(app.snapshot().workspace).thread?.id;

  test("exports a text draft by id within its own thread, rejecting missing and cross-thread references", async () => {
    const { threadID, otherID, attachment } = app;
    const save = { action: "saveDraftFile", threadID, attachmentID: attachment.id } as const;
    await ready();
    await expect(app.api.workspace({ ...save, threadID: otherID })).rejects.toThrow("unavailable");
    await expect(app.api.workspace({ ...save, sideChatID: randomUUID() })).rejects.toThrow("unavailable");
    await app.api.workspace(save);
    expect(app.savedFiles).toEqual([{ name: attachment.name, bytes: Buffer.from(attachment.payload!.data, "base64") }]);
    await app.chat({ action: "draft", text: "Updated", attachments: [] });
    await expect(app.api.workspace(save)).rejects.toThrow("unavailable");
  });

  test("sends a private ZIP copy by path, then exports and rewinds after a restart", async () => {
    await ready();
    const { workspaceRoot, projectPath, threadID } = app;
    const bytes = Buffer.from("504b0506" + "00".repeat(18), "hex");
    const name = "資料 1.zip";
    const source = join(projectPath, name);
    writeFileSync(source, bytes);
    const storedFile = await storeAttachment(workspaceRoot, name, source);
    const item = { id: randomUUID().toUpperCase(), name, storedFile };
    writeFileSync(source, "changed");
    await app.chat({ action: "draft", text: "", attachments: [item] });
    await app.stop();
    app.start();
    await ready();
    expect(app.thread().composerAttachments).toEqual([item]);
    await app.api.workspace({ action: "saveDraftFile", threadID, attachmentID: item.id });
    await app.send("", { attachments: [item] });
    await waitFor(() => expect(app.messages()).toHaveLength(2));
    await ready();
    const path = join(workspaceRoot, "attachments", storedFile.key);
    expect(readFileSync(path)).toEqual(bytes);
    const wire = JSON.stringify(app.wire("turn/start"));
    expect(wire).toContain(path);
    expect(wire).not.toContain(source);
    expect(wire).not.toContain(bytes.toString("base64"));
    await app.stop();
    app.start();
    await app.api.workspace({ action: "select", threadID });
    await ready();
    expect(app.messages()[0]).toMatchObject({ text: "", attachments: [{ ...item, sizeBytes: bytes.length }] });
    const messageID = app.messages()[0]!.id;
    await app.api.workspace({ action: "attachment", threadID, messageID, attachmentID: item.id, save: true });
    expect(app.savedFiles).toEqual([{ name, bytes }, { name, bytes }]);
    await app.chat({ action: "rewind", messageID, resend: false });
    await waitFor(() => expect(app.thread().composerAttachments).toEqual([item]));
  }, 30_000);

  test("submits a saved Japanese draft and exports its attachment after reopening", async () => {
    const { threadID, otherID, draft, attachment, oldHistory } = app;
    await ready();
    expect(app.snapshot().draftListing).toEqual({ id: threadID, title: draft, listed: true });
    expect(app.thread()).toMatchObject({ composerText: draft, composerAttachments: [attachment], isDraft: true });
    const before = app.snapshot().revision;
    const saved = await app.chat({ action: "draft", text: "更新した下書き", attachments: [attachment] });
    expect(saved?.draftRevision).toBeGreaterThan(before);
    await waitFor(() => expect(app.thread().composerText).toBe("更新した下書き"));
    expect(saved?.draftRevision).toBeLessThanOrEqual(app.snapshot().revision);
    expect(sidebarRows(app.snapshot()).shelves.drafts[0]?.title).toBe(draft);

    const text = "更新した下書き";
    await app.send(text, { attachments: [attachment] });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle" });
      expect(app.messages()).toHaveLength(2);
      expect(app.messages()[1]).toMatchObject({ role: "assistant", canFork: true });
    });
    const [message, reply] = app.messages();
    expect(message).toMatchObject({ role: "user", text, attachments: [{ id: attachment.id, hasText: true }] });
    expect(message?.attachments?.[0]?.sizeBytes).toBe(Buffer.from(attachment.payload!.data, "base64").length);
    expect(reply?.text).toContain("移行したメモ");
    expect(app.thread()).toMatchObject({ isDraft: false, title: text, historyModel: { model: "gpt-test" } });
    expect(app.thread().composerText).toBeUndefined();
    expect(app.thread().composerAttachments).toBeUndefined();
    expect(sidebarRows(app.snapshot()).shelves.active.some(row => row.thread.id === threadID)).toBe(true);

    expect(await app.api.workspace({ action: "search", query: "保存済み" })).toEqual({ type: "matches", hits: [
      { threadID: otherID, messageID: oldHistory[1]?.id, excerpt: "保存済みの返答" },
    ] });
    const result = { action: "attachment", threadID, messageID: message!.id, attachmentID: attachment.id } as const;
    await app.api.workspace({ action: "select", threadID: otherID });
    await ready(otherID);
    expect(texts(otherID)).toEqual(oldHistory.map(({ text }) => text));
    expect(await app.api.workspace(result)).toEqual({ type: "attachment", payload: attachment.payload });

    await app.stop();
    app.start();
    await ready(otherID);
    expect(selection()).toBe(otherID);
    await app.api.workspace({ action: "select", threadID });
    await ready();
    expect(app.messages().map(({ id }) => id)).toEqual([message!.id, reply!.id]);
    expect(await app.api.workspace({ ...result, attachmentID: randomUUID() })).toEqual({ type: "attachment", payload: undefined });
    expect(await app.api.workspace({ ...result, save: true })).toEqual({ type: "attachment", payload: attachment.payload });
    expect(app.savedFiles).toEqual([{ name: "notes.txt", bytes: Buffer.from("移行したメモ\nwith a second line\n") }]);
    expect(app.savedTranscript()).toBe(app.oldTranscript);
  }, 30_000);

  test("quotes an unopened thread from disk into the active draft and can undo just that quote", async () => {
    const { threadID, otherID, draft, attachment, oldHistory } = app;
    await ready();
    const request = { action: "quoteThread", threadID: otherID, targetID: threadID } as const;
    const result = await app.api.workspace(request);
    if (result.type !== "quoted") throw new Error("Missing quote receipt");
    await waitFor(() => expect(app.thread().composerAttachments).toHaveLength(2));
    expect(selection()).toBe(threadID);
    expect(app.thread().composerText).toBe(draft);
    expect(app.thread().composerAttachments).toEqual([attachment, expect.objectContaining({
      name: "Quote · Saved history · Entire thread", messageQuote: { threadID: otherID, messageID: null },
    })]);
    expect(app.wire("turn/start")).toHaveLength(0);
    await expect(app.api.workspace(request)).rejects.toThrow();
    await expect(app.api.workspace({ ...request, targetID: otherID })).rejects.toThrow();
    await app.api.workspace({ action: "removeQuotes", threadID, attachmentIDs: result.attachmentIDs });
    await waitFor(() => expect(app.thread().composerAttachments).toEqual([attachment]));
    await app.api.workspace(request);
    await app.stop();
    app.start();
    await ready();
    await app.send(draft, { attachments: app.thread().composerAttachments! });
    await waitFor(() => expect(texts()).toHaveLength(2));
    await ready();
    const wire = JSON.stringify(app.wire("turn/start"));
    expect(wire).toContain("Quoted message");
    expect(wire).toContain(oldHistory[0]!.text);
    expect(wire.indexOf(oldHistory[1]!.text)).toBeGreaterThan(wire.indexOf(oldHistory[0]!.text));
    expect(app.messages()[0]?.attachments?.[1]?.messageQuote).toEqual({ threadID: otherID, messageID: null });
    expect(app.savedTranscript()).toBe(app.oldTranscript);
  }, 30_000);

  test("persists a single quote, sends only that reply, and restores it as a quote on rewind", async () => {
    const { threadID, otherID, draft, attachment, oldHistory } = app;
    await ready();
    await app.api.workspace({ action: "select", threadID: otherID });
    await ready(otherID);
    const source = { threadID: otherID, messageID: oldHistory[1]!.id };
    await app.api.workspace({ action: "quoteMessages", threadID: otherID, messageIDs: [source.messageID], targetID: threadID });
    await waitFor(() => expect(app.thread().composerAttachments).toHaveLength(2));
    expect(selection()).toBe(otherID);
    expect(app.wire("turn/start")).toHaveLength(0);
    await app.stop();
    app.start();
    await ready(otherID);
    await app.api.workspace({ action: "select", threadID });
    await ready();
    const attachments = app.thread().composerAttachments!;
    expect(app.thread().composerText).toBe(draft);
    expect(attachments).toEqual([attachment, expect.objectContaining({ messageQuote: source })]);
    await app.send(draft, { attachments });
    await waitFor(() => expect(texts()).toHaveLength(2));
    await ready();
    const wire = JSON.stringify(app.wire("turn/start"));
    expect(wire).toContain(oldHistory[1]!.text);
    expect(wire).not.toContain(oldHistory[0]!.text);
    expect(wire).not.toContain("read_thread");
    expect(wire).not.toContain(otherID);
    expect(app.messages()[0]?.attachments?.[1]?.messageQuote).toEqual(source);
    await app.chat({ action: "rewind", messageID: app.messages()[0]!.id, resend: false });
    await waitFor(() => expect(app.thread().composerAttachments).toEqual(attachments));
    expect(app.savedTranscript()).toBe(app.oldTranscript);
  }, 30_000);

  test("continues a local Pi conversation after restart and keeps the credential out of the draft and history", async () => {
    const account = await localAccount("test-pi");
    try {
      await app.stop();
      app.editWhileStopped(workspace => {
        const { thread } = selected(workspace);
        workspace.model = account.settings;
        workspace.providers!.local = { enabled: true, endpoint: account.settings.endpoint, contextWindow: 8192 };
        thread!.modelSelection = account.settings;
        thread!.composerAttachments = undefined;
      });
      app.start();
      await ready();
      expect(await app.api.provider({ type: "saveKey", provider: "local", key: account.key })).toMatchObject({ type: "ok" });
      await ready();
      await expect(app.chat({ action: "draft", text: account.key, attachments: [] })).rejects.toThrow("API key");
      await app.send("ローカルの質問");
      await waitFor(() => expect(texts()).toEqual(["ローカルの質問", "Reply from test-pi turn 1"]));
      await ready();
      expect(account.turns[0]).toEqual({ model: "test-pi", prompts: ["ローカルの質問"] });
      await app.stop();
      app.readKey.mockClear();
      app.start();
      await ready();
      const list = await app.api.provider({ type: "providers" });
      expect(list.type === "providers" && list.list.entries.find(e => e.id === "local")?.localKeySaved).toBe(true);
      expect(app.readKey).not.toHaveBeenCalled();
      await app.send("もう一つ");
      await waitFor(() => expect(texts().at(-1)).toBe("Reply from test-pi turn 2"));
      expect(app.readKey.mock.calls).toEqual([["local:" + account.settings.endpoint]]);
      expect(account.turns[1]?.prompts).toEqual(["ローカルの質問", "もう一つ"]);
      const storedFile = await storeAttachment(app.workspaceRoot, "report.pdf", Buffer.from("%PDF-1.4"));
      const attachment = { id: randomUUID().toUpperCase(), name: "report.pdf", storedFile };
      await app.send("PDF", { attachments: [attachment] });
      await waitFor(() => expect(texts().at(-1)).toBe("Reply from test-pi turn 3"));
      expect(account.turns[2]?.prompts.at(-1)).toContain(join(app.workspaceRoot, "attachments", storedFile.key));
      expect(app.messages().at(-2)).toMatchObject({ text: "PDF", attachments: [attachment] });
      expect(JSON.stringify(app.snapshot())).not.toContain(account.key);
      expect(app.wire("turn/start")).toHaveLength(0);
      expect(app.savedTranscript()).toBe(app.oldTranscript);
    } finally {
      account.server.closeAllConnections();
      await new Promise<void>(resolve => account.server.close(() => resolve()));
    }
  }, 40_000);

  test("routes approval decisions to the running thread and drains its queue in order after switching", async () => {
    const { threadID, otherID } = app;
    await ready();
    await app.send("approve");
    const approval = (tool: string) => waitFor(() => {
      const card = threadState()?.toolApprovals?.find(item => item.tool === tool);
      expect(card, `approval for ${tool}`).toBeDefined();
      return card!;
    });
    const command = await approval("bash");
    const respond = (card: typeof command, decision: "approve" | "decline", owner = threadID) =>
      app.chat({ action: "approval", turnID: card.turnID, requestID: card.requestID, decision }, owner);
    await app.send("queued first", { mode: "queue" });
    await app.send("queued second", { mode: "queue" });
    await waitFor(() => expect(app.thread().queuedMessages?.map(item => item.text)).toEqual(["queued first", "queued second"]));
    const queuedIDs = app.thread().queuedMessages!.map(item => item.id);
    await app.api.workspace({ action: "select", threadID: otherID });
    await ready(otherID);
    await expect(respond(command, "approve", otherID)).rejects.toThrow();
    await respond(command, "approve");
    await expect(respond(command, "approve")).rejects.toThrow();
    await respond(await approval("edit"), "decline");
    await respond(await approval("write access"), "decline");
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle" });
      expect(prompts()).toEqual(["approve", "queued first", "queued second"]);
      expect(texts().slice(-1)).toEqual(["echo queued second"]);
    });
    expect(JSON.parse(texts()[1]!)).toMatchObject({ command: { decision: "accept" }, edit: { decision: "decline" },
      granted: { permissions: {}, scope: "turn" } });
    expect(app.messages().flatMap(message => message.queuedID ?? [])).toEqual(queuedIDs);
    expect(app.thread().queuedMessages).toBeUndefined();
    expect(app.thread().unseenTurnEnd).toBe("done");
    expect(selection()).toBe(otherID);
    expect(texts(otherID)).toEqual(app.oldHistory.map(({ text }) => text));
  }, 30_000);

  test("Stop preserves the partial reply and holds the waiting queue across restart until Resume", async () => {
    const { threadID, otherID } = app;
    await ready();
    await app.send("wait");
    await waitFor(() => expect(threadState()).toMatchObject({ phase: "running", partial: "partial" }));
    await app.send("queued after stop", { mode: "queue" });
    await app.api.workspace({ action: "select", threadID: otherID });
    await ready(otherID);
    await app.chat({ action: "stop" });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle", queuePaused: true });
      expect(app.messages().at(-1)).toMatchObject({ role: "assistant", text: "partial", incompleteReply: "interrupted" });
      expect(app.thread().queuedMessages?.map(item => item.text)).toEqual(["queued after stop"]);
    });
    expect(app.wire("turn/interrupt")).toHaveLength(1);
    expect(app.wire("turn/start")).toHaveLength(1);
    expect(selection()).toBe(otherID);

    await app.stop();
    app.start();
    await app.api.workspace({ action: "select", threadID });
    await ready();
    expect(threadState()?.queuePaused).toBe(true);
    expect(texts()).toEqual(["wait", "partial"]);
    expect(app.thread().queuedMessages?.map(item => item.text)).toEqual(["queued after stop"]);
    expect(app.wire("turn/start")).toHaveLength(1);
    await app.send("manual turn while paused");
    await waitFor(() => {
      expect(texts()).toEqual(["wait", "partial", "manual turn while paused", "echo manual turn while paused"]);
      expect(threadState()).toMatchObject({ phase: "idle", queuePaused: true });
    });
    expect(app.thread().queuedMessages?.map(item => item.text)).toEqual(["queued after stop"]);
    expect(app.wire("turn/start")).toHaveLength(2);
    await app.chat({ action: "resume" });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle", queuePaused: false });
      expect(prompts()).toEqual(["wait", "manual turn while paused", "queued after stop"]);
      expect(texts().at(-1)).toBe("echo queued after stop");
    });
    expect(app.thread().queuedMessages).toBeUndefined();
    expect(app.wire("turn/start")).toHaveLength(3);
  }, 30_000);

  test("answers completed Codex questions once as messages, retaining the separate composer draft", async () => {
    await ready();
    await app.send("async-question");
    const question = await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle", agentQuestions: [{ responseMode: "message" }] });
      return threadState()!.agentQuestions![0]!;
    });
    const { requestID, turnID } = question.scope;
    const action = { action: "question", turnID, requestID } as const;
    const answer = (selected: number[]) => app.chat({ ...action, reply: {
      decision: "answer", answers: [{ questionID: "1", kind: "options", selected }],
    } });
    await app.chat({ action: "draft", text: "別の下書き", attachments: [app.attachment] });
    await expect(app.chat({ ...action, turnID: randomUUID(), reply: { decision: "decline" } })).rejects.toThrow();
    await expect(app.chat({ ...action, reply: { decision: "save", values: ["invalid"] } })).rejects.toThrow();
    await expect(answer([2])).rejects.toThrow();
    await expect(answer([0, 1])).rejects.toThrow();
    const results = await Promise.allSettled([answer([0]), answer([1])]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    await waitFor(() => expect(prompts()).toEqual(["async-question", "Which color?\nOcean"]));
    await ready();
    expect(threadState()?.agentQuestions).toBeUndefined();
    expect(app.thread()).toMatchObject({ composerText: "別の下書き", composerAttachments: [app.attachment] });
    await expect(answer([0])).rejects.toThrow();
    expect(app.wire("turn/start")).toHaveLength(2);
  });

  test("dismissing a message question leaves the finished conversation alone", async () => {
    await ready();
    await app.send("async-replay");
    const question = await waitFor(() => {
      const card = threadState()?.agentQuestions?.[0];
      expect(card?.responseMode).toEqual("message");
      return card!;
    });
    const { requestID, turnID } = question.scope;
    await app.chat({ action: "question", requestID, turnID, reply: { decision: "decline" } });
    await waitFor(() => expect(threadState()?.agentQuestions).toBeUndefined());
    expect(prompts()).toEqual(["async-replay"]);
    expect(app.wire("turn/start")).toHaveLength(1);
  });

  test("two windows show different threads side by side without marking either as unseen", async () => {
    const { threadID, otherID, host } = app;
    await ready();
    const first = host.state.view();
    const second = host.openWindow();
    const select = (id: string) => host.state.in(second, () => app.api.workspace({ action: "select", threadID: id }));
    await select(otherID);
    await ready(otherID);
    expect(selection()).toBe(threadID);
    host.state.focusView(second);
    await waitFor(() => expect(selection()).toBe(otherID));
    await app.send("from the window behind");
    await waitFor(() => expect(texts()).toEqual(["from the window behind", "echo from the window behind"]));
    await ready();
    expect(app.thread().unseenTurnEnd).toBeUndefined();
    expect([threadID, otherID].every(id => host.turns.connections.connectedIDs().includes(id))).toBe(true);

    const review = async (view: typeof first) => {
      const response = await host.state.in(view, () => app.api.link({ action: "state" }));
      return response.type === "state" ? response.state.review?.link.prompt : undefined;
    };
    await host.state.in(second, () => host.receiveLink("hvc-preview://new/v1?prompt=Second"));
    expect(await review(first)).toBeUndefined();
    expect(await review(second)).toBe("Second");
    await host.state.in(first, () => host.receiveLink("hvc-preview://new/v1?prompt=First"));
    expect([await review(first), await review(second)]).toEqual(["First", "Second"]);

    host.closeWindow(second);
    await waitFor(() => expect(selection()).toBe(threadID));
    await waitFor(() => expect(host.turns.connections.connectedIDs()).not.toContain(otherID));
    expect(host.turns.connections.connectedIDs()).toContain(threadID);
  }, 20_000);

  test("a split keeps every pane live and goes on with another one when its thread is archived", async () => {
    const { threadID, otherID, host } = app;
    await ready();
    const panes = { direction: "row" as const, ratio: .5, first: threadID, second: otherID };
    await app.api.workspace({ action: "arrangePanes", panes, threadID: otherID });
    await ready(otherID);
    expect(app.snapshot().panes).toEqual(panes);
    expect(selection()).toBe(otherID);
    await app.send("beside the active pane");
    await waitFor(() => expect(texts()).toEqual(["beside the active pane", "echo beside the active pane"]));
    await ready();
    expect(app.thread().unseenTurnEnd).toBeUndefined();
    expect([threadID, otherID].every(id => host.turns.connections.connectedIDs().includes(id))).toBe(true);

    await expect(app.api.workspace({ action: "arrangePanes", panes, threadID: randomUUID() })).rejects.toThrow("unavailable");
    await expect(app.api.workspace({ action: "arrangePanes", threadID, panes: { ...panes, second: randomUUID() } })).rejects.toThrow("unavailable");
    expect(app.snapshot().panes).toEqual(panes);

    await app.api.workspace({ action: "new", projectID: app.snapshot().workspace.selectedProject! });
    await waitFor(() => expect(selection()).not.toBe(otherID));
    const draftID = selection()!;
    expect(app.snapshot().panes).toEqual({ ...panes, second: draftID });
    await ready(draftID);
    await app.api.workspace({ action: "discard", threadID: draftID });
    await waitFor(() => expect(selection()).toBe(threadID));
    expect(app.snapshot().panes).toBeUndefined();
  }, 20_000);

  test("a queued edit is released only by the window that started it", async () => {
    const { threadID, host } = app;
    await ready();
    const first = host.state.view();
    const second = host.openWindow();
    await app.send("wait");
    await waitFor(() => expect(threadState()?.partial).toBe("partial"));
    await app.send("queued", { mode: "queue" });
    const queuedID = await waitFor(() => {
      expect(app.thread().queuedMessages).toHaveLength(1);
      return app.thread().queuedMessages![0]!.id;
    });
    await host.state.in(second, () => app.chat({ action: "beginQueueEdit", queuedID }));
    expect(host.turns.canNavigateLinks(threadID)).toBe(false);
    await app.chat({ action: "stop" });
    await ready();
    host.turns.releaseEditors(first);
    expect(host.turns.canNavigateLinks(threadID)).toBe(false);
    host.closeWindow(second);
    expect(host.turns.canNavigateLinks(threadID)).toBe(true);
    await waitFor(() => expect(threadState()?.queuePaused).toBe(true));
  }, 20_000);

  test("keeps the queue on hold while editing and lets a scoped question finish the active turn", async () => {
    const { threadID } = app;
    await ready();
    await app.send("ask");
    const question = await waitFor(() => {
      const card = threadState()?.agentQuestions?.[0];
      expect(card?.questions.map(item => item.prompt)).toEqual(["Pick one", "Your name?"]);
      return card!;
    });
    await app.send("original queued message", { mode: "queue" });
    const queuedID = await waitFor(() => {
      const id = app.thread().queuedMessages?.[0]?.id;
      expect(id).toBeDefined();
      return id!;
    });
    await app.chat({ action: "beginQueueEdit", queuedID });
    await app.chat({ action: "draft", text: "Separate unsent draft", attachments: [] });
    const { requestID, turnID } = question.scope;
    await expect(app.chat({ action: "question", turnID, requestID: randomUUID(), reply: { decision: "decline" } })).rejects.toThrow();
    await app.chat({ action: "question", turnID, requestID, reply: { decision: "answer", answers: [
      { questionID: question.questions[0]!.id, kind: "options", selected: [1] },
      { questionID: question.questions[1]!.id, kind: "text", text: "Ada" },
    ] } }, threadID);
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle" });
      expect(texts()).toHaveLength(2);
    });
    expect(JSON.parse(texts()[1]!)).toEqual({ answers: { q_color: { answers: ["Blue"] }, q_name: { answers: ["Ada"] } } });
    expect(threadState()?.agentQuestions?.length ?? 0).toBe(0);
    expect(app.wire("turn/start")).toHaveLength(1);
    await app.chat({ action: "queueEdit", queuedID, text: "edited queued message", attachments: [] });
    await waitFor(() => expect(texts().slice(-2)).toEqual(["edited queued message", "echo edited queued message"]));
    await ready();
    expect(app.thread().queuedMessages).toBeUndefined();
    expect(app.thread().composerText).toBe("Separate unsent draft");
    expect(app.messages().find(message => message.queuedID === queuedID)?.text).toBe("edited queued message");
  }, 30_000);

  test("forks at a completed reply and rewinds the parent with the original attachment restored as a draft", async () => {
    const { threadID } = app;
    await ready();
    await app.send("before branch");
    await waitFor(() => expect(texts()).toEqual(["before branch", "echo before branch"]));
    await ready();
    const boundary = app.messages()[1]!;
    const attachment = textAttachment("saved rewind attachment", "rewind.txt");
    await app.send("after branch", { attachments: [attachment] });
    await waitFor(() => expect(texts()).toHaveLength(4));
    await ready();
    const sent = app.messages()[2]!;
    await app.chat({ action: "draft", text: "Keep this parent draft", attachments: [] });
    await expect(app.chat({ action: "rewind", messageID: sent.id, resend: false })).rejects.toThrow();
    await app.chat({ action: "fork", messageID: boundary.id });
    await waitFor(() => expect(selection()).not.toBe(threadID));
    const child = selection()!;
    await ready(child);
    expect(app.messages(child).map(({ id }) => id)).toEqual(app.messages().slice(0, 2).map(({ id }) => id));
    expect(app.thread(child).forkOrigin).toEqual({ threadID, messageID: boundary.id });
    expect(app.thread().composerText).toBe("Keep this parent draft");
    expect(app.wire("turn/start")).toHaveLength(2);

    await app.send("in the child", { owner: child });
    await waitFor(() => expect(texts(child)).toEqual(["before branch", "echo before branch", "in the child", "echo in the child"]));
    await ready(child);
    expect(app.wire("thread/fork")).toEqual([expect.objectContaining({ lastTurnId: "turn-1", threadId: "thread-new" })]);
    await app.api.workspace({ action: "select", threadID });
    await ready();
    await app.chat({ action: "draft", text: "", attachments: [] });
    await app.chat({ action: "rewind", messageID: sent.id, resend: false });
    await waitFor(() => expect(texts()).toEqual(["before branch", "echo before branch"]));
    await ready();
    expect(app.thread()).toMatchObject({ composerText: "after branch", composerAttachments: [attachment] });
    expect(app.messages(child).map(({ text }) => text)).toContain("in the child");
    expect(app.wire("turn/start")).toHaveLength(3);

    await app.stop();
    app.start();
    await ready();
    expect(selection()).toBe(threadID);
    expect(texts()).toEqual(["before branch", "echo before branch"]);
    expect(app.thread()).toMatchObject({ title: "before branch", composerText: "after branch", composerAttachments: [attachment] });
    await app.api.workspace({ action: "select", threadID: child });
    await ready(child);
    expect(texts(child).slice(-2)).toEqual(["in the child", "echo in the child"]);

    await app.chat({ action: "rewind", messageID: app.messages(child)[0]!.id, resend: false }, child);
    await waitFor(() => {
      expect(app.thread(child).composerText).toBe("before branch");
      expect(threadState(child)?.error).toBeUndefined();
      expect(threadState(child)).toMatchObject({ phase: "idle", sessionReady: true, messages: [] });
    });
    expect(app.thread(child).forkOrigin).toBeUndefined();
    expect(texts()).toEqual(["before branch", "echo before branch"]);
  }, 30_000);

  test("leaves a running parent in the background when forking and steers its current turn", async () => {
    const { threadID } = app;
    await ready();
    await app.send("shared context");
    await waitFor(() => expect(texts()).toEqual(["shared context", "echo shared context"]));
    await ready();
    const boundary = app.messages()[1]!;
    await app.send("steer");
    await waitFor(() => expect(threadState()).toMatchObject({ phase: "running", inputMode: "steer", partial: "working" }));
    await app.send("queued after steering", { mode: "queue" });
    await app.chat({ action: "fork", messageID: boundary.id });
    await waitFor(() => expect(selection()).not.toBe(threadID));
    const child = selection()!;
    await ready(child);
    expect(texts(child)).toEqual(["shared context", "echo shared context"]);
    expect(threadState()?.phase).toBe("running");
    await app.send("change direction", { mode: "steer" });
    await waitFor(() => {
      expect(threadState()?.phase).toBe("idle");
      expect(texts()).toEqual([
        "shared context", "echo shared context", "steer", "working", "change direction", " + change direction",
        "queued after steering", "echo queued after steering",
      ]);
    });
    expect(app.messages()[3]).toMatchObject({ role: "assistant", isProgress: true });
    expect(app.messages()[4]).toMatchObject({ role: "user", steered: true });
    expect(app.messages()[6]?.steered).toBeUndefined();
    expect(app.wire("turn/steer")).toEqual([expect.objectContaining({ input: [expect.objectContaining({ text: "change direction" })] })]);
    expect(app.wire("turn/start")).toHaveLength(3);
    expect(selection()).toBe(child);
    expect(texts(child)).toEqual(["shared context", "echo shared context"]);
    expect(app.thread().queuedMessages).toBeUndefined();
  }, 30_000);

  test("keeps side chat history and drafts separate and restores the attached side chat on restart", async () => {
    const { threadID } = app;
    await ready();
    await app.send("main work");
    await waitFor(() => expect(texts()).toEqual(["main work", "echo main work"]));
    await ready();
    const history = app.messages();
    await app.chat({ action: "draft", text: "parent draft", attachments: [] });
    const created = await app.api.workspace({ action: "newSide", threadID, text: "", attachments: [] });
    expect(created).toMatchObject({ type: "done", sideChatID: expect.any(String) });
    if (created.type !== "done" || !created.sideChatID) throw new Error("Expected a new side chat");
    const sideChatID = created.sideChatID;
    await ready(sideChatID);
    expect(app.thread().composerText).toBe("parent draft");
    await app.chat({ action: "send", mode: "send", text: "side question", attachments: [] }, threadID, sideChatID);
    await waitFor(() => {
      expect(threadState(sideChatID)?.phase).toBe("idle");
      expect(prompts(sideChatID)).toEqual(["side question"]);
      expect(texts(sideChatID).at(-1)).toContain("side question");
      expect(app.thread().sideChats?.find(chat => chat.id === sideChatID)).toMatchObject({ hasStarted: true, draft: "" });
    });
    const sideHistory = app.messages(sideChatID);
    expect(sideHistory[1]?.text).toContain("Main thread activity since this side chat's starting point");
    expect(app.messages()).toEqual(history);
    await app.api.workspace({ action: "attachSide", threadID, sideChatID });
    await waitFor(() => expect(app.thread().composerAttachments).toEqual([expect.objectContaining({ id: sideChatID, sideChatReference: true })]));
    const reference = app.thread().composerAttachments![0]!;
    expect(Buffer.from(reference.payload!.data, "base64").toString()).toContain("User: side question");

    await app.stop();
    app.start();
    await ready();
    expect(app.thread()).toMatchObject({ composerText: "parent draft", composerAttachments: [reference] });
    expect(app.messages()).toEqual(history);
    await app.api.workspace({ action: "openSide", threadID, sideChatID });
    await ready(sideChatID);
    expect(app.messages(sideChatID)).toEqual(sideHistory);
    expect(app.wire("turn/start")).toHaveLength(2);
  }, 30_000);

  test("persists a Cloud environment across restart, uses it only for creation and locks it after sending", async () => {
    const { threadID } = app;
    const request = { threadID, provider: "codex" };
    const list = () => app.api.provider({ type: "codexEnvironments", ...request });
    const pick = (environmentID: string | null) => app.api.provider({ type: "chooseCodexEnvironment", ...request, environmentID });
    await ready();
    expect(await list()).toMatchObject({ type: "error" });
    expect(await app.api.provider({ type: "codexDestination", threadID, destination: "cloud" })).toEqual({ type: "ok" });
    await waitFor(() => expect(app.thread().location).toHaveProperty("codexCloud"));
    await ready();
    expect(await list()).toMatchObject({ type: "codexEnvironments", error: "signed_out" });
    app.mockCloudEnvironments();
    const environment = { id: "asenvcfg_frontend", name: "frontend-dev", shared: false };
    expect(await list()).toMatchObject({ type: "codexEnvironments", environments: expect.arrayContaining([environment]) });
    await expect(pick("--help")).rejects.toThrow();
    expect(await pick("asenvcfg_unknown")).toMatchObject({ type: "error" });
    expect(await pick(environment.id)).toEqual({ type: "ok" });
    await waitFor(() => expect(app.thread().location).toMatchObject({ codexCloud: { environment } }));
    await app.stop();
    app.start();
    await ready();
    expect(app.thread().location).toMatchObject({ codexCloud: { environment } });
    await app.send("first");
    await waitFor(() => expect(texts()).toEqual(["first", "Cloud reply"]));
    await ready();
    expect(await pick(null)).toMatchObject({ type: "error" });
    await app.stop();
    app.start();
    await app.api.workspace({ action: "select", threadID });
    await ready();
    expect(app.thread().location).toEqual({ codexCloud: { environment } });
    await app.send("follow up");
    await waitFor(() => expect(texts()).toEqual(["first", "Cloud reply", "follow up", "Cloud reply"]));
    expect(app.wire("cloud/exec")).toMatchObject([
      { argv: ["exec", "--cloud", "--json", "--skip-git-repo-check", "--model", "gpt-test", "--env", environment.id, "-"] },
      { argv: ["exec", "--cloud", "--json", "--skip-git-repo-check", "resume", "aabbccdd-1111-2222-3333-444455556666", "-"] },
    ]);
  }, 30_000);

  test("runs on Codex Cloud without a local worktree, resumes after restart and never retries failures locally", async () => {
    const { threadID, projectPath } = app;
    const choose = (destination: "cloud" | "local") => app.api.provider({ type: "codexDestination", threadID, destination });
    await ready();
    await app.api.git({ action: "setWorkspace", threadID,
      choice: { kind: "newWorktree", branch: "unused", base: "refs/heads/main" } });
    await waitFor(() => expect(app.thread().location).toHaveProperty("newWorktree"));
    await ready();
    expect(await choose("cloud")).toEqual({ type: "ok" });
    await waitFor(() => expect(app.thread().location).toHaveProperty("codexCloud"));
    await ready();
    await expect(app.api.git({ action: "status", threadID })).rejects.toThrow("Codex Cloud");
    const storedFile = await storeAttachment(app.workspaceRoot, "report.pdf", Buffer.from("%PDF-1.4"));
    await expect(app.send("read this", { attachments: [
      { id: randomUUID().toUpperCase(), name: "report.pdf", storedFile },
    ] })).rejects.toThrow("Codex Cloud");
    expect(app.wire("cloud/exec")).toHaveLength(0);
    const data = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
    await app.send("クラウドで実行", { attachments: [{ id: randomUUID().toUpperCase(), name: "pic.png", payload: { mimeType: "image/png", data } }] });
    await waitFor(() => expect(texts()).toEqual(["クラウドで実行", "Cloud reply"]));
    await ready();
    expect(app.wire("cloud/exec")).toEqual([expect.objectContaining({
      cwd: projectPath, prompt: "クラウドで実行", image: data,
      argv: ["exec", "--cloud", "--json", "--skip-git-repo-check", "--model", "gpt-test", "--image", expect.any(String), "-"],
    })]);
    expect(app.git(projectPath, "worktree", "list", "--porcelain")).not.toContain("unused");
    expect(await choose("local")).toMatchObject({ type: "error" });
    expect(await app.api.provider({ type: "inheritModel", target: { scope: "thread", threadID } })).toMatchObject({ type: "error" });
    await app.stop();
    app.start();
    await app.api.workspace({ action: "select", threadID });
    await ready();
    expect(app.thread().location).toEqual({ codexCloud: {} });
    await app.send("refuse");
    await waitFor(() => expect(threadState()).toMatchObject({ phase: "failed", error: "Cloud approval required" }));
    expect(app.wire("cloud/exec")[1]).toMatchObject({
      argv: ["exec", "--cloud", "--json", "--skip-git-repo-check", "resume", "aabbccdd-1111-2222-3333-444455556666", "-"],
    });
    await app.send("wait");
    await waitFor(() => expect(threadState()?.activity).toBe("cloud command"));
    await app.chat({ action: "stop" });
    await ready();
    expect(app.wire("cloud/interrupt")).toHaveLength(1);
    expect(app.wire("turn/start")).toHaveLength(0);
  }, 30_000);

  test("routes a changed model and first send to a new worktree while preserving the project checkout", async () => {
    const { threadID, otherID, projectPath } = app;
    await ready();
    expect(await app.api.provider({ type: "refreshProviders" })).toMatchObject({ type: "providers", list: { entries: expect.arrayContaining([
      expect.objectContaining({ id: "codex", models: expect.arrayContaining([expect.objectContaining({ id: "text-only" })]) }),
    ]) } });
    expect(await app.api.provider({ type: "chooseModel", target: { scope: "thread", threadID }, provider: "codex",
      model: "text-only", thinkingLevel: "ultra" })).toMatchObject({ type: "ok" });
    await waitFor(() => expect(app.thread().modelSelection).toMatchObject({ model: "text-only", thinkingLevel: "ultra" }));
    await ready();
    expect(await app.api.git({ action: "setWorkspace", threadID,
      choice: { kind: "newWorktree", branch: "fixture-worktree", base: "refs/heads/main" } })).toEqual({ action: "setWorkspace" });
    await ready();
    await waitFor(async () => expect(await app.api.git({ action: "branches", threadID })).toMatchObject({ choices: {
      workspaceMode: "newWorktree", worktreeBranch: "fixture-worktree", canChangeWorkspace: true, startFromRemote: false,
    } }));
    expect(app.git(projectPath, "worktree", "list", "--porcelain")).not.toContain("fixture-worktree");
    await app.send("begin in worktree");
    await waitFor(() => expect(texts()).toEqual(["begin in worktree", "echo begin in worktree"]));
    await ready();
    const { location } = app.thread();
    expect(location).toMatchObject({ worktree: { path: expect.any(String) } });
    if (!location || !("worktree" in location)) throw new Error("Expected a prepared worktree");
    const checkout = location.worktree.path;
    expect(app.wire("turn/start")).toEqual([expect.objectContaining({ cwd: checkout, model: "text-only", effort: "ultra" })]);
    expect(app.git(checkout, "branch", "--show-current")).toBe("fixture-worktree");
    expect(app.git(projectPath, "branch", "--show-current")).toBe("main");
    expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe("# Fixture repository\n");
    writeFileSync(join(checkout, "worktree-only.txt"), "Only in the linked checkout\n");
    expect(await app.api.files({ action: "tree", threadID })).toMatchObject({ kind: "tree", entries: expect.arrayContaining([
      expect.objectContaining({ path: "worktree-only.txt" }),
    ]) });
    const local = await app.api.files({ action: "tree", threadID: otherID });
    expect(local.kind).toBe("tree");
    if (local.kind === "tree") expect(local.entries.map(entry => entry.path)).not.toContain("worktree-only.txt");
    await expect(app.api.git({ action: "setWorkspace", threadID, choice: { kind: "local" } })).rejects.toThrow();

    const receipt = app.messages().find(m => m.role === "user")!;
    expect(receipt.submissionID).toBeDefined();
    await app.stop();
    app.editWhileStopped(data => {
      const thread = selected(data).thread!;
      thread.isDraft = true;
      thread.composerSubmission = { id: receipt.submissionID };
      thread.composerText = receipt.text;
      thread.worktreeLaunch = { id: receipt.submissionID, stage: "sendPrompt", prompt: receipt.text };
    });
    app.start();
    await ready();
    expect(app.thread().composerSubmission).toBeUndefined();
    expect(app.thread().composerText).toBeUndefined();
    expect(app.thread().worktreeLaunch).toBeUndefined();
    expect(app.thread().isDraft).toBe(false);
    expect(app.messages().filter(m => m.role === "user")).toHaveLength(1);
    expect(app.wire("turn/start")).toHaveLength(1);
  }, 30_000);

  test("starts in a CoW worktree with the project's ignored files and says when a lockfile differs", async () => {
    const { threadID, projectPath } = app;
    await ready();
    writeFileSync(join(projectPath, ".gitignore"), "node_modules/\n.env\n");
    writeFileSync(join(projectPath, "package-lock.json"), "committed");
    app.git(projectPath, "add", ".gitignore", "package-lock.json");
    app.git(projectPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Lockfile");
    writeFileSync(join(projectPath, "package-lock.json"), "newer");
    mkdirSync(join(projectPath, "node_modules/dep"), { recursive: true });
    writeFileSync(join(projectPath, "node_modules/dep/index.js"), "installed");
    writeFileSync(join(projectPath, ".env"), "SETTING=1");
    await app.api.git({ action: "setWorkspace", threadID,
      choice: { kind: "newWorktree", branch: "cow-worktree", base: "refs/heads/main", cow: true } });
    expect(await app.api.git({ action: "branches", threadID })).toMatchObject({ choices: { workspaceMode: "newWorktree", cow: true } });
    await app.send("begin in CoW");
    await waitFor(() => expect(texts()).toEqual(["begin in CoW", "echo begin in CoW"]));
    await ready();
    const { location } = app.thread();
    if (!location || !("worktree" in location)) throw new Error("Expected a prepared worktree");
    const checkout = location.worktree.path;
    expect(app.wire("turn/start")).toEqual([expect.objectContaining({ cwd: checkout })]);
    expect(readFileSync(join(checkout, "node_modules/dep/index.js"), "utf8")).toBe("installed");
    expect(readFileSync(join(checkout, ".env"), "utf8")).toBe("SETTING=1");
    expect(app.git(checkout, "status", "--porcelain")).toBe("");
    expect(threadState()?.notices).toEqual([
      expect.objectContaining({ level: "warning", text: expect.stringContaining("package-lock.json") }),
    ]);
    expect(app.thread().worktreeLaunch).toBeUndefined();
  }, 30_000);

  test("forks into a new worktree at the commit and with the ignored files of the thread it leaves", async () => {
    const { threadID, projectPath } = app;
    const commit = (cwd: string, message: string) => {
      app.git(cwd, "add", ".");
      app.git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", message);
      return app.git(cwd, "rev-parse", "HEAD");
    };
    const fork = async (owner: string, workspace?: "local" | "worktree" | "cow") => {
      await app.chat({ action: "fork", messageID: app.messages(owner)[1]!.id, workspace }, owner);
      const child = selection()!;
      expect(child).not.toBe(owner);
      await ready(child);
      const { location } = app.thread(child);
      return { child, path: location && "worktree" in location ? location.worktree.path : undefined };
    };
    const notices = (owner: string) => threadState(owner)?.notices?.map(({ text }) => text) ?? [];
    await ready();
    writeFileSync(join(projectPath, ".gitignore"), ".env\n");
    const first = commit(projectPath, "Ignore settings");
    writeFileSync(join(projectPath, ".env"), "FROM=project");
    await app.send("shared context");
    await waitFor(() => expect(texts()).toEqual(["shared context", "echo shared context"]));
    await ready();

    expect((await fork(threadID)).path).toBeUndefined();
    await app.api.settings({ action: "workspace", patch: { defaultThreadEnvMode: "worktree" } });
    expect((await fork(threadID, "local")).path).toBeUndefined();
    const plain = await fork(threadID);
    if (!plain.path) throw new Error("Expected a worktree");
    expect(app.git(plain.path, "rev-parse", "HEAD")).toBe(first);
    expect(existsSync(join(plain.path, ".env"))).toBe(false);
    expect(notices(plain.child)).toEqual([]);
    const branch = app.git(plain.path, "branch", "--show-current");
    expect(app.git(projectPath, "config", `branch.${branch}.t3-merge-base`)).toBe("main");
    await app.send("in the worktree", { owner: plain.child });
    await waitFor(() => expect(texts(plain.child).slice(-2)).toEqual(["in the worktree", "echo in the worktree"]));
    await ready(plain.child);
    expect(app.wire("turn/start").at(-1)).toMatchObject({ cwd: plain.path });
    expect(app.wire("thread/fork").at(-1)).toMatchObject({ cwd: plain.path });

    writeFileSync(join(plain.path, "feature.txt"), "committed");
    const second = commit(plain.path, "Feature");
    writeFileSync(join(plain.path, "feature.txt"), "still editing");
    writeFileSync(join(plain.path, ".env"), "FROM=worktree");
    const copy = await fork(plain.child, "cow");
    if (!copy.path) throw new Error("Expected a CoW worktree");
    expect(app.git(copy.path, "rev-parse", "HEAD")).toBe(second);
    expect(readFileSync(join(copy.path, "feature.txt"), "utf8")).toBe("committed");
    expect(readFileSync(join(copy.path, ".env"), "utf8")).toBe("FROM=worktree");
    expect(app.git(copy.path, "status", "--porcelain")).toBe("");
    expect(notices(copy.child)).toEqual([expect.stringContaining("uncommitted")]);
    // Its pull request goes to main too, not to the branch it was forked from.
    expect(app.git(projectPath, "config", `branch.${app.git(copy.path, "branch", "--show-current")}.t3-merge-base`)).toBe("main");
    expect(readFileSync(join(plain.path, "feature.txt"), "utf8")).toBe("still editing");

    await app.api.workspace({ action: "mergeBack", threadID: plain.child });
    await waitFor(() => expect(app.thread().contextTransfers?.[0]?.context ?? "").toContain(plain.path));
  }, 60_000);

  test("keeps the choice when cancelling a failed worktree and can recover locally", async () => {
    const { threadID, projectPath, draft, attachment } = app;
    await ready();
    await app.api.git({ action: "setWorkspace", threadID,
      choice: { kind: "newWorktree", branch: "claimed-branch", base: "refs/heads/main", cow: true } });
    app.git(projectPath, "branch", "claimed-branch");
    const branchTip = app.git(projectPath, "rev-parse", "claimed-branch");
    await app.send(draft, { attachments: [attachment] });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "failed", error: expect.stringContaining("claimed-branch") });
      expect(app.thread()).toMatchObject({ composerText: draft, composerAttachments: [attachment], isDraft: true,
        worktreeLaunch: { prompt: draft } });
    });
    expect(app.wire("turn/start")).toEqual([]);
    await app.stop();
    app.start();
    await waitFor(() => expect(threadState()).toMatchObject({ phase: "failed", error: expect.stringContaining("claimed-branch") }));
    await app.api.workspace({ action: "worktree", threadID, choice: "cancel" });
    await waitFor(() => {
      expect(app.thread().worktreeLaunch).toBeUndefined();
      expect(app.thread()).toMatchObject({ composerText: draft, composerAttachments: [attachment],
        location: { newWorktree: { branch: "claimed-branch", base: "refs/heads/main", cow: true } } });
    });
    expect(app.wire("turn/start")).toEqual([]);
    await app.send(draft, { attachments: [attachment] });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "failed", error: expect.stringContaining("claimed-branch") });
      expect(app.thread().worktreeLaunch?.failure).toContain("claimed-branch");
    });
    await app.api.workspace({ action: "worktree", threadID, choice: "workLocally" });
    await waitFor(() => {
      expect(threadState()).toMatchObject({ phase: "idle" });
      expect(app.messages()).toHaveLength(2);
    });
    expect(app.thread()).toMatchObject({ location: { project: {} }, isDraft: false });
    expect(app.thread().worktreeLaunch).toBeUndefined();
    expect(app.wire("turn/start")).toEqual([expect.objectContaining({ cwd: projectPath })]);
    expect(app.messages()[0]?.attachments?.map(file => file.id)).toEqual([attachment.id]);
    expect(app.git(projectPath, "rev-parse", "claimed-branch")).toBe(branchTip);
    expect(app.git(projectPath, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  }, 30_000);
});
