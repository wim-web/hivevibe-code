import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "../ui/alert-dialog";
import { useEffect, useState, type ReactNode } from "react";
import { Undo2 } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { t } from "../i18n";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Button } from "../ui/button";
import { SettingsGroup } from "../ui/SettingsGroup";

// Layout adapted from T3 Code v0.1.16, apps/web/src/components/settings/settingsLayout.tsx.
export function Section({ title, children, id, action, readOnly }: { title?: string; children: ReactNode; id?: string; action?: ReactNode; readOnly?: boolean }) {
  return <section className={title ? "space-y-2.5" : undefined} id={id} tabIndex={id ? -1 : undefined}>
    {title && <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 sm:px-4">
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      {action}
    </div>}
    <SettingsGroup inert={readOnly} className={readOnly ? "opacity-70" : undefined}>{children}</SettingsGroup>
  </section>;
}

export function Row({ title, description, id, reset, children, preview, body }: {
  title: ReactNode; description?: ReactNode; id?: string; reset?: () => void; children?: ReactNode; preview?: ReactNode; body?: ReactNode;
}) {
  const resetLabel = t(`Reset ${title} to default`, `${title}をデフォルトに戻す`);
  return <div data-slot="settings-row" className={"group/settings-row @container/settings-row rounded-xl px-3 sm:px-4 " + (body ? "pt-3 pb-1" : "py-3")}
    id={id} tabIndex={id ? -1 : undefined}>
    <div className="flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-h-5 items-center gap-1.5">
          <h3 className="min-w-0 text-sm font-medium text-foreground">{title}</h3>
          {reset && <span className="inline-flex size-5 shrink-0 items-center justify-center">
            <Tooltip>
              <TooltipTrigger render={<Button size="icon-micro" variant="ghost-muted" aria-label={resetLabel}
                onClick={event => {
                  event.stopPropagation();
                  event.currentTarget.closest<HTMLElement>('[data-slot="settings-row"]')?.focus({ preventScroll: true });
                  reset();
                }}><Undo2 className="size-3"/></Button>}/>
              <TooltipPopup side="top">{t("Reset to default", "デフォルトに戻す")}</TooltipPopup>
            </Tooltip>
          </span>}
        </div>
        {description && <div className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">{description}</div>}
      </div>
      {children && <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:min-w-40">{children}</div>}
    </div>
    {body}
    {preview && <div className="mt-1 space-y-2">{preview}</div>}
  </div>;
}

export function Toggle({ label, value, onChange, disabled }: {
  label: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return <Switch aria-label={label} checked={value} onCheckedChange={onChange} disabled={disabled}/>;
}

export function Choice<T extends string>({ label, value, choices, onChange, className = "w-40" }: {
  label: string; value: T; choices: readonly (readonly [T, string, string?])[]; onChange: (value: T) => void; className?: string;
}) {
  return <FieldSelect aria-label={label} value={value} valueLabel={choices.find(([key]) => key === value)?.[1]}
    className={className} onValueChange={next => {
      const option = choices.find(([key]) => key === next);
      if (option) onChange(option[0]);
    }}>{choices.map(([key, title, menuTitle]) => <SelectItem value={key} key={key}>{menuTitle ?? title}</SelectItem>)}</FieldSelect>;
}

export function DraftField({ label, value, onSave, placeholder, multiline, type, min, max, className, path }: {
  label: string; value: string; onSave: (value: string) => boolean | Promise<boolean>;
  placeholder?: string; multiline?: boolean; type?: "number"; min?: number; max?: number; className?: string; path?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const onBlur = async () => {
    const next = multiline ? draft : draft.trim();
    if (next === value) { setDraft(next); return; }
    if (await onSave(next)) setDraft(current => current === draft ? next : current);
  };
  const field = { "aria-label": label, value: draft, placeholder, onBlur, className };
  if (multiline) return <Textarea {...field} rows={5} onChange={event => setDraft(event.target.value)}/>;
  return <Input {...field} nativeInput size="sm" className={className ?? (type === "number" ? "w-20" : "w-56")} type={type ?? "text"} min={min} max={max}
    onChange={event => setDraft(event.target.value)} onKeyDown={event => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.currentTarget.blur();
      }
    }} onPaste={path ? event => {
      const pasted = unpackPath(event.clipboardData.getData("text/plain"));
      if (!pasted) return;
      event.preventDefault();
      setDraft(pasted);
    } : undefined}/>;
}

function unpackPath(value: string) {
  const text = value.trim();
  const quoted = /^(?:'((?:[^']|'\\'')+)'|"([^"]+)")$/.exec(text);
  const path = quoted ? (quoted[1]?.replaceAll("'\\''", "'") ?? quoted[2] ?? "") : text;
  if (/^(?:\\\\|[a-z]:[\\/])/i.test(path)) return path;
  if (!path.startsWith("/") && !path.startsWith("~/")) return;
  return quoted ? path : path.replace(/\\([\s'"\\()[\]{}<>|&;$`!*?#~^=])/g, "$1");
}

export function ConfirmBox({ title, description, label, cancel, confirm }: {
  title: string; description: ReactNode; label?: string; cancel: () => void; confirm: () => void;
}) {
  return <AlertDialog open onOpenChange={open => { if (!open) cancel(); }}>
    <AlertDialogPopup>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <Button variant="outline" size="sm" data-slot="dialog-action" onClick={cancel}>{t("Cancel", "キャンセル")}</Button>
        <Button variant="destructive" size="sm" onClick={confirm}>{label ?? t("Confirm", "確定")}</Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  </AlertDialog>;
}
