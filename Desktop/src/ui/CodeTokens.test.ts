import { expect, test } from "vitest";
import { syntaxLanguage, syntaxTokens, tokenLines } from "./CodeTokens";
import { getSyntaxHighlighterPromise, DIFF_THEME_NAMES } from "./syntaxHighlighting";

test("Pierre highlights the same code tokens in shared dark and light themes without changing text", async () => {
  const language = syntaxLanguage("js");
  const highlighter = await getSyntaxHighlighterPromise(language);
  const sample = "console.log(42)\n\n// 日本語の行も保持\nconst s = 'ok';\n";
  for (const theme of Object.values(DIFF_THEME_NAMES)) {
    const tokens = syntaxTokens(highlighter, sample, language, theme);
    expect(tokens.map(item => item.text).join("")).toEqual(sample);
    expect(tokens[0]?.color).toBeTruthy();
    expect(tokens[2]?.color).not.toBe(tokens[0]?.color);
    if (theme === DIFF_THEME_NAMES.dark) expect(tokens[0]).toEqual({ text: "console", color: "#ffa359" });
  }
});

test("a malformed fence stays plain text", () => {
  expect(syntaxLanguage("https://example.invalid/script")).toBe("text");
  expect(syntaxLanguage("constructor")).toBe("text");
  expect(syntaxLanguage("ts {2-4}")).toBe("typescript");
});

test("file preview keeps one gutter entry per logical line including empty lines", () => {
  expect(tokenLines([{ text: "a\r\n\r\ncd", color: "#abc" }, { text: "ef\n" }]))
    .toEqual([[{ text: "a", color: "#abc" }], [], [{ text: "cd", color: "#abc" }, { text: "ef" }], []]);
});
