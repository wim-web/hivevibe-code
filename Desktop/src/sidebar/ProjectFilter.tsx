import { Check, ChevronLeft, Folder, FolderPlus, Layers, Pencil, Pin, PinOff, Plus, Settings } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { WorkspaceInvoke } from "../commands";
import type { Project, Workspace } from "../domain";
import { t } from "../i18n";
import { Combobox, ComboboxItem, ComboboxListVirtualized, ComboboxPopup, ComboboxSearchInput } from "../ui/combobox";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { resolveCommand } from "../keys/config";
import { composingKey, useKeyRules } from "../keys/useKeybindings";
import { IconButton, Popup, ProjectIcon, restorePopupFocus, type PopupAnchor } from "./controls";
import { activeProjectGroup, groupContains, projectTitle, type ProjectGroup } from "./model";

const searchKey = (value: string) => value.trim().normalize("NFKC").toLocaleLowerCase();
const memberIDs = (group: ProjectGroup, projects: Project[]) => projects.filter(p => groupContains(group, p)).map(p => p.id);
const projectCount = (count: number) => t(`${count} ${count === 1 ? "project" : "projects"}`, `${count}件のプロジェクト`);

type Choice = { kind: "add" | "all" | "new"; key: string } | { kind: "group"; key: string; group: ProjectGroup }
  | { kind: "project"; key: string; project: Project };

export function ProjectFilter({ workspace, projects, anchor, invoke, close, addProject, openSettings, report, platform, onRequestClose }: {
  workspace: Workspace; projects: Project[]; anchor: PopupAnchor; invoke: WorkspaceInvoke;
  close: () => void; addProject: () => void; openSettings: (projectID: string) => void; report: (error: unknown) => void; platform: string;
  onRequestClose: RefObject<(() => void) | undefined>;
}) {
  const [query, setQuery] = useState("");
  const rules = useKeyRules();
  const [highlight, setHighlight] = useState<string>();
  const [editing, setEditing] = useState<{ group: ProjectGroup; fresh?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [order] = useState(() => new Map(projects.map((p, i) => [p.id, i])));
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const finishEdit = useRef<(callback: () => void) => void>(undefined);
  const groups = workspace.projectGroups ?? [];
  const selected = projects.filter(p => p.inSidebarScope);
  const activeGroup = activeProjectGroup(workspace, projects);
  const term = searchKey(query);
  const matchingProjects = projects.filter(p => searchKey(projectTitle(p)).includes(term))
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  const matchingGroups = groups.filter(g => searchKey(g.name).includes(term));
  const choices: Choice[] = [
    ...(!term ? [{ kind: "all", key: "all" } as const] : []),
    ...matchingGroups.map(group => ({ kind: "group", key: group.id, group } as const)),
    ...(!term ? [{ kind: "new", key: "new" } as const] : []),
    ...matchingProjects.map(project => ({ kind: "project", key: project.id, project } as const)),
    ...(!term ? [{ kind: "add", key: "add" } as const] : []),
  ];
  const firstGroup = choices.find(item => item.kind === "group" || item.kind === "new");
  const firstProject = firstGroup && choices.find(item => item.kind === "project");
  const choice = choices.find(item => item.key === highlight) ?? choices[0];
  const saveSelection = selected.length > 0 && !activeGroup;

  useEffect(() => {
    if (!editing) input.current?.focus({ preventScroll: true });
  }, [editing]);
  useEffect(() => {
    if (!highlight) return;
    Array.from(list.current?.querySelectorAll<HTMLElement>("[data-option]") ?? [])
      .find(row => row.dataset.option === highlight)?.scrollIntoView?.({ block: "nearest" });
  }, [highlight]);

  function closePicker(keyboard?: boolean) {
    const finish = () => { close(); if (keyboard) restorePopupFocus(anchor); };
    if (finishEdit.current) finishEdit.current(finish);
    else finish();
  }
  useLayoutEffect(() => {
    onRequestClose.current = closePicker;
    return () => { onRequestClose.current = undefined; };
  });
  async function scope(projectIDs: string[], shouldClose: boolean, keyboard: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await invoke({ action: "scope", projectIDs });
      if (shouldClose) closePicker(keyboard);
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  function toggle(project: Project) {
    const next = selected.filter(p => p.id !== project.id).map(p => p.id);
    if (!project.inSidebarScope) next.push(project.id);
    void scope(next, false, false);
  }
  function beginEdit(group: ProjectGroup, fresh = false) {
    setHighlight(undefined);
    setEditing({ group, fresh });
  }
  async function createGroup() {
    if (busy) return;
    const base = t("New group", "新しいグループ");
    const existing = new Set(groups.map(group => group.name));
    let name = base;
    for (let index = 2; existing.has(name); index++) name = `${base} ${index}`;
    const members = saveSelection ? selected : [];
    const projectIDs = members.filter(p => !p.kind).map(p => p.id);
    const includesScratch = members.some(p => p.kind === "scratch");
    setBusy(true);
    try {
      const result = await invoke({ action: "group", name, projectIDs, includesScratch });
      if (result.type !== "done" || !result.groupID) throw new Error(t("Could not create the group.", "グループを作成できませんでした。"));
      beginEdit({ id: result.groupID, name, projectIDs, includesScratch }, true);
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  function choose(item: Choice, keyboard = false, shift = false) {
    if (item.kind === "add") { closePicker(keyboard); addProject(); return; }
    if (item.kind === "all") { void scope([], true, keyboard); return; }
    if (item.kind === "new") { void createGroup(); return; }
    if (item.kind === "project") {
      if (shift) toggle(item.project);
      else void scope([item.project.id], true, keyboard);
    }
    if (item.kind === "group") {
      const ids = memberIDs(item.group, projects);
      if (!ids.length) beginEdit(item.group);
      else void scope(ids, true, keyboard);
    }
  }
  function togglePin(project: Project) {
    void invoke({ action: "project", projectID: project.id, operation: project.pinned ? "unpin" : "pin" }).catch(report);
  }
  function keyboard(event: KeyboardEvent<HTMLInputElement>) {
    if (composingKey(event.nativeEvent)) return;
    if (choice?.kind === "project" && resolveCommand(event.nativeEvent, { platform }, rules) === "thread.pin") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) togglePin(choice.project);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (choice && !event.repeat && (!event.shiftKey || choice.kind === "project")) choose(choice, true, event.shiftKey);
      return;
    }
    if (!event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const index = choice ? choices.indexOf(choice) : 0;
      setHighlight(choices[(index + direction + choices.length) % choices.length]?.key);
    }
  }
  // Adapted from T3 Code v0.1.16 SidebarProjectScopeMenu.tsx (MIT).
  function renderChoice(item: Choice, index: number) {
    const project = item.kind === "project" ? item.project : undefined;
    const group = item.kind === "group" ? item.group : undefined;
    const active = item.key === choice?.key;
    const included = project ? Boolean(project.inSidebarScope) : group ? group.id === activeGroup?.id
      : item.kind === "all" && !selected.length;
    const buttonLabel = project ? projectTitle(project) : group ? group.name : item.kind === "add"
      ? t("Add project", "プロジェクトを追加") : item.kind === "all"
        ? t("All projects", "すべてのプロジェクト") : saveSelection
          ? t(`Save ${selected.length} selected as a group…`, `選択した${selected.length}件でグループを作成…`)
          : t("Create group…", "グループを作成…");
    const kind = item.kind === "project" || item.kind === "group" ? `${item.kind}-${item.key}` : item.kind;
    const graphic = <span className="relative flex shrink-0">
      {project ? <ProjectIcon project={project} size={16} />
        : item.kind === "add" ? <FolderPlus className="size-4" />
        : group ? <Layers className="size-4" /> : item.kind === "all" ? <Folder className="size-4" /> : <Plus className="size-4" />}
      {included && <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
        <Check className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
      </span>}
    </span>;
    return <ComboboxItem value={item.key} index={index} selectedFill={false} hideIndicator
      render={<div id={"hvc-sidebar-filter-" + item.key} />} data-testid={"project-filter-" + kind} data-option={item.key}
      aria-selected={included} aria-posinset={index + 1} aria-setsize={choices.length} disabled={busy}
      data-highlighted={active || undefined} className={"hvc-sidebar-filter-item sm:min-h-8 " + (active ? "is-highlighted" : "")}
      onPointerMove={() => { if (!active) setHighlight(item.key); }}
      onContextMenu={event => {
        if (group) { event.preventDefault(); beginEdit(group); }
        else if (project && !project.kind) { event.preventDefault(); close(); openSettings(project.id); }
      }}
      onClick={event => {
        event.preventDefault();
        if (!busy) choose(item, event.detail === 0, event.shiftKey);
      }}>
      {project ? <button type="button" data-slot="filter-check" className="relative flex shrink-0 cursor-pointer"
        role="checkbox" aria-checked={included}
        aria-label={t("Include " + buttonLabel + " in filter", buttonLabel + " をフィルターに含める")}
        onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); toggle(project); }}>
        {graphic}
      </button> : graphic}
      <span className={"min-w-0 truncate text-sm" + (item.kind === "new" ? " text-muted-foreground" : "")} dir="auto">{buttonLabel}</span>
      {group && <span className="ms-auto text-xs text-muted-foreground tabular-nums">{memberIDs(group, projects).length}</span>}
      {project ? <span className="hvc-sidebar-filter-actions ml-auto flex shrink-0 items-center" onPointerDown={e => e.stopPropagation()}>
        {!project.kind && <IconButton label={t("Project settings for " + buttonLabel, buttonLabel + " のプロジェクト設定")}
          onClick={event => { event.stopPropagation(); close(); openSettings(project.id); }}><Settings /></IconButton>}
        <IconButton label={project.pinned ? t("Unpin " + buttonLabel, buttonLabel + " のピン留めを解除") : t("Pin " + buttonLabel, buttonLabel + " をピン留め")}
          data-testid={"project-filter-pin-" + project.id} className={project.pinned ? "is-pinned" : undefined}
          onClick={event => { event.stopPropagation(); togglePin(project); }}>
          <Pin className="hvc-sidebar-pin-mark" />{project.pinned && <PinOff className="hvc-sidebar-unpin-mark" />}
        </IconButton>
      </span> : group ? <span className="hvc-sidebar-filter-actions flex shrink-0">
        <IconButton label={t("Edit " + group.name, group.name + " を編集")} onClick={event => {
          event.stopPropagation();
          beginEdit(group);
        }}><Pencil /></IconButton>
      </span> : null}
    </ComboboxItem>;
  }

  if (editing) {
    const group = groups.find(g => g.id === editing.group.id) ?? editing.group;
    return <Popup anchor={anchor} align="start" glass width={288} label={t("Projects", "プロジェクト")} close={closePicker}>
      <GroupEditor key={group.id} group={group} fresh={editing.fresh} projects={projects} invoke={invoke} report={report}
        onRequestClose={finishEdit} back={() => setEditing(undefined)} />
    </Popup>;
  }
  const keys = choices.map(item => item.key);
  const trigger = "element" in anchor ? anchor.element : undefined;
  return <Combobox open virtualized items={keys} filteredItems={keys} filter={null}
    inputValue={query} onInputValueChange={(value, details) => {
      if (details.reason === "input-change" || details.reason === "input-clear") {
        setQuery(value);
        setHighlight(undefined);
      }
    }} onOpenChange={(open, event) => {
      if (open || event.isCanceled || event.reason === "item-press") return;
      if (event.event.target instanceof Node && trigger?.contains(event.event.target)) return;
      closePicker(event.reason === "escape-key");
    }}>
    <ComboboxPopup anchor={trigger} align="start" collisionAvoidance={{ side: "flip", align: "shift" }}
      className="w-[min(18rem,var(--available-width))] overflow-hidden"
      finalFocus={false} data-sidebar-popup data-keybinding-modal aria-label={t("Projects", "プロジェクト")}>
      <ComboboxSearchInput ref={input} autoFocus aria-label={t("Search projects", "プロジェクトを検索")}
        placeholder={t("Search projects...", "プロジェクトを検索...")} onKeyDownCapture={keyboard}
        aria-activedescendant={choice ? "hvc-sidebar-filter-" + choice.key : undefined} />
      {term && !choices.length && <p className="px-3 py-2 text-center text-sm text-muted-foreground">{t("No matching projects.", "一致するプロジェクトはありません。")}</p>}
      <ComboboxListVirtualized className="min-h-0 overflow-y-auto" aria-multiselectable ref={list}>
        {choices.map((item, index) => {
          const heading = item === firstGroup ? t("Groups", "グループ")
            : item === firstProject ? t("Projects", "プロジェクト") : undefined;
          return <Fragment key={item.key}>
            {heading && <div role="presentation" className="flex h-6 items-center px-2 pt-1 text-xs font-medium text-muted-foreground">{heading}</div>}
            {renderChoice(item, index)}
          </Fragment>;
        })}
      </ComboboxListVirtualized>
    </ComboboxPopup>
  </Combobox>;
}

function GroupEditor({ group, fresh, projects, invoke, back, report, onRequestClose }: {
  group: ProjectGroup; fresh?: boolean; projects: Project[]; invoke: WorkspaceInvoke; back: () => void;
  onRequestClose: RefObject<((callback: () => void) => void) | undefined>;
  report: (error: unknown) => void;
}) {
  const [name, setName] = useState(fresh ? "" : group.name);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState(() => new Set(memberIDs(group, projects)));
  const committedName = useRef(group.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The popup measures its contents before making them visible.
    queueMicrotask(() => input.current?.focus({ preventScroll: true }));
  }, []);
  async function persist(members: Set<string>, title: string) {
    const available = new Set(projects.map(p => p.id));
    const projectIDs = [...group.projectIDs.filter(id => !available.has(id)),
      ...projects.filter(p => !p.kind && members.has(p.id)).map(p => p.id)];
    const scratch = projects.find(p => p.kind);
    const includesScratch = scratch ? members.has(scratch.id) : Boolean(group.includesScratch);
    await invoke({ action: "group", id: group.id, name: title, projectIDs, includesScratch });
    committedName.current = title;
  }
  async function finish(callback = back) {
    if (busy) return;
    const title = name.trim();
    if (title && title !== committedName.current) {
      setBusy(true);
      try { await persist(selection, title); }
      catch (error) { report(error); return; }
      finally { setBusy(false); }
    }
    callback();
  }
  useLayoutEffect(() => {
    onRequestClose.current = callback => { void finish(callback); };
    return () => { onRequestClose.current = undefined; };
  });
  async function toggle(projectID: string) {
    if (busy) return;
    const next = new Set(selection);
    if (next.has(projectID)) next.delete(projectID);
    else next.add(projectID);
    setBusy(true);
    try { await persist(next, name.trim() || committedName.current); setSelection(next); }
    catch (error) { report(error); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (busy) return;
    setBusy(true);
    try { await invoke({ action: "deleteGroup", id: group.id }); back(); }
    catch (error) { report(error); }
    finally { setBusy(false); }
  }
  return <div className="hvc-sidebar-group-editor" onKeyDown={event => {
    if (event.key === "Escape" && !composingKey(event.nativeEvent)) {
      event.preventDefault(); event.stopPropagation(); void finish();
    }
  }}>
    <div className="hvc-sidebar-group-editor-header">
      <IconButton label={t("Back", "戻る")} onClick={() => void finish()}><ChevronLeft /></IconButton>
      <strong>{t("Edit group", "グループを編集")}</strong>
    </div>
    <form onSubmit={event => { event.preventDefault(); void finish(); }}>
      <Input ref={input} nativeInput size="sm" aria-label={t("Group name", "グループ名")} value={name} placeholder={group.name} maxLength={512}
        onChange={event => setName(event.target.value)} />
    </form>
    <div className="hvc-sidebar-filter-list">
      {projects.map(project => <button type="button" className="hvc-sidebar-filter-choice hvc-sidebar-member" key={project.id}
        disabled={busy} role="checkbox" aria-label={projectTitle(project)} aria-checked={selection.has(project.id)} onClick={() => void toggle(project.id)}>
        <span className="hvc-sidebar-group-check" aria-hidden="true">{selection.has(project.id) && <Check size={11} />}</span>
        <ProjectIcon project={project} /><span className="hvc-sidebar-ellipsis">{projectTitle(project)}</span>
      </button>)}
    </div>
    <div className="hvc-sidebar-group-editor-footer">
      <Button variant="ghost-muted" size="xs" type="button" className="text-destructive-foreground" disabled={busy} onClick={() => void remove()}>{t("Delete group", "グループを削除")}</Button>
      <span>{projectCount(selection.size)}</span>
    </div>
  </div>;
}
