// T3 Code v0.1.16 CommandPaletteContent.tsx (MIT).
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "../i18n";
import { CommandFooter } from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";

export function PaletteFooter({ action, escape, back, children }: {
  action?: string; escape?: string; back?: boolean; children?: ReactNode;
}) {
  return <CommandFooter className="max-sm:flex-col max-sm:items-start">
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      <KbdGroup><Kbd><ArrowUp /></Kbd><Kbd><ArrowDown /></Kbd><span>{t("Navigate", "移動")}</span></KbdGroup>
      {action && <KbdGroup><Kbd>Enter</Kbd><span>{action}</span></KbdGroup>}
      {back && <KbdGroup><Kbd>Backspace</Kbd><span>{t("Back", "戻る")}</span></KbdGroup>}
      <KbdGroup><Kbd>Esc</Kbd><span>{escape ?? t("Close", "閉じる")}</span></KbdGroup>
    </div>
    {children}
  </CommandFooter>;
}
