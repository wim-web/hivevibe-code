// @vitest-environment jsdom

import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Outcome, Suggestion, SuggestionTrigger } from "../../../Remote/src/shared/protocol";
import { WorktreeDraft } from "../../../Remote/test/WorktreeDraft";
import Prompt from "../../../Remote/src/ui/Prompt";
import { attachments } from "../../../Remote/src/ui/attachments";
import { live } from "../../../Remote/src/ui/live";
import { draftText, editPrompt } from "../../test/prompt";
import { setLanguage } from "../i18n";

// The composer of a paired device's page shows the Mac composer's own editor and menu. What it lists is the Mac's answer.

let container: HTMLDivElement;
let root: Root;
let text = "";

beforeEach(() => {
  setLanguage("en");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function render(suggest: (trigger: SuggestionTrigger) => Promise<Outcome>, chooseModel = () => {}) {
  function Field() {
    const [value, setValue] = useState("");
    text = value;
    return <Prompt value={value} change={setValue} suggest={suggest} chooseModel={chooseModel} readOnly={false}
      label="Message" placeholder="Ask anything" t={(english) => english} />;
  }
  await act(async () => root.render(<Field />));
  const prompt = container.querySelector<TiptapEditorHTMLElement>('[role="textbox"][aria-label="Message"]')!;
  await act(async () => prompt.focus());
  return prompt;
}

async function type(prompt: TiptapEditorHTMLElement, value: string) {
  await act(async () => editPrompt(prompt, value));
  // The Mac is asked a moment after the typing stops.
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

const options = () => [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);

test("moves a phone worktree submission into the timeline immediately and restores it if the request fails", async () => {
  const answer = Promise.withResolvers<Outcome>();
  const start = vi.fn<() => Promise<Outcome>>().mockReturnValueOnce(answer.promise).mockResolvedValue({ ok: true, threadID: "new-id" });
  const upload = vi.spyOn(attachments, "upload").mockResolvedValue({ ok: true, id: "file" });
  const watch = vi.spyOn(live, "connect").mockImplementation(() => {});
  try {
    attachments.add("new", [new File(["ok"], "notes.txt", { type: "text/plain" })], text => text);
    await act(async () => root.render(<WorktreeDraft start={start} />));
    const prompt = () => container.querySelector<TiptapEditorHTMLElement>('[role="textbox"]')!;
    await type(prompt(), "Test this");
    await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(start).toHaveBeenCalledOnce();
    expect(prompt().textContent).toBe("");
    expect(prompt().getAttribute("aria-readonly")).toBe("true");
    expect(container.querySelector(".composer .attachments")).toBeNull();
    expect(container.querySelector(".sent")?.textContent).toBe("notes.txtTest this");
    expect(container.querySelector(".worktree-row")?.textContent).toBe("Creating worktree…");
    await act(async () => answer.resolve({ ok: false, error: "network" }));
    expect(container.querySelector(".sent")).toBeNull();
    expect(draftText(prompt())).toBe("Test this");
    expect(container.querySelector(".composer .attachments")?.textContent).toContain("notes.txt");
    expect(prompt().hasAttribute("aria-readonly")).toBe(false);
    await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
    expect(watch).toHaveBeenCalledWith("new-id", {
      stage: "createCheckout", message: { text: "Test this", attachments: ["notes.txt"] },
    });
    expect(draftText(prompt())).toBe("");
    expect(attachments.list("new")).toHaveLength(0);
  } finally {
    await act(async () => attachments.sent("new"));
    watch.mockRestore();
    upload.mockRestore();
  }
});

test("lists what the Mac offers for @, and shows what is picked as the Mac's chip", async () => {
  const files: Suggestion[] = [
    { id: "file:Server/json-rpc.mjs", kind: "file", label: "json-rpc.mjs", detail: "Server/json-rpc.mjs", replacement: "[json-rpc.mjs](Server/json-rpc.mjs)" },
    { id: "thread:1", kind: "thread", label: "JSON-RPC", detail: "HiveVibe Code", replacement: "[JSON-RPC](hvc://thread/v1/a/b/c)" },
  ];
  const suggest = vi.fn(async (): Promise<Outcome> => ({ ok: true, suggestions: files }));
  const prompt = await render(suggest);
  expect(prompt.getAttribute("data-placeholder")).toBe("Ask anything");

  await type(prompt, "look at @js");
  expect(suggest).toHaveBeenLastCalledWith({ kind: "path", query: "js", atStart: false });
  expect(options()).toEqual(["json-rpc.mjsServer", "JSON-RPCHiveVibe Code"]);
  // The menu and the chips take the Mac parts' styles from the elements that carry its palette.
  expect(document.querySelector('[role="listbox"]')?.closest(".hvc-parts")).not.toBeNull();

  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(text).toBe("look at [json-rpc.mjs](Server/json-rpc.mjs) ");
  expect(draftText(prompt)).toBe(text);
  expect(prompt.querySelector("[data-composer-mention-chip]")?.textContent).toBe("json-rpc.mjs");
  expect(options()).toEqual([]);
});

test("asks for commands only where the message starts, opens the model sheet for /model, and shows a picked skill as a chip", async () => {
  const chooseModel = vi.fn();
  const suggest = vi.fn(async ({ kind }: SuggestionTrigger): Promise<Outcome> => ({ ok: true, suggestions: kind === "slash-command"
    ? [{ id: "model", kind: "command", label: "/model", detail: "Switch the model", replacement: "", operation: "model" }]
    : [{ id: "remote:skill:skill:release-notes", kind: "skill", label: "Release notes", replacement: "$release-notes",
        skill: { name: "release-notes", displayName: "Release notes" } }] }));
  const prompt = await render(suggest, chooseModel);

  await type(prompt, "/mo");
  expect(suggest).toHaveBeenLastCalledWith({ kind: "slash-command", query: "mo", atStart: true });
  await act(async () => prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(chooseModel).toHaveBeenCalledOnce();
  expect(text).toBe("");

  await type(prompt, "write $rel");
  expect(suggest).toHaveBeenLastCalledWith({ kind: "skill", query: "rel", atStart: false });
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(text).toBe("write $release-notes ");
  expect(prompt.querySelector('[data-slot="context-chip"]')?.textContent).toBe("Release notes");
});

test("says why nothing is listed when the Mac did not answer", async () => {
  const prompt = await render(async () => ({ ok: false, error: "timeout" }));
  await type(prompt, "#12");
  expect(document.querySelector('[role="listbox"] [role="status"]')?.textContent).toBe("Your Mac didn’t answer. Check that HiveVibe Code is open.");
});
