import { ChevronRight, Globe, Layers, Undo2 } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { Project } from "../domain";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Section } from "./components";
import type { ProjectSetting, SettingsInvoke } from "./contract";

type Scope = {
  project?: Project;
  projects: Project[];
  choose: (id?: string) => void;
  invoke: SettingsInvoke;
};
type Notice = { row: string; text: string; undoID?: string };
type Controls = Scope & {
  expanded: string;
  expand: (id: string) => void;
  notice?: Notice;
  report: (notice?: Notice) => void;
};
const Context = createContext<Controls | null>(null);

export function ThreadControls({ children, initial, ...scope }: Scope & { children: ReactNode; initial: string }) {
  const [expanded, expand] = useState(initial);
  const [notice, report] = useState<Notice>();
  return <Context value={{ ...scope, expanded, expand, notice, report }}>{children}</Context>;
}

export function ThreadSection({ title, children, id, overridable, links }: {
  title: string; children: ReactNode; id?: string; overridable?: boolean; links?: boolean;
}) {
  const { project, choose } = useContext(Context)!;
  const locked = !!project && !overridable;
  return <Section title={title} id={id} readOnly={locked && !links} action={<>
    {overridable
      ? <span className="thread-scope-label override"><Layers/>{t("Can override per project", "プロジェクト別に上書き可")}</span>
      : <span className="thread-scope-label"><Globe/>{t("Global only", "全体のみ")}</span>}
    {locked && <Button size="xs" variant="outline" className="ms-auto" onClick={() => choose()}>
      {t("Edit global settings", "全体設定で編集")}
    </Button>}
  </>}>{children}</Section>;
}

type Picker = "inspect" | "some" | "all";
type SettingRowProps = {
  id: string; title: string; setting: ProjectSetting; children: ReactNode;
  defaultLabel: string; overrideLabel: (project: Project) => string | undefined;
  description?: string; inherit: () => void; reset?: () => void; disabled?: boolean;
};

export function ThreadSettingRow({ id, title, setting, children, defaultLabel, overrideLabel, description, inherit, reset, disabled }: SettingRowProps) {
  const { projects, project, choose, expanded, expand, notice, report, invoke } = useContext(Context)!;
  const [picker, setPicker] = useState<Picker>();
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = !project && expanded === id;
  const own = project && overrideLabel(project) != null;
  const overrides = project ? [] : projects.filter(p => overrideLabel(p) != null);
  const targets = picker === "some" ? overrides.filter(p => selected.has(p.id)) : overrides;
  const count = overrides.length;
  const inspect = picker === "inspect";
  const permission = typeof setting === "object";
  const show = (next: Picker) => {
    setSelected(new Set());
    setError("");
    setPicker(next);
  };
  const apply = async (undoID?: string) => {
    setError("");
    setBusy(true);
    try {
      const result = await invoke(undoID ? { action: "undoProjectOverrides", undoID }
        : { action: "clearProjectOverrides", setting, projectIDs: targets.map(p => p.id) });
      report(undoID ? undefined : { row: id, undoID: result.undoID, text: t(
        `Cleared ${targets.length} overrides.`, `${targets.length}件の上書きを解除しました。`) });
      setPicker(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  const applyAll = t(`Apply to all ${projects.length}`, `全${projects.length}件に適用`);
  const failure = error && <p role="alert" className="settings-error">{error}</p>;
  return <div id={id} data-slot="settings-row" tabIndex={-1} className="thread-setting-row">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 text-sm font-medium">{project ? title :
          <button className="flex min-h-7 cursor-pointer flex-wrap items-center gap-2 text-left" type="button"
            aria-expanded={open} onClick={() => expand(open ? "" : id)}>
            <ChevronRight className={open ? "size-3.5 rotate-90 text-muted-foreground" : "size-3.5 text-muted-foreground"}/>
            <span className="wrap-anywhere">{title}</span>
            <span className="text-xs font-normal text-muted-foreground">{count
              ? t(`${count} overrides`, `${count}件で上書き`) : t("No overrides", "上書きなし")}</span>
          </button>}
        </h3>
        {project && <span className={own ? "text-xs font-medium text-primary" : "text-xs text-muted-foreground"}>
          {own ? t("Overridden", "上書き中") : t("Using default", "既定値を使用")}
        </span>}
        {own && <Button variant="ghost-muted" size="xs" disabled={disabled} onClick={inherit}><Undo2/>{t("Use default", "既定に戻す")}</Button>}
        {!project && reset && <Button size="icon-micro" variant="ghost-muted" aria-label={t(`Reset ${title} to default`, `${title}をデフォルトに戻す`)} onClick={reset}><Undo2/></Button>}
      </div>
      <div className="min-w-0 max-w-full" onClickCapture={() => { if (!project) expand(id); }}
        onKeyDownCapture={event => {
          if (!project && ["Enter", " ", "ArrowUp", "ArrowDown"].includes(event.key)) expand(id);
        }}>{children}</div>
    </div>
    {own && <p className="mt-1 text-xs text-muted-foreground">{t("Default", "既定値")}　{defaultLabel}</p>}
    {open && <>
      {description && <p className="mt-1 text-xs leading-normal text-muted-foreground">{description}</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {count > 0 && <Button variant="ghost-muted" size="xs" onClick={() => show("inspect")}>{t("View overrides", "上書きを確認")}</Button>}
        <Button size="xs" className="ms-auto" variant="outline" disabled={!count || busy || disabled}
          onClick={() => permission ? show("all") : void apply()}>{applyAll}</Button>
        <Button size="xs" variant="outline" disabled={!count || busy || disabled} onClick={() => show("some")}>
          {t("Apply to selected…", "選択して適用…")}
        </Button>
      </div>
    </>}
    {!project && notice?.row === id && <div role="status" className="mt-2 flex items-center justify-end gap-2 text-xs text-muted-foreground">
      {notice.text}
      {notice.undoID && <Button size="xs" variant="outline" disabled={busy} onClick={() => void apply(notice.undoID)}>{t("Undo", "元に戻す")}</Button>}
    </div>}
    {!picker && failure}
    {picker && <Dialog open onOpenChange={value => { if (!value && !busy) { setPicker(undefined); setError(""); } }}>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{inspect ? t(`${title} overrides`, `${title}の上書き`) : picker === "all"
            ? t("Change permissions for all projects", "全プロジェクトの権限を変更") : t("Select projects", "適用するプロジェクトを選択")}</DialogTitle>
          <DialogDescription>{inspect ? t(`The current default is ${defaultLabel}.`, `現在の既定値は「${defaultLabel}」です。`)
            : t(`Clear overrides for ${title}. These projects will follow the default (currently ${defaultLabel}).`,
              `${title}の上書きを解除し、今後は既定値（現在は「${defaultLabel}」）を使用します。`)}
            {!inspect && permission && <> {description}</>}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="divide-y rounded-xl border border-border/60">
            {(inspect ? overrides : projects).map(p => {
              const label = overrideLabel(p);
              const checked = selected.has(p.id);
              return <div key={p.id} className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  {picker === "some" && <Checkbox aria-label={p.title} checked={checked && label != null} disabled={busy || label == null}
                    onCheckedChange={value => setSelected(previous => {
                      const next = new Set(previous);
                      if (value) next.add(p.id); else next.delete(p.id);
                      return next;
                    })}/>}
                  <ProjectIcon project={p} size={16}/>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{p.title}</span>
                    <span className="block truncate text-xs text-muted-foreground" title={p.path}>{p.path}</span>
                  </span>
                  <span className="max-w-[45%] text-right text-xs wrap-anywhere text-muted-foreground">
                    {label ?? t("Using default", "既定値を使用")}
                  </span>
                </label>
                {inspect && <Button size="xs" variant="ghost" onClick={() => { setPicker(undefined); choose(p.id); }}>{t("Edit", "編集")}</Button>}
              </div>;
            })}
          </div>
          {failure}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} data-slot="dialog-action" onClick={() => { setError(""); setPicker(undefined); }}>
            {inspect ? t("Close", "閉じる") : t("Cancel", "キャンセル")}
          </Button>
          {!inspect && <Button size="sm" disabled={busy || disabled || !targets.length} onClick={() => void apply()}>
            {picker === "all" ? applyAll : t(`Apply to ${targets.length}`, `${targets.length}件に適用`)}
          </Button>}
        </DialogFooter>
      </DialogPopup>
    </Dialog>}
  </div>;
}
