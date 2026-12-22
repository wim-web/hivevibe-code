import { ChevronRight, Pencil, Undo2 } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { Project } from "../domain";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Row, Section } from "./components";
import type { ProjectOverride, SettingsInvoke, SettingsRequest } from "./contract";

type Scope = {
  project?: Project;
  projects: Project[];
  choose: (id?: string) => void;
  invoke: SettingsInvoke;
};
type Notice = { row: string; text: string; undoID?: string };
type Controls = Scope & {
  notice?: Notice;
  report: (notice?: Notice) => void;
};
const Context = createContext<Controls | null>(null);

export function ThreadControls({ children, ...scope }: Scope & { children: ReactNode }) {
  const [notice, report] = useState<Notice>();
  return <Context value={{ ...scope, notice, report }}>{children}</Context>;
}

export function ThreadSection({ title, children, id, overridable, links }: {
  title: string; children: ReactNode; id?: string; overridable?: boolean; links?: boolean;
}) {
  const { project, choose } = useContext(Context)!;
  const locked = !!project && !overridable;
  return <Section title={title} id={id} readOnly={locked && !links} action={locked
    ? <Button size="xs" variant="outline" onClick={() => choose()}>{t("Edit global settings", "全体設定で編集")}</Button>
    : !project && <span className="text-xs text-muted-foreground">{overridable
      ? t("Defaults save automatically. Fixed values stay in place.", "既定値は自動保存され、固定した値は変わりません。")
      : t("Global only", "全体のみ")}</span>}>{children}</Section>;
}

type BatchField<T> = {
  title: string; base: T; label: (value: T) => string;
  override: (project: Project) => T | undefined;
  fixed: (value: T) => ProjectOverride;
  picker: (value: T, change: (next?: T) => void, busy: boolean) => ReactNode;
  permission?: (value: T) => string;
};
type SettingRowProps<T> = BatchField<T> & {
  id: string; children: ReactNode;
  description?: string; inherit: () => void; reset?: () => void; disabled?: boolean;
};

function OverrideDialog<T>({ field, busy, error, close, apply }: {
  field: BatchField<T>; busy: boolean; error: string; close: () => void; apply: (ids: string[], value?: T) => void;
}) {
  const { choose, projects } = useContext(Context)!;
  const { title, base, label, override, picker, permission } = field;
  const [following, setFollowing] = useState(false);
  const [value, setValue] = useState<T>(() => base);
  const [selected, setSelected] = useState(() => new Set(projects.map(p => p.id)));
  const rows = projects.flatMap(project => {
    const current = override(project);
    if (following && current == null) return [];
    const unchanged = !following && (typeof current === "object" ? JSON.stringify(current) === JSON.stringify(value) : current === value);
    return [{ project, unchanged, current: current == null ? t("Using default", "既定値を使用") : label(current) }];
  });
  const ids = rows.filter(row => !row.unchanged).map(row => row.project.id);
  const targets = ids.filter(id => selected.has(id));
  const all = ids.length > 0 && targets.length === ids.length;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogPopup showCloseButton={false} className="max-h-[min(90dvh,42rem)]">
      <DialogHeader className="shrink-0">
        <DialogTitle className="text-base">{permission ? t(`${title} permissions`, `${title} の権限`) : title}</DialogTitle>
        <ToggleGroup aria-label={t("How to apply", "適用方法")} className="w-full" disabled={busy}
          value={[following ? "inherit" : "fixed"]} onValueChange={next => {
            if (next.length) setFollowing(next[0] === "inherit");
          }}>
          <Toggle className="flex-1" value="fixed">{t("Set a fixed value", "値を固定")}</Toggle>
          <Toggle className="flex-1" value="inherit">{t("Use default", "既定値を使用")}</Toggle>
        </ToggleGroup>
        <DialogDescription className="text-sm leading-relaxed">{following
          ? t("Remove project overrides. Future changes to the default will apply.", "個別設定を解除し、今後は既定値の変更を反映します。")
          : t("Keep this value for the selected projects even if the default changes.", "選択したプロジェクトでは、既定値を変更してもこの値を維持します。")}
        </DialogDescription>
        <div className="rounded-lg bg-muted/60 px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-xs text-muted-foreground">{following ? t("Current default", "現在の既定値") : t("Fixed value", "固定する値")}</span>
            {following ? <strong className="text-sm font-medium wrap-anywhere">{label(base)}</strong>
              : picker(value, next => { if (next == null) setFollowing(true); else setValue(next); }, busy)}
          </div>
          {permission && <p className="mt-1 text-xs text-muted-foreground">{permission(following ? base : value)}</p>}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox disabled={busy || !ids.length} checked={all} indeterminate={!all && targets.length > 0}
              onCheckedChange={checked => setSelected(new Set(checked ? ids : []))}/>
            {t("Select all", "すべて選択")}
          </label>
          <span className="pe-8">{t("Current setting", "現在の設定")}</span>
        </div>
      </DialogHeader>
      <DialogPanel className="pb-3">
        {!ids.length && <p className="text-sm text-muted-foreground">{following
          ? t("All projects already use the default.", "すべてのプロジェクトが既定値を使用中です。")
          : t("All projects already have this fixed value.", "すべてのプロジェクトでこの値に固定済みです。")}</p>}
        <div className="divide-y divide-border/50">
          {rows.map(({ project, current, unchanged }) => {
            const edit = t(`Edit ${project.title}`, `${project.title}を編集`);
            return <div key={project.id} className="flex min-w-0 items-center gap-2 hover:bg-accent/40">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 text-sm has-data-disabled:cursor-default has-data-disabled:opacity-60" title={project.path}>
                <Checkbox aria-label={project.title} aria-description={project.path} checked={!unchanged && selected.has(project.id)} disabled={busy || unchanged}
                  onCheckedChange={checked => {
                    const next = new Set(targets);
                    if (checked) next.add(project.id); else next.delete(project.id);
                    setSelected(next);
                  }}/>
                <ProjectIcon project={project} size={16}/>
                <span className="min-w-0 flex-1 truncate">{project.title}</span>
                <span className="max-w-[45%] text-right text-xs wrap-anywhere text-muted-foreground">{current}</span>
              </label>
              <Button variant="ghost-muted" size="icon-xs" disabled={busy} aria-label={edit} title={edit}
                onClick={() => { close(); choose(project.id); }}><Pencil/></Button>
            </div>;
          })}
        </div>
      </DialogPanel>
      {error && <p role="alert" className="settings-error">{error}</p>}
      <DialogFooter className="shrink-0">
        <Button variant="outline" size="sm" disabled={busy} data-slot="dialog-action" onClick={close}>
          {t("Cancel", "キャンセル")}
        </Button>
        <Button size="sm" disabled={busy || !targets.length} onClick={() => apply(targets, following ? undefined : value)}>
          {following ? t(`Use default for ${targets.length}`, `${targets.length}件で既定値を使用`)
            : t(`Set fixed value for ${targets.length}`, `${targets.length}件に適用`)}
        </Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}

export function ThreadSettingRow<T>(props: SettingRowProps<T>) {
  const { id, title, children, base, label, override, fixed, description, inherit, reset, disabled } = props;
  const { projects, project, notice, report, invoke } = useContext(Context)!;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const defaultLabel = label(base);
  const count = project ? 0 : projects.filter(p => override(p) != null).length;
  const apply = async (request: Extract<SettingsRequest, { action: "setProjectOverrides" | "clearProjectOverrides" | "undoProjectOverrides" }>) => {
    setError("");
    setBusy(true);
    try {
      const result = await invoke(request);
      if (request.action === "undoProjectOverrides") report();
      else {
        const total = request.projectIDs.length;
        report({ row: id, undoID: result.undoID, text: request.action === "clearProjectOverrides"
          ? t(`${total} now use the default.`, `${total}件を「既定値を使用」に変更しました。`)
          : t(`Set a fixed value for ${total}.`, `${total}件の値を固定しました。`) });
      }
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  const undoID = notice?.undoID;
  const feedback = !project && notice?.row === id && <div role="status" className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
      {notice.text}
      {undoID && <Button size="xs" variant="outline" disabled={busy}
        onClick={() => void apply({ action: "undoProjectOverrides", undoID })}>{t("Undo", "元に戻す")}</Button>}
  </div>;
  const failure = !open && error && <p role="alert" className="settings-error">{error}</p>;
  const status = () => {
    if (project) {
      if (override(project) == null) return t("Using default", "既定値を使用中");
      return <>
        <span className="wrap-anywhere">{t(`Default is ${defaultLabel}`, `既定値は「${defaultLabel}」`)}</span>
        <InlineButton disabled={disabled} onClick={inherit}><Undo2 className="size-3"/>{t("Use default", "既定値に戻す")}</InlineButton>
      </>;
    }
    return <>
      <span>{count ? t(`${count} fixed`, `${count}件で固定中`)
        : t(`All ${projects.length} use default`, `全${projects.length}件で既定値を使用`)}</span>
      <InlineButton className="text-primary" aria-haspopup="dialog" disabled={busy || disabled}
        aria-label={t(`Apply ${title} to projects`, `${title}をプロジェクトに適用`)}
        onClick={() => { setError(""); setOpen(true); }}>
        {t("Apply to projects", "プロジェクトに適用")}<ChevronRight className="size-3.5"/>
      </InlineButton>
    </>;
  };
  return <Row id={id} title={title} description={description} reset={project ? undefined : reset}
    preview={(feedback || failure) && <>{feedback}{failure}</>}>
    <div className="thread-setting-control">
      {children}
      {projects.length > 0 && <div className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        {status()}
      </div>}
    </div>
    {open && !project && <OverrideDialog field={props} busy={busy || !!disabled} error={error}
      close={() => { setOpen(false); setError(""); }}
      apply={(projectIDs, value) => void apply(value == null
        ? { action: "clearProjectOverrides", setting: fixed(base).setting, projectIDs }
        : { action: "setProjectOverrides", override: fixed(value), projectIDs })}/>}
  </Row>;
}
