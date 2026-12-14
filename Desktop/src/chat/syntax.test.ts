import { expect, test } from "vitest";
import { highlightCode } from "./syntax";

test("highlights a common JavaScript call like the transcript code surface", () => {
  const highlighted = highlightCode("console.log(42)", "js");
  expect(highlighted.filter(({ color }) => color).map(({ text, color }) => [text, color])).toEqual([
    ["console", "declaration"], ["log", "function"], ["42", "literal"],
  ]);
});
