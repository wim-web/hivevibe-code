import { Check, ChevronRight, Pencil, Undo2 } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { Project } from "../domain";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Row, Section } from "./components";
import type { ProjectSetting, SettingsInvoke, SettingsRequest } from "./contract";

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
      ? t("Changes save automatically. Project overrides stay in place.", "変更は自動保存され、個別設定は維持されます。")
      : t("Global only", "全体のみ")}</span>}>{children}</Section>;
}

type SettingRowProps = {
  id: string; title: string; setting: ProjectSetting; children: ReactNode;
  defaultLabel: string; overrideLabel: (project: Project) => string | undefined;
  description?: string; inherit: () => void; reset?: () => void; disabled?: boolean;
};

type Override = { project: Project; label: string };

function OverrideDialog({ title, defaultLabel, permission, overrides, disabled, busy, error, close, apply }: {
  title: string; defaultLabel: string; permission?: string; overrides: Override[];
  disabled?: boolean; busy: boolean; error: string; close: () => void; apply: (ids: string[]) => void;
}) {
  const { choose } = useContext(Context)!;
  const ids = overrides.map(({ project }) => project.id);
  const [selected, setSelected] = useState(() => new Set(ids));
  const targets = ids.filter(id => selected.has(id));
  const all = ids.length > 0 && targets.length === ids.length;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogPopup showCloseButton={false} className="max-h-[min(80dvh,38rem)]">
      <DialogHeader className="shrink-0">
        <DialogTitle className="text-base">{permission ? t(`${title} permissions`, `${title} の権限`) : title}</DialogTitle>
        <DialogDescription className="text-sm leading-relaxed">
          {t("Clear the selected overrides. These projects will follow future changes to the default.",
            "選択したプロジェクトの個別設定を解除します。今後は既定値の変更が反映されます。")}
        </DialogDescription>
        <div className="mt-1 rounded-lg bg-muted/60 px-3 py-2">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="text-xs text-muted-foreground">{t("Default", "既定値")}</span>
            <strong className="text-sm font-medium wrap-anywhere">{defaultLabel}</strong>
          </div>
          {permission && <p className="mt-1 text-xs text-muted-foreground">{permission}</p>}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox disabled={busy || !ids.length} checked={all} indeterminate={!all && targets.length > 0}
              onCheckedChange={value => setSelected(new Set(value ? ids : []))}/>
            {t("Select all", "すべて選択")}
          </label>
          <span className="pe-8">{t("Current setting", "現在の個別設定")}</span>
        </div>
      </DialogHeader>
      <DialogPanel className="pb-3">
        {!ids.length && <p className="text-sm text-muted-foreground">{t("No project overrides remain.", "個別設定のあるプロジェクトはありません。")}</p>}
        <div className="divide-y divide-border/50">
          {overrides.map(({ project, label }) => {
            const edit = t(`Edit ${project.title}`, `${project.title}を編集`);
            return <div key={project.id} className="flex min-w-0 items-center gap-2 hover:bg-accent/40">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 text-sm" title={project.path}>
                <Checkbox aria-label={project.title} aria-description={project.path} checked={selected.has(project.id)} disabled={busy}
                  onCheckedChange={value => setSelected(previous => {
                    const next = new Set(previous);
                    if (value) next.add(project.id); else next.delete(project.id);
                    return next;
                  })}/>
                <ProjectIcon project={project} size={16}/>
                <span className="min-w-0 flex-1 truncate">{project.title}</span>
                <span className="max-w-[45%] text-right text-xs wrap-anywhere text-muted-foreground">{label}</span>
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
        <Button size="sm" disabled={busy || disabled || !targets.length} onClick={() => apply(targets)}>
          {t(`Apply default to ${targets.length}`, `${targets.length}件に既定値を適用`)}
        </Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}

export function ThreadSettingRow({ id, title, setting, children, defaultLabel, overrideLabel, description, inherit, reset, disabled }: SettingRowProps) {
  const { projects, project, notice, report, invoke } = useContext(Context)!;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const own = project && overrideLabel(project) != null;
  const overrides = project ? [] : projects.flatMap(p => {
    const label = overrideLabel(p);
    return label == null ? [] : [{ project: p, label }];
  });
  const count = overrides.length;
  const inherited = projects.length - count;
  const apply = async (request: Extract<SettingsRequest, { action: "clearProjectOverrides" | "undoProjectOverrides" }>) => {
    setError("");
    setBusy(true);
    try {
      const result = await invoke(request);
      if (request.action === "undoProjectOverrides") report();
      else {
        const total = request.projectIDs.length;
        report({ row: id, undoID: result.undoID, text: t(`Applied the default to ${total}.`, `${total}件に既定値を適用しました。`) });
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
      if (!own) return t("Using default", "既定値を使用中");
      return <>
        <span className="wrap-anywhere">{t(`Default is ${defaultLabel}`, `既定値は「${defaultLabel}」`)}</span>
        <InlineButton disabled={disabled} onClick={inherit}><Undo2 className="size-3"/>{t("Use default", "既定値に戻す")}</InlineButton>
      </>;
    }
    if (!count) return <><Check className="size-3.5"/>{t(`Applied to all ${projects.length}`, `全${projects.length}件に適用済み`)}</>;
    return <>
      <span>{t(`${inherited} using default`, `${inherited}件に適用中`)}</span>
      <InlineButton className="text-primary" aria-haspopup="dialog" disabled={busy || disabled}
        aria-label={t(`Manage project overrides for ${title} (${count})`, `${title}の個別設定を管理（${count}件）`)}
        onClick={() => { setError(""); setOpen(true); }}>
        {t(count === 1 ? "1 project override" : `${count} project overrides`, `個別設定 ${count}件`)}<ChevronRight className="size-3.5"/>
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
    {open && <OverrideDialog title={title} defaultLabel={defaultLabel} overrides={overrides}
      permission={typeof setting === "object" ? description : undefined} disabled={disabled} busy={busy} error={error}
      close={() => { setOpen(false); setError(""); }}
      apply={projectIDs => void apply({ action: "clearProjectOverrides", setting, projectIDs })}/>}
  </Row>;
}
