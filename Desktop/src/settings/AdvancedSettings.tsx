// Adapted from T3 Code v0.1.16, apps/web/src/components/settings/AdvancedSettings.tsx (MIT).
import { t } from "../i18n";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

export function AdvancedSettings({ reveal, children }: { reveal?: string; children: ReactNode }) {
  const [open, setOpen] = useState(!!reveal);
  const [last, setLast] = useState(reveal);
  if (last !== reveal) {
    setLast(reveal);
    if (reveal) setOpen(true);
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-b-xl px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-none sm:px-4">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        {t("Advanced", "詳細設定")}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="border-t border-border/50 *:not-first:border-t *:not-first:border-border/50 [&_[data-slot=settings-row]]:rounded-none">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
