import { memo, useEffect, useState, type ReactNode } from "react";
import type { DiffsHighlighter } from "@pierre/diffs";

const aliases: Readonly<Record<string, string>> = {
  js: "javascript", ts: "typescript", py: "python", rb: "ruby", sh: "shellscript", bash: "shellscript",
  yaml: "yaml", yml: "yaml", md: "markdown", cs: "csharp", rs: "rust", vue: "vue", zsh: "shellscript",
};

export function syntaxLanguage(value?: string) {
  if (value?.includes("://")) return "text";
  const key = value?.toLowerCase().split(/[\s{,:]/, 1)[0] ?? "";
  return Object.hasOwn(aliases, key) ? aliases[key]! : !Object.hasOwn(Object.prototype, key) && /^[a-z][a-z0-9.+#-]{0,35}$/.test(key) ? key : "text";
}

export interface CodeToken { text: string; color?: string }

// Use text nodes rather than injecting the highlighter's HTML into the workspace.
export function syntaxTokens(highlighter: DiffsHighlighter, code: string, lang: string, theme: string): CodeToken[] {
  const result = highlighter.codeToTokens(code, { lang, theme });
  const out: CodeToken[] = [];
  let at = 0;
  for (const row of result.tokens) {
    for (const token of row) {
      if (token.offset > at) out.push({ text: code.slice(at, token.offset) });
      out.push({ text: token.content, color: token.color ?? result.fg });
      at = token.offset + token.content.length;
    }
  }
  if (at < code.length) out.push({ text: code.slice(at) });
  if (out.map(token => token.text).join("") !== code) return [{ text: code }];
  return out;
}

function colored(token: CodeToken, key: number) {
  return token.color ? <span key={key} style={{ color: token.color }}>{token.text}</span> : token.text;
}

// A single highlight pass retains the grammar state across multi-line comments and strings.
export function tokenLines(tokens: readonly CodeToken[]) {
  const lines: CodeToken[][] = [[]];
  for (const token of tokens) {
    const pieces = token.text.split(/\r\n?|\n/);
    for (const [index, text] of pieces.entries()) {
      if (index) lines.push([]);
      if (text) lines[lines.length - 1]!.push({ ...token, text });
    }
  }
  return lines;
}

export const CodeTokens = memo(function CodeTokens({ code, language, children, lines }: {
  code: string; language?: string; children?: ReactNode; lines?: boolean;
}) {
  const lang = syntaxLanguage(language);
  const [result, setResult] = useState<{ lang: string; code: string; tokens: CodeToken[] }>();
  useEffect(() => {
    if (!code || code.length > 100_000 || lang === "text" || lang === "plaintext") return;
    let current = true;
    const root = document.documentElement;
    const draw = async () => {
      try {
        const { DIFF_THEME_NAMES, getSyntaxHighlighterPromise } = await import("./syntaxHighlighting");
        const highlighter = await getSyntaxHighlighterPromise(lang);
        if (!current) return;
        const theme = root.classList.contains("dark") ? DIFF_THEME_NAMES.dark : DIFF_THEME_NAMES.light;
        setResult({ lang, code, tokens: syntaxTokens(highlighter, code, lang, theme) });
      } catch {
        // Unknown fences and incomplete snippets stay readable with the built-in fallback.
      }
    };
    void draw();
    const observer = new MutationObserver(() => void draw());
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => { current = false; observer.disconnect(); };
  }, [lang, code]);
  const tokens = result?.lang === lang && result.code === code ? result.tokens : undefined;
  if (lines) return tokenLines(tokens ?? [{ text: code }]).map((line, index) =>
    <span key={index} className="hvc-files-source-line" data-line={index + 1}>
      <span>{line.length ? line.map(colored) : "\u200b"}</span>
    </span>);
  return tokens ? tokens.map(colored) : children ?? code;
});
