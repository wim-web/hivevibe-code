import { ArrowDown, ArrowUp, EyeOff, GripVertical, Pin, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent } from "react";
import type { WorkspaceInvoke } from "../commands";
import type { Project } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { projectKey, sortProjects } from "../workspace/project-order";
import { IconButton, ProjectIcon } from "./controls";
import { projectTitle } from "./model";

export function ProjectOrderEditor({ projects, visible, invoke, close }: {
  projects: Project[]; visible: Set<string>; invoke: WorkspaceInvoke; close: () => void;
}) {
  const [draft, setDraft] = useState<string[]>();
  const heading = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [draggedID, setDraggedID] = useState<string>();
  const [drop, setDrop] = useState<{ id: string; after: boolean }>();
  const items = draft ? sortProjects(projects, draft) : projects;
  const dragged = items.find(p => p.id === draggedID);
  const changed = items.some((p, i) => p !== projects[i]);
  useEffect(() => { heading.current?.focus(); }, []);

  async function save() {
    if (saving) return;
    if (!changed) return close();
    setSaving(true);
    setError(undefined);
    try {
      await invoke({ action: "reorderProjects", projectIDs: items.map(p => p.id) });
      close();
    } catch (error) {
      setSaving(false);
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  function move(project: Project, target: Project | undefined, after: boolean) {
    if (saving || !target || project.id === target.id || !!project.pinned !== !!target.pinned) return;
    const next = items.filter(p => p.id !== project.id);
    next.splice(next.indexOf(target) + Number(after), 0, project);
    setDraft(next.map(projectKey));
  }

  function finishDrag() {
    setDraggedID(undefined);
    setDrop(undefined);
  }

  function onDrag(event: DragEvent, target: Project) {
    if (!dragged || !!dragged.pinned !== !!target.pinned || dragged.id === target.id) {
      setDrop(undefined);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientY >= rect.top + rect.height / 2;
    if (event.type === "drop") {
      move(dragged, target, after);
      finishDrag();
    } else if (drop?.id !== target.id || drop.after !== after) setDrop({ id: target.id, after });
  }

  function section(pinned: boolean) {
    const rows = items.filter(p => !!p.pinned === pinned);
    if (!rows.length) return null;
    const title = pinned ? t("Pinned", "ピン留め") : t("Other projects", "その他");
    return <section aria-label={title} className="mb-4">
      <h3 className="mx-2 mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {pinned && <Pin size={12} />}{title}<span className="h-px flex-1 bg-sidebar-border" />
      </h3>
      {rows.map((project, i) => {
        const name = projectTitle(project);
        const hidden = !visible.has(projectKey(project));
        const previous = rows[i - 1], next = rows[i + 1];
        return <div className="hvc-project-order-row" data-project-order={project.id} key={project.id}
          data-drop={drop?.id === project.id ? drop.after ? "after" : "before" : undefined}
          data-dragging={dragged?.id === project.id || undefined}
          onDragOver={event => onDrag(event, project)} onDrop={event => onDrag(event, project)}
          onKeyDown={event => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const down = event.key === "ArrowDown";
            move(project, down ? next : previous, down);
          }}>
          <IconButton className="hvc-project-grip" label={t(`Move ${name} with the arrow keys or drag`, `${name} を上下キーまたはドラッグで移動`)}
            disabled={saving || rows.length === 1} draggable={!saving && rows.length > 1}
            onDragStart={event => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-hvc-project", project.id);
              event.dataTransfer.setDragImage?.(event.currentTarget.parentElement!, 12, 18);
              setDraggedID(project.id);
            }} onDragEnd={finishDrag}><GripVertical /></IconButton>
          <ProjectIcon project={project} size={18} />
          <span className="hvc-sidebar-ellipsis flex-1" title={name}>{name}</span>
          {hidden && <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <EyeOff size={12} />{t("Hidden", "非表示")}
          </span>}
          <div className="flex">
            <IconButton label={t(`Move ${name} up`, `${name} を上へ`)} disabled={!previous || saving}
              onClick={() => move(project, previous, false)}><ArrowUp /></IconButton>
            <IconButton label={t(`Move ${name} down`, `${name} を下へ`)} disabled={!next || saving}
              onClick={() => move(project, next, true)}><ArrowDown /></IconButton>
          </div>
        </div>;
      })}
    </section>;
  }

  return <div className="flex min-h-0 flex-1 flex-col" aria-busy={saving}
    onKeyDown={event => {
      if (event.key === "Escape" && !saving && !dragged) { event.stopPropagation(); close(); }
    }}>
    <h2 tabIndex={-1} ref={heading}
      className="flex items-center justify-between px-4 pb-3 text-sm font-semibold">
      {t("Reorder projects", "プロジェクトの並べ替え")}
      <span className="text-xs font-normal text-muted-foreground">{t(String(items.length), `${items.length} 件`)}</span>
    </h2>
    <div className="hvc-sidebar-scroll px-2">
      {section(true)}{section(false)}
      <p className="mx-2 mb-3 text-xs text-muted-foreground">
        {t("Drag or use the arrows to reorder projects everywhere.", "ドラッグまたは矢印で移動。すべての画面に反映されます。")}
      </p>
    </div>
    {error && <div role="alert" className="hvc-sidebar-error">{error}</div>}
    <div className="flex shrink-0 items-center gap-2 border-t border-sidebar-border p-2">
      <IconButton label={t("Reset changes", "変更を元に戻す")} disabled={saving || !changed} onClick={() => setDraft(undefined)}><Undo2 /></IconButton>
      <span className="hvc-sidebar-space" />
      <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={close}>{t("Cancel", "キャンセル")}</Button>
      <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>{t("Done", "完了")}</Button>
    </div>
  </div>;
}
