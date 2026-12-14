// Adapted from T3 Code v0.1.16, apps/web/src/components/settings/SettingsFontPreviews.tsx (MIT).
import { useEffect, useRef, type ReactNode } from "react";
import { Box, FileCode2 } from "lucide-react";
import { t } from "../i18n";
import { terminalAppearance } from "../terminal/appearance";

export function PromptFontPreview() {
  return <div className="rounded-lg border border-border bg-background px-3 py-2">
    <div contentEditable="plaintext-only" suppressContentEditableWarning role="textbox" aria-multiline="true"
      aria-label={t("Prompt font preview", "プロンプトのフォントのプレビュー")}
      style={{ fontFamily: "var(--prompt-font)", fontSize: "var(--prompt-size)" }}
      className="max-h-42 overflow-auto leading-[1.6] outline-none">
      Use <span className="inline-flex items-center gap-0.5 align-middle font-medium text-fuchsia-700 dark:text-fuchsia-200"><Box size={13}/>frontend-design</span>
      {" to fix the flaky test in "}<span className="font-medium text-cyan-700 dark:text-cyan-300">surface.test.ts</span>
      {" and align the header with "}<span className="font-medium text-cyan-700 dark:text-cyan-300">SettingsPanels.tsx</span>{" before shipping."}
    </div>
  </div>;
}

function PreviewLine({ number, style, children }: { number: number; style?: string; children: ReactNode }) {
  return <div className={style}>
    <span className="mr-2 inline-block w-8 border-r border-border/40 pr-2 text-right text-muted-foreground">{number}</span>
    {children}
  </div>;
}

export function CodeFontPreview() {
  return <div className="overflow-x-auto bg-foreground/[0.055] pb-2"
    aria-label={t("Code font preview", "コードのフォントのプレビュー")} role="img">
    <div className="flex h-11 items-center gap-2 px-4 text-xs"><FileCode2 className="size-4 text-sky-500"/>src/formatUser.ts</div>
    <div className="min-w-max whitespace-pre leading-[1.54]" style={{ fontFamily: "var(--mono)", fontSize: "var(--code-size)" }}>
      <PreviewLine number={1}><span className="text-rose-600 dark:text-rose-400">export function</span>{" "}
        <span className="text-violet-600 dark:text-violet-400">formatUser</span>{"(user: User) {"}</PreviewLine>
      <PreviewLine number={2} style="border-l-4 border-red-500 bg-red-400/20">{"  return user.name.toUpperCase();"}</PreviewLine>
      <PreviewLine number={2} style="border-l-4 border-emerald-500 bg-emerald-400/20">{"  return `${user.name} <${user.email}>`; // 0O 1lI"}</PreviewLine>
      <PreviewLine number={3}>{"}"}</PreviewLine>
    </div>
  </div>;
}

const TERMINAL_PROMPT =
  "\x1b[1;32m→\x1b[0m \x1b[1;36mt3code\x1b[0m \x1b[1;34mgit:(\x1b[1;31mmain\x1b[1;34m)\x1b[0m \x1b[1;33m✗\x1b[0m ";
const TERMINAL_PREVIEW_TRANSCRIPT =
  `${TERMINAL_PROMPT}vpr dev\r\n` +
  "\r\n" +
  "  \x1b[1;32mVITE\x1b[0m \x1b[32mv7.1.1\x1b[0m  \x1b[2mready in\x1b[0m \x1b[1m1.24s\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[32m→\x1b[0m  \x1b[2mLocal:\x1b[0m    \x1b[4;36mhttp://127.0.0.1:5173/\x1b[0m\r\n" +
  "  \x1b[32m→\x1b[0m  \x1b[2mNetwork:\x1b[0m  \x1b[4;36mhttp://192.168.1.24:5173/\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[32m✓ 85 passed\x1b[0m   \x1b[33m△ 2 warnings\x1b[0m   \x1b[31m✗ 0 failed\x1b[0m\r\n" +
  "\r\n" +
  "  \x1b[42;30m READY \x1b[0m \x1b[2mwatching for changes, press\x1b[0m \x1b[1mq\x1b[0m \x1b[2mto quit\x1b[0m\r\n" +
  "\r\n" +
  TERMINAL_PROMPT;
const TERMINAL_PREVIEW_ROWS = TERMINAL_PREVIEW_TRANSCRIPT.split("\r\n").length;


// Only render sample output. The preview never creates a shell or sends input.
export function TerminalFontPreview({ size, family }: { size: number; family: string }) {
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = node.current;
    if (!element || !element.ownerDocument.defaultView?.matchMedia) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void import("@xterm/xterm").then(({ Terminal }) => {
      if (disposed) return;
      const terminal = new Terminal({ ...terminalAppearance(element), disableStdin: true,
        rows: TERMINAL_PREVIEW_ROWS, cols: 95, scrollback: 0, cursorBlink: false, lineHeight: 1.2 });
      terminal.open(element);
      terminal.write(TERMINAL_PREVIEW_TRANSCRIPT);
      const observer = new MutationObserver(() => { terminal.options.theme = terminalAppearance(element).theme; });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
      cleanup = () => { observer.disconnect(); terminal.dispose(); };
    });
    return () => { disposed = true; cleanup?.(); };
  }, [size, family]);
  return <div className="overflow-hidden rounded-lg border border-border bg-background p-1"
    aria-label={t("Terminal font preview", "ターミナルのフォントのプレビュー")} role="img">
    <div ref={node} className="pointer-events-none" inert />
  </div>;
}
