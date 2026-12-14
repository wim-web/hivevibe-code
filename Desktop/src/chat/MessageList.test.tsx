// @vitest-environment jsdom

import { expect, test } from "vitest";
import type { ChatMessage } from "../domain";
import { messageType, pinnedRows, selectedMessageIDs, visibleAnchor } from "./MessageList";

const messages: ChatMessage[] = Array.from({ length: 1_200 }, (_, i) => ({
  id: "message-" + i, role: i % 2 ? "assistant" : "user", text: "Test " + i,
}));

test("pins the whole native selection and an independent offscreen find match", () => {
  expect(pinnedRows(messages, ["message-16", "message-13"], "message-315")).toEqual([13, 14, 15, 16, 315]);
  expect(pinnedRows(messages, ["message-16", "message-13"], "message-14")).toEqual([13, 14, 15, 16]);
  expect(pinnedRows(messages, ["missing"], "message-0")).toEqual([0]);
  expect(pinnedRows(messages, [], "message-1199")).toEqual([1199]);
  expect(pinnedRows(messages, [], "removed")).toEqual([]);
});

test("tracks selected message rows in the viewport document", () => {
  const viewport = document.createElement("div");
  const first = document.createElement("article");
  first.dataset.messageId = "first";
  const firstText = document.createTextNode("first row");
  first.append(firstText);
  const second = document.createElement("article");
  second.dataset.messageId = "second";
  const secondText = document.createTextNode("second row");
  second.append(secondText);
  const third = document.createElement("article");
  third.dataset.messageId = "third";
  const thirdText = document.createTextNode("third row");
  third.append(thirdText);
  viewport.append(first, second, third);

  const range = document.createRange();
  range.setStart(firstText, 1);
  range.setEnd(secondText, 4);
  expect(selectedMessageIDs(viewport, range)).toEqual(["first", "second"]);
  expect(selectedMessageIDs(viewport, null)).toEqual([]);
});

test("keeps unusually tall messages out of ordinary height estimates", () => {
  const message = messages[0]!;
  expect(messageType(message)).toBe(messageType(messages[2]!));
  expect(messageType(message)).not.toBe(messageType(messages[1]!));
  const long = { ...message, text: "xyz".repeat(2_000) };
  expect(messageType(long)).not.toBe(messageType({ ...long, id: "other" }));
});

test("remembers a visible message by identity and inset even when mounted rows are out of order", () => {
  const viewport = document.createElement("div");
  viewport.getBoundingClientRect = () => new DOMRect(0, 52, 740, 560);
  function row(id: string, top: number, height: number) {
    const message = document.createElement("article");
    message.dataset.messageId = id;
    message.getBoundingClientRect = () => new DOMRect(0, top, 740, height);
    viewport.append(message);
  }
  row("offscreen pin", 13_500, 44);
  row("below", 282, 54);
  row("above", -60, 36);
  row("current", 73, 140);
  expect(visibleAnchor(viewport)).toEqual({ id: "current", top: 21 });
  viewport.replaceChildren();
  row("tall", -550, 1_600);
  expect(visibleAnchor(viewport)).toEqual({ id: "tall", top: -602 });
  viewport.replaceChildren();
  expect(visibleAnchor(viewport)).toBeUndefined();
});
