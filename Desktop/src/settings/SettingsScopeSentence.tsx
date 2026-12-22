// Adapted from T3 Code v0.1.16, components/settings/SettingsScopeSentence.tsx (MIT).
import { Check, ChevronDown, Laptop } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import type { Project } from "../domain";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";
import { Button } from "../ui/button";
import { Combobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxSearchInput, ComboboxTrigger } from "../ui/combobox";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator, MenuSeparator, MenuTrigger } from "../ui/menu";
import { PickerRowContent } from "../ui/picker-row-content";

type Option = {value: string; label: string; icon?: ReactNode};

function ScopeMenu({label, options, value, all, onChange}: {
  label: string; options: Option[]; value: string; all?: Option; onChange?: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const choices = all ? [all, ...options] : options;
  const byID = new Map(choices.map(option => [option.value, option]));
  const selected = byID.get(value);
  const display = (key: string) => byID.get(key)?.label ?? t("Unavailable project", "利用できないプロジェクト");
  const searchable = options.length > 6;
  const Trigger = searchable ? ComboboxTrigger : MenuTrigger;
  const trigger = <Trigger aria-label={label + ": " + display(value)} render={<Button variant="outline" size="sm" />}
    className="min-w-0 max-w-72 shrink">
    {selected?.icon}
    <span className="min-w-0 truncate">{display(value)}</span>
    <ChevronDown aria-hidden strokeWidth={1.75} className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70" />
  </Trigger>;
  const content = (key: string) => <PickerRowContent icon={byID.get(key)?.icon} title={<span className="truncate">{display(key)}</span>} />;
  if (searchable) {
    const items = [...byID.keys()];
    const filtered = items.filter(key => display(key).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    const search = t("Search projects", "プロジェクトを検索");
    return <Combobox items={items} filteredItems={filtered} filter={null} autoHighlight itemToStringLabel={display} value={value}
      onOpenChange={open => { if (!open) setQuery(""); }}
      onValueChange={next => { if (next != null) onChange?.(next); }}>
      {trigger}
      <ComboboxPopup align="start" className="w-80 overflow-hidden" data-keybinding-modal="">
        <ComboboxSearchInput aria-label={search} placeholder={search} value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || (!query && !event.repeat)) return;
            event.stopPropagation();
            setQuery("");
          }} />
        <ComboboxEmpty>{t("No results found.", "一致する項目がありません。")}</ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-80">
          {(key: string) => <ComboboxItem key={key} value={key} selectedFill={false}>
            {content(key)}{key === value && <Check className="size-3.5" />}
          </ComboboxItem>}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>;
  }
  return <Menu>
    {trigger}
    <MenuPopup align="start" data-keybinding-modal="">
      <div className="w-72 max-w-full">
        <MenuRadioGroup value={value} onValueChange={next => { if (typeof next === "string") onChange?.(next); }}>
          {choices.map((option, index) => <Fragment key={option.value}>
            <MenuRadioItem value={option.value} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">{content(option.value)}<MenuRadioItemIndicator /></span>
            </MenuRadioItem>
            {all && index === 0 && options.length > 0 && <MenuSeparator />}
          </Fragment>)}
        </MenuRadioGroup>
      </div>
    </MenuPopup>
  </Menu>;
}

export function SettingsScopeSentence({projects, projectID, machine, choose, threads}: {
  projects: Project[]; projectID?: string; machine?: string; choose: (id?: string) => void; threads?: boolean;
}) {
  const projectOptions = projects.map(project => ({
    value: project.id, label: project.title, icon: <ProjectIcon project={project} size={14} />,
  }));
  return <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
    {threads ? t("Editing", "設定対象") : t("Applying settings for", "")}
    <ScopeMenu label={t("Project scope", "プロジェクトの範囲")} options={projectOptions}
      all={{value: "all", label: threads ? t("Global settings", "全体設定") : t("All projects", "すべてのプロジェクト")}}
      value={projectID ?? "all"} onChange={value => choose(value === "all" ? undefined : value)} />
    {threads ? <span className="ms-auto inline-flex min-w-0 items-center gap-1.5 text-xs">
      <Laptop className="size-3.5 shrink-0"/><span className="truncate">{machine ?? t("This computer", "このコンピュータ")}</span>
    </span> : <>
      {t("on", "の設定を")}
      <ScopeMenu label={t("Environment scope", "環境の範囲")} value="local" options={[
        {value: "local", label: machine ?? t("This computer", "このコンピュータ"), icon: <Laptop className="size-3.5 shrink-0" />},
      ]} />
      {t("", "に適用中")}
    </>}
  </div>;
}
