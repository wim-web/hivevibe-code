// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLanguage } from "../i18n";
import { PromptLinkReview } from "./PromptLinkReview";
import type { LinkInvoke, LinkState, ReviewState } from "./contract";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLElement;
const id = "00000000-1000-2000-3000-400000000000";
const first = "ABCDEF01-1000-2000-3000-400000000000";
const second = "ABCDEF02-1000-2000-3000-400000000000";
beforeEach(() => {
  setLanguage("en");
  container = document.createElement("main");
  document.body.append(container);
  root = createRoot(container);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

function button(name: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(element => element.textContent === name);
  if (!found) throw new Error(`Missing ${name} button`);
  return found;
}
function render(state: LinkState, invoke: LinkInvoke) {
  act(() => root.render(<PromptLinkReview state={state} invoke={invoke} />));
}

test("renders shared prompts as selectable text and waits for an explicit draft action", () => {
  const invoke = vi.fn<LinkInvoke>().mockResolvedValue({ type: "ignored" });
  const text = "<img src=x onerror=alert(1)>\nReview the file";
  render({ review: { id, alreadyOpened: false, link: { kind: "new", prompt: text, removedHiddenCharacters: true } } }, invoke);
  expect(document.querySelector("dialog pre")?.textContent).toBe(text);
  expect(document.querySelector("dialog img")).toBeNull();
  expect(document.querySelector("dialog")?.textContent).toContain("Hidden characters were removed");
  expect(invoke).not.toHaveBeenCalled();
  act(() => button("Use without project").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "scratch", reviewID: id });
});

test("checkouts confirm the current visible SHA and disable duplicate confirmation while preparing", () => {
  const invoke = vi.fn<LinkInvoke>().mockResolvedValue({ type: "ignored" });
  const review: ReviewState = { id, alreadyOpened: false,
    link: { kind: "pullRequest", repository: "fixture/repo", number: 17, url: "https://github.com/fixture/repo/pull/17", prompt: "Review", removedHiddenCharacters: false } };
  render({ review }, invoke);
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "resolvePullRequest", reviewID: id });
  const project = { id: "12345678-1000-2000-3000-400000000000", title: "Fixture", path: "/fixture/repo", confirmationID: first };
  const target = { kind: "checkout", confirmationID: first, project, root: project.path, title: "PR title", head: "b".repeat(40), branch: "feature" } as const;
  render({ review: { ...review, target } }, invoke);
  expect(document.querySelector("dialog")?.textContent).toContain(target.head);
  act(() => button("Check out").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "checkout", reviewID: id, confirmationID: first });
  render({ review: { ...review, activity: "checkout", target } }, invoke);
  expect(button("Cancel").disabled).toBe(true);
  expect(button("Checking out…").disabled).toBe(true);
  const moved = { ...target, confirmationID: second, head: "c".repeat(40) };
  render({ review: { ...review, target: moved, error: "The pull request head changed." } }, invoke);
  expect(document.querySelector("dialog")?.textContent).toContain(moved.head);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("head changed");
  act(() => button("Check out").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "checkout", reviewID: id, confirmationID: second });
});
