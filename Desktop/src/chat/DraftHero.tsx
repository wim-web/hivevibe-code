// Adapted from T3 Code v0.1.16, apps/web/src/components/chat/DraftHeroHeadline.tsx (MIT).
import { folderProjects } from "../workspace/project-order";
import { Check, FolderPlus, Pin, PinOff } from "lucide-react";
import { useRef, useState } from "react";
import type { Project, Workspace } from "../domain";
import { t } from "../i18n";
import { effectiveShortcutLabel, resolveCommand } from "../keys/config";
import { composingKey, keyboardPlatform, useKeyRules } from "../keys/useKeybindings";
import { ProjectIcon } from "../sidebar/controls";
import { projectTitle } from "../sidebar/model";
import { Button, InlineButton } from "../ui/button";
import {
  Combobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxSearchInput, ComboboxTrigger,
} from "../ui/combobox";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";

export interface DraftProjectActions {
  change(id: string | null): void;
  add(): void;
  pin(project: Project): void;
}

const add = "add-project";

function ProjectPicker({ workspace, active, actions }: { workspace: Workspace; active: Project; actions: DraftProjectActions }) {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<string[]>();
  const highlighted = useRef<string | null>(null);
  const rules = useKeyRules();
  const shortcut = effectiveShortcutLabel("thread.pin", { platform: keyboardPlatform }, rules);
  const choice = projectTitle(active);
  const items = folderProjects(workspace);
  const byID = new Map(items.map(p => [p.id, p]));
  const available = items.map(p => p.id);
  const keys = [...(order ?? available).filter(id => byID.has(id)), add];
  const label = (id: string) => id === add ? t("Add project", "プロジェクトを追加") : byID.get(id)?.title ?? id;
  const term = query.trim().normalize("NFC").toLocaleLowerCase();
  const filtered = term ? keys.filter(id => id !== add && label(id).normalize("NFC").toLocaleLowerCase().includes(term)) : keys;

  return <Combobox<string> items={keys} filteredItems={filtered} autoHighlight itemToStringLabel={label}
    value={active.kind ? null : active.id} onItemHighlighted={id => { highlighted.current = id ?? null; }}
    onOpenChange={open => { setOrder(open ? available : undefined); setQuery(""); }}
    onValueChange={key => {
      if (key === add) actions.add();
      else if (key && key !== active.id && byID.has(key)) actions.change(key);
    }}>
    <Tooltip>
      <TooltipTrigger render={<ComboboxTrigger render={<InlineButton tone="picker" />}
        aria-label={choice} data-draft-project-trigger="" className="pointer-events-auto min-w-0 max-w-full align-baseline" />}>
        <span aria-label={choice} className="block min-w-0 truncate text-left">{choice}</span>
      </TooltipTrigger>
      {!active.kind && <TooltipPopup side="top">{choice}</TooltipPopup>}
    </Tooltip>
    <ComboboxPopup align="center" className="w-72 overflow-hidden" render={<TooltipScrollDismissArea holdPositionOnExit />}>
      <ComboboxSearchInput aria-label={t("Search projects", "プロジェクトを検索")}
        placeholder={t("Search projects...", "プロジェクトを検索...")} value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={event => {
          const project = byID.get(highlighted.current ?? "");
          if (!project || composingKey(event.nativeEvent) ||
              resolveCommand(event.nativeEvent, { platform: keyboardPlatform }, rules) !== "thread.pin") return;
          event.preventDefault();
          event.stopPropagation();
          actions.pin(project);
        }} />
      <ComboboxEmpty>{t("No matching projects.", "一致するプロジェクトがありません。")}</ComboboxEmpty>
      <ComboboxList>{(id: string) => {
        const project = byID.get(id);
        const name = label(id);
        const action = project?.pinned ? t("Unpin " + name, name + " のピン留めを解除") : t("Pin " + name, name + " をピン留め");
        return <ComboboxItem key={id} value={id} selectedFill={false}>
          {project ? <ProjectIcon project={project} /> : <FolderPlus className="size-4 shrink-0" />}
          <span className="min-w-0 flex-1 text-sm"><span className="line-clamp-2 whitespace-normal [overflow-wrap:anywhere]">{name}</span></span>
          {id === active.id && <Check className="size-3.5" />}
          {project && <Button type="button" tabIndex={-1} size="icon-xs" variant="ghost"
            aria-label={action + (shortcut ? " (" + shortcut + ")" : "")} aria-pressed={!!project.pinned}
            onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.preventDefault()}
            onClick={e => { e.stopPropagation(); actions.pin(project); }}>
            {project.pinned ? <PinOff /> : <Pin />}
          </Button>}
        </ComboboxItem>;
      }}</ComboboxList>
    </ComboboxPopup>
  </Combobox>;
}

export function DraftHero({ project, workspace, actions }: { project: Project; workspace: Workspace; actions?: DraftProjectActions }) {
  const shortcut = effectiveShortcutLabel("chat.newWithoutProject", { platform: keyboardPlatform }, useKeyRules());
  const picker = actions ? <ProjectPicker workspace={workspace} active={project} actions={actions} /> : projectTitle(project);
  return <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
    {project.kind
      ? <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
        {t("What should we work on?", "何に取り組みましょうか？")}
      </h1>
      : <DraftHeroProjectHeading projectName={project.title}>{picker}</DraftHeroProjectHeading>}
    {actions && <p className="mt-2 flex h-6 w-full items-center justify-center text-sm">
      {project.kind ? picker : <Tooltip>
        <TooltipTrigger render={<InlineButton tone="muted" className="pointer-events-auto" onClick={() => actions.change(null)} />}>
          {t("or start without a project", "またはプロジェクトなしで開始")}
        </TooltipTrigger>
        {shortcut && <TooltipPopup side="bottom">{shortcut}</TooltipPopup>}
      </Tooltip>}
    </p>}
  </div>;
}
