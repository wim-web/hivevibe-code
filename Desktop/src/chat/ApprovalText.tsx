// Adapted from T3 Code v0.1.16, components/chat/ApprovalText.tsx (MIT).
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n";
import { cn } from "../ui/cn";
import { approvalTextParts, type ApprovalTextPart } from "./approvalTextParts";

interface Props { text: string; label: string; command: boolean }

export function ApprovalText({ text, label, command }: Props) {
  const { parts, tail, hiddenLength } = useMemo(() => approvalTextParts(text), [text]);
  return <>
    <ApprovalTextBox parts={parts} command={command} label={label} detail={hiddenLength ? "cut" : "complete"} />
    {hiddenLength > 0 && <>
      <span className="block font-sans text-xs text-warning-foreground">
        {t("… " + hiddenLength.toLocaleString() + " characters omitted. The text ends with",
          "… 中間の " + hiddenLength.toLocaleString() + " 文字を省略しました。以下は末尾の内容です。")}
      </span>
      <ApprovalTextBox parts={tail} command={command} label={label} detail="end" />
    </>}
  </>;
}

function ApprovalTextBox({ parts, command, label, detail }: Omit<Props, "text"> & {
  parts: readonly ApprovalTextPart[]; detail: "complete" | "cut" | "end";
}) {
  const ref = useRef<HTMLElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    if (detail === "end") box.scrollTop = box.scrollHeight;
    const measure = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [parts, detail]);
  return <>
    <code ref={ref} aria-label={label} data-approval-detail={detail} tabIndex={0}
      className={cn("block max-h-40 min-w-0 overflow-auto whitespace-pre-wrap font-mono text-xs leading-5 text-foreground select-text! wrap-anywhere [scrollbar-width:thin] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        !command && "font-sans text-muted-foreground")}>
      {parts.map((part, index) => part.named
        ? <span key={index} className="rounded-xs bg-warning-surface text-warning-foreground">{part.text}</span>
        : part.text)}
    </code>
    {clipped && <span className="block font-sans text-xs text-warning-foreground">
      {t("Scroll to read all of it.", "スクロールして全文を確認できます。")}
    </span>}
  </>;
}
