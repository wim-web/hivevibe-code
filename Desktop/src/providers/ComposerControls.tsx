import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { Input } from "../ui/input";
import { comboboxEmptyClass } from "../ui/combobox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Kbd } from "../ui/kbd";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronRight, Lock, MessageSquare, PenLine, RotateCcw, Search, ShieldCheck, ShieldOff, Star, Workflow, Zap } from "lucide-react";
import { account, effectiveModel, isCodexCloud, permission, type ModelSettings, type ToolPermission, type Workspace } from "../domain";
import { t } from "../i18n";
import { modelPickerJumps } from "../keys/commands";
import { effectiveShortcutLabel } from "../keys/config";
import { composingKey, dispatchKeybinding, keyboardPlatform, useKeybindingContext, useKeyRules } from "../keys/useKeybindings";
import { type ModelOption, type ModelScope, type ProviderEntry, type ProviderInvoke, type ProviderList, type ProviderModel, type ProviderRequest, thinkingLevel } from "./contract";
import { accountName, agentFamily, modelKey, modelSettings, offeredPermissions, orderedModels, permissionLabel, permissionSummary, permissions, providerName } from "./model";
import { ProviderMark } from "./ProviderMark";
import "./providers.css";

export type OpenPermissionSettings = (scope: "provider" | "project", provider: string) => void;
export interface ComposerProviderProps {
  workspace: Workspace;
  threadID: string;
  invoke: ProviderInvoke;
  disabled?: boolean;
  onOpenSettings?: OpenPermissionSettings;
}

function scopeOf(workspace: Workspace, threadID: string) {
  const project = workspace.projects.find(({conversations}) => conversations.some(({id}) => id === threadID));
  return {project, thread: project?.conversations.find(({id}) => id === threadID)};
}

const icons = {supervised: Lock, autoAcceptEdits: PenLine, auto: ShieldCheck, fullAccess: ShieldOff};

function modeName(mode: ToolPermission) {
  return mode === "supervised" ? t("On request", "要承認") : permissionLabel(mode);
}

export function ComposerPermissions({workspace, threadID, invoke, disabled, onOpenSettings}: ComposerProviderProps) {
  const {project, thread} = scopeOf(workspace, threadID);
  const model = effectiveModel(workspace, project, thread);
  const mode = thread?.importedPiSessionID ? "supervised" : permission(workspace, project, thread, model);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ToolPermission>();
  const [error, setError] = useState<string>();
  const selected = useRef<HTMLButtonElement>(null);
  const scoped = project?.toolPermissions?.[model.provider] != null;
  const automated = Boolean(thread?.automationRun?.context);
  const delegated = Boolean(thread?.delegatedPermission);
  const ceiling = mode;
  const Icon = icons[mode];
  const source = automated ? t("Scheduled task", "スケジュール済みタスク")
    : delegated ? t("Delegated thread", "委任スレッド")
    : scoped ? t("Project settings", "プロジェクト設定") : t("Provider settings", "プロバイダー設定");
  const label = t("Permissions", "権限");
  const pick = async (permission: ToolPermission) => {
    try {
      const result = await invoke({type: "delegatedPermission", threadID, permission});
      if (result.type === "error") setError(result.error);
      else {
        setOpen(false);
        setPreview(undefined);
      }
    } catch (error) { setError((error as Error).message); }
  };
  const modes = offeredPermissions(model.provider)
    .filter(choice => !delegated || permissions.indexOf(choice) <= permissions.indexOf(ceiling));
  const editable = delegated && !automated;
  return <div className="provider-control">
    <Popover open={open} onOpenChange={value => {
      setOpen(value); setError(undefined); setPreview(undefined);
    }}>
      <PopoverTrigger className="provider-chip provider-permission-chip" aria-haspopup="menu"
        aria-label={label + " · " + permissionLabel(mode) + " · " + source} disabled={automated || (editable && disabled)}
        title={modeName(mode) + " · " + source}>
        <Icon size={14}/><span>{modeName(mode)}</span>
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" padding="none" className="provider-permission-popup before:hidden"
        role="menu" aria-label={label} data-keybinding-modal="" initialFocus={editable ? selected : undefined}
        onKeyDown={event => {
        if (composingKey(event.nativeEvent)) return;
        const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
        const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
        if ((!horizontal && !vertical) || event.altKey || event.ctrlKey || event.metaKey) return;
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
        const next = items[index + delta];
        if (index < 0 || !next) return;
        event.preventDefault(); event.stopPropagation(); next.focus();
      }}>
        <div className="provider-permission-body">
          <div className="provider-permission-title">
            <span>{label}</span>
            {!editable && onOpenSettings && <button type="button" onClick={() => {
              setOpen(false);
              onOpenSettings(scoped ? "project" : "provider", model.provider);
            }} title={source}>{t("Open settings", "設定を開く")}</button>}
          </div>
          <div className="provider-permission-modes" role="group" aria-label={source}>
            {modes.map(choice => {
              const ChoiceIcon = icons[choice];
              // Only delegated threads can change their own permission. Other modes describe
              // the choices available in the existing project/provider settings.
              return <button key={choice} type="button" ref={choice === mode ? selected : undefined}
                role="menuitemradio" aria-label={permissionLabel(choice)} aria-checked={choice === mode}
                aria-disabled={!editable || disabled} tabIndex={editable && choice === mode ? 0 : -1}
                onMouseEnter={() => setPreview(choice)} onMouseLeave={() => setPreview(undefined)}
                onFocus={() => setPreview(choice)} onBlur={() => setPreview(undefined)}
                onClick={() => { if (editable && !disabled) void pick(choice); }}><ChoiceIcon size={14}/></button>;
            })}
          </div>
          <div className="provider-permission-detail" data-preview={!!preview && preview !== mode}>
            <strong>{modeName(preview ?? mode)}</strong>
            <div>{permissionSummary(preview ?? mode)}</div>
          </div>
          {error && <span className="provider-error" role="alert">{error}</span>}
        </div>
      </PopoverPopup>
    </Popover>
  </div>;
}

export function ComposerModelPicker(props: ComposerProviderProps & Pick<ModelPickerProps, "onProviders">) {
  const {workspace, threadID} = props;
  const {project, thread} = scopeOf(workspace, threadID);
  return <ModelPicker {...props} codexCloud={isCodexCloud(thread)} model={effectiveModel(workspace, project, thread)}
    target={{scope: "thread", threadID}} disabled={props.disabled || Boolean(thread?.importedPiSessionID || thread?.providerSubagent || thread?.archived)}/>;
}

export interface ModelPickerProps {
  codexCloud?: boolean;
  onProviders?: (entries: ProviderEntry[]) => void;
  workspace: Workspace;
  model: ModelSettings;
  target: ModelScope
    | { scope: "draft"; change(model: ModelSettings | undefined): void; defaultLabel: string }
    | { scope: "writer"; change(model: ModelSettings | undefined): void; inheritedLabel?: string };
  invoke: ProviderInvoke;
  disabled?: boolean;
  onOpenSettings?: OpenPermissionSettings;
}

function matches(row: {entry: ProviderEntry; model: ProviderModel}, query: string) {
  return `${row.model.name} ${row.model.id} ${row.entry.name} ${accountName(row.entry)}`.toLowerCase().includes(query.trim().toLowerCase());
}

// Picker layout and controls adapted from apps/web/src/components/chat/ProviderModelPicker.tsx,
// ComposerModelEffort.tsx, and ComposerFooterControls.tsx; T3 Code v0.1.16 (MIT).
export function ModelPicker({workspace, model, target, invoke, disabled, onOpenSettings, onProviders, codexCloud}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ProviderList>();
  const [requestedTab, setTab] = useState(model.provider);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [highlight, setHighlight] = useState<number>();
  const search = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const listID = useId();
  const keyRules = useKeyRules();
  const keyContext = { ...useKeybindingContext(), platform: keyboardPlatform, modelPickerOpen: true };
  const writer = target.scope === "writer";
  const inheritedLabel = writer ? target.inheritedLabel : undefined;
  const favorites = workspace.favoriteModels ?? [];
  const currentKey = inheritedLabel ? undefined : modelKey(account(model), model.model);
  const entries = list?.entries.filter(entry => (entry.enabled || (!inheritedLabel && entry.id === model.provider)) &&
    (!writer || entry.id !== "copilot") &&
    (!codexCloud || agentFamily(entry.id) === "codex")) ?? [];
  const valid = (entry: ProviderEntry) => entry.enabled && entry.status !== "warning" && entry.status !== "error";
  const tab = writer && requestedTab !== "favorites" && !entries.some(entry => entry.id === requestedTab)
    ? entries.find(valid)?.id ?? entries[0]?.id ?? "favorites" : requestedTab;
  const current = inheritedLabel ? undefined : entries.find(({id}) => id === model.provider);
  const descriptor = current?.models.find(({id}) => id === model.model);
  const activeName = accountName(current ?? {id: model.provider, name: providerName(model.provider), preferences: workspace.providers?.[model.provider] ?? {}});
  const modelName = descriptor?.name ?? model.model;
  const offeredLevels = codexCloud ? [] : (descriptor?.efforts ?? descriptor?.levels ?? []).filter((item) => thinkingLevel.safeParse(item).success);
  // Writers choose their own default effort, which can differ from the chat model's.
  const levels = writer && offeredLevels.length ? [undefined, ...offeredLevels] : offeredLevels;
  const selectedLevel = model.thinkingLevel ?? (writer ? undefined : descriptor?.defaultEffort ?? (levels.includes("medium") ? "medium" : levels[0]));
  const composerTarget = target.scope === "thread" || target.scope === "side";
  const optionDescriptors = codexCloud ? [] : descriptor?.options ?? [];
  const footerOptionIDs = composerTarget ? new Set(["serviceTier", "fastMode", "ultracode"]) : new Set<string>();
  const serviceTier = composerTarget ? optionDescriptors.find((option): option is Extract<ModelOption, {type: "select"}> =>
    option.id === "serviceTier" && option.type === "select") : undefined;
  const fastMode = composerTarget ? optionDescriptors.find((option): option is Extract<ModelOption, {type: "boolean"}> =>
    option.id === "fastMode" && option.type === "boolean") : undefined;
  const ultracode = composerTarget ? optionDescriptors.find((option): option is Extract<ModelOption, {type: "boolean"}> =>
    option.id === "ultracode" && option.type === "boolean") : undefined;
  const ultracodeOn = ultracode ? (model.options?.[ultracode.id] ?? ultracode.currentValue) === true : false;
  const columnOptions = optionDescriptors.filter((option) => !footerOptionIDs.has(option.id));
  const activeEntry = entries.find(({id}) => id === tab);
  const selectedProviderUnavailable = activeEntry && !valid(activeEntry);
  // Codex and Claude can have several accounts. The rail keeps one button per agent, and the
  // account is chosen under the search field.
  const accountsOf = (entry: ProviderEntry) => {
    const family = agentFamily(entry.id);
    return family ? entries.filter(({id}) => agentFamily(id) === family) : [entry];
  };
  const activeAccounts = activeEntry && !query.trim() ? accountsOf(activeEntry) : [];
  const rail = entries.flatMap((entry) => {
    const accounts = accountsOf(entry);
    if (accounts.length < 2) return [{key: entry.id, entry, name: accountName(entry)}];
    if (accounts[0] !== entry) return [];
    const shown = accounts.find(({id}) => id === tab) ?? accounts.find(({id}) => id === model.provider)
      ?? accounts.find(valid) ?? entry;
    return [{key: agentFamily(entry.id) ?? entry.id, entry: shown, name: providerName(entry.id)}];
  });
  // Settings lists the agents above Pi's accounts. A rule keeps the two groups apart here too.
  const firstPi = rail.findIndex(({entry}) => !agentFamily(entry.id));
  const rows = entries.flatMap((entry) => {
    const profile = entry.profiles[0];
    const entryAccount = entry === current && (!profile || model.piLoginProfile)
      ? account(model) : profile && account(profile);
    const inScope = Boolean(query.trim()) || tab === entry.id || tab === "favorites";
    if (!inScope) return [];
    const available = orderedModels(entry, favorites);
    if (!available.some(({id}) => id === entry.defaultModel) && entry.defaultModel) {
      available.unshift({id: entry.defaultModel, name: entry.defaultModel});
    }
    if (entry === current && !available.some(({id}) => id === model.model)) {
      available.unshift({id: model.model, name: model.model});
    }
    return available.flatMap((option) => {
      const key = modelKey(entryAccount ?? entry.id, option.id);
      const favorite = favorites.some(({account, model}) => account === (entryAccount ?? entry.id) && model === option.id);
      const hidden = entry.preferences.hiddenModels?.includes(option.id);
      return (hidden && key !== currentKey) || (!query.trim() && tab === "favorites" && !favorite) ? [] : [{
        key, favorite, entry, account: entryAccount, model: option, enabled: valid(entry) || key === currentKey,
        // Across providers, a model of an agent with several accounts says which account it is on.
        accountName: (query.trim() || tab === "favorites") && accountsOf(entry).length > 1 ? accountName(entry) : undefined,
      }];
    });
  }).filter((row) => matches(row, query));
  const highlighted = highlight ?? Math.max(0, rows.findIndex(row => row.key === currentKey));
  const selectable = rows.filter(row => row.enabled);
  const jumpLabels = new Map(selectable.slice(0, 9).flatMap((row, index) => {
    const command = modelPickerJumps[index];
    const label = command && effectiveShortcutLabel(command, keyContext, keyRules);
    return label ? [[row.key, label] as const] : [];
  }));

  useEffect(() => {
    // The closed chip needs the cached display name and effort too. Only opening the
    // picker may refresh the provider catalog.
    let alive = true;
    if (open) setChecking(true);
    void (async () => {
      try {
        const initial = await invoke({type: "providers"});
        if (!alive) return;
        if (initial.type === "error") throw new Error(initial.error);
        if (initial.type !== "providers") return;
        setList(initial.list);
        onProviders?.(initial.list.entries);
        if (open && !initial.list.checkedAt) {
          const refreshed = await invoke({type: "refreshProviders"});
          if (!alive) return;
          if (refreshed.type === "error") throw new Error(refreshed.error);
          if (refreshed.type === "providers") {
            setList(refreshed.list);
            onProviders?.(refreshed.list.entries);
          }
        }
      } catch (error) { if (alive) setError((error as Error).message); }
      finally { if (alive) setChecking(false); }
    })();
    return () => { alive = false; };
  }, [open, invoke, onProviders]);

  const submit = async (request: ProviderRequest) => {
    setSaving(true);
    setError(undefined);
    try {
      const result = await invoke(request);
      if (result.type === "error") setError(result.error);
    } catch (error) { setError((error as Error).message); }
    finally { setSaving(false); }
  };

  const choose = (row: typeof rows[number]) => {
    if (!("change" in target)) return submit({type: "chooseModel", target, provider: row.entry.id, model: row.model.id, account: row.account});
    const profile = row.entry.profiles[0] ?? modelSettings(row.entry.id, row.model.id);
    target.change(row.key === currentKey ? model : {...profile, model: row.model.id, thinkingLevel: undefined, options: undefined});
  };
  const tweak = (patch: Pick<Extract<ProviderRequest, {type: "chooseModel"}>, "thinkingLevel" | "options">) => {
    if (!("change" in target)) return submit({type: "chooseModel", target, provider: model.provider, model: model.model, account: account(model), ...patch});
    const options = {...model.options};
    for (const [id, value] of Object.entries(patch.options ?? {})) {
      if (value === null) delete options[id];
      else options[id] = value;
    }
    target.change({...model, thinkingLevel: patch.thinkingLevel === undefined ? model.thinkingLevel : patch.thinkingLevel ?? undefined,
      options: Object.keys(options).length ? options : undefined});
  };
  const keyboard = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || composingKey(event.nativeEvent) || !event.currentTarget.contains(event.target as Node)) return;
    if (dispatchKeybinding(event.nativeEvent, keyRules, {
      context: keyContext,
      onCommand(command) {
        if (command === "modelPicker.nextProvider" || command === "modelPicker.previousProvider") {
          const tabs = ["favorites", ...rail.map(({entry}) => entry.id)];
          const current = tabs.indexOf(tab);
          const next = command === "modelPicker.nextProvider" ? 1 : -1;
          const offset = current < 0 ? (next > 0 ? 0 : tabs.length - 1) : (current + next + tabs.length) % tabs.length;
          setQuery("");
          setHighlight(0);
          setTab(tabs[offset] ?? "favorites");
          search.current?.focus();
          return true;
        }
        const index = modelPickerJumps.findIndex(jump => jump === command);
        if (index < 0) return false;
        const row = selectable[index];
        if (row && !saving && !disabled) void choose(row);
        return true;
      },
    })) {
      event.stopPropagation();
      return;
    }
    if (event.target !== search.current || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const position = Math.max(0, Math.min(rows.length - 1, highlighted + (event.key === "ArrowDown" ? 1 : -1)));
      setHighlight(position);
      ref.current?.querySelectorAll(".provider-model-result")[position]?.scrollIntoView?.({block: "nearest"});
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[highlighted];
      if (row?.enabled && !saving) void choose(row);
    }
  };
  const showEffort = !codexCloud && !!selectedLevel && (levels.length > 1 || !descriptor);
  const title = inheritedLabel ?? [activeName, modelName, showEffort ? effortName(selectedLevel) : undefined].filter(Boolean).join(" ");
  const inlineModelName = composerTarget && /^gpt-/i.test(modelName)
    ? modelName.replace(/^GPT-/i, "").replace(/-/g, " ").replace(/\b[a-z]/g, value => value.toUpperCase())
    : modelName;
  // With several accounts the chip leads with the account in use, so the model drops the agent's own name.
  const chipAccount = current && accountsOf(current).length > 1 ? activeName : undefined;
  const chipModelName = chipAccount && agentFamily(model.provider) === "claude"
    ? inlineModelName.replace(/^Claude /i, "") : inlineModelName;
  return <div className="provider-control">
    <Popover open={open} onOpenChange={next => {
      setOpen(next);
      if (!next) return;
      setQuery(""); setError(undefined); setHighlight(undefined);
      const hasFavorites = favorites.some(item => !writer || item.account !== "copilot");
      setTab((inheritedLabel || current && valid(current)) && hasFavorites ? "favorites" : model.provider);
    }}>
      <PopoverTrigger className="provider-chip provider-model-chip" disabled={disabled}
        aria-label={t("Choose model, " + title, "モデルを選択、" + title)} title={title}>
      {inheritedLabel ? <><MessageSquare size={16}/><span>{inheritedLabel}</span></> : <>
        <ProviderMark provider={model.provider} size={16}/>
        {chipAccount && <span className="provider-chip-account">{chipAccount}</span>}
        <span>{chipModelName}
          {showEffort && <span className="provider-effort-label"> {effortName(selectedLevel)}</span>}</span>
        {!codexCloud && Boolean(model.options?.fastMode || model.options?.serviceTier === "fast") && <Zap size={12}/>}
      </>}
      {!composerTarget && <ChevronDown size={12}/>}
      </PopoverTrigger>
      <PopoverPopup ref={ref} initialFocus={search} side={composerTarget ? "top" : "bottom"} align="end" padding="none"
        collisionAvoidance={composerTarget ? { side: "shift", align: "shift" } : undefined}
        className="provider-model-popup before:hidden" data-scope={target.scope}
        data-keybinding-modal="" data-keybinding-scope="modelPicker" onKeyDown={keyboard} aria-label={t("Choose model", "モデルを選択")}>
        <div className="flex max-h-(--available-height) flex-col">
          <div className="provider-picker-main">
        {!query.trim() && <nav aria-label={t("Providers", "プロバイダー")} className="provider-rail">
          <button type="button" aria-label={t("Favorites", "お気に入り")} title={t("Favorites", "お気に入り")}
            className={tab === "favorites" ? "provider-selected" : ""} onClick={() => { setTab("favorites"); setHighlight(0); }}>
            <Star size={20} fill="currentColor"/>
          </button>
          {rail.map(({key, entry, name}, index) => <button key={key} type="button"
            className={[index > 0 && index === firstPi && "provider-rail-group", tab === entry.id && "provider-selected"].filter(Boolean).join(" ")}
            aria-label={name} onClick={() => { setTab(entry.id); setHighlight(0); }} title={name}>
            <ProviderMark provider={entry.id} size={20}/>
          </button>)}
        </nav>}
        <div className="provider-picker-list">
          <label className="provider-model-search">
            <span>
              <Search size={16} aria-hidden/>
              <Input nativeInput unstyled ref={search} value={query} placeholder={t("Search models...", "モデルを検索...")}
                role="combobox" aria-expanded="true" aria-controls={listID} aria-label={t("Search models", "モデルを検索")}
                aria-activedescendant={rows[highlighted] ? listID + "-" + highlighted : undefined}
                onChange={({target}) => { setQuery(target.value); setHighlight(0); }} />
            </span>
          </label>
          {activeAccounts.length > 1 && <div className="provider-account-select">
            <span aria-hidden>{t("Account", "アカウント")}</span>
            <Select<string> items={activeAccounts.map((entry) => ({value: entry.id, label: accountName(entry)}))} value={tab}
              onValueChange={(id) => { if (id !== null) { setTab(id); setHighlight(0); } }}>
              <SelectTrigger size="sm" className="min-w-0" aria-label={t("Account", "アカウント")}><SelectValue/></SelectTrigger>
              <SelectPopup finalFocus={search}>
                {activeAccounts.map((entry) => <SelectItem key={entry.id} value={entry.id}>{accountName(entry)}</SelectItem>)}
              </SelectPopup>
            </Select>
          </div>}
          {selectedProviderUnavailable && !query.trim() && <div className="provider-setup-notice">
            <span>{activeEntry.error ?? (activeEntry.enabled ? t("Finish setup to use this provider.", "このプロバイダーを使うには設定を完了してください。")
              : t("This provider is disabled.", "このプロバイダーは無効です。"))}</span>
            {onOpenSettings && <button type="button" onClick={() => { setOpen(false); onOpenSettings("provider", activeEntry.id); }}>
              {t("Open settings", "設定を開く")}
            </button>}
          </div>}
          <div className="provider-model-results" role="listbox" id={listID} aria-label={t("Models", "モデル")}>
            {rows.map((row, index) => <div key={row.key} className={`provider-model-result${index === highlighted ? " provider-highlight" : ""}`}>
              <button className="provider-model-option" type="button" id={listID + "-" + index} role="option" aria-selected={row.key === currentKey} title={row.model.id} disabled={!row.enabled || saving}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => void choose(row)}><span className="provider-model-option-copy"><ProviderMark provider={row.entry.id} size={16}/>
                  <span>{row.model.name}{row.accountName && <small>{row.accountName}</small>}</span>
                  {row.key === currentKey && <Check size={14}/>}</span>
                {jumpLabels.get(row.key) && <Kbd className="provider-model-shortcut" aria-hidden>{jumpLabels.get(row.key)}</Kbd>}
              </button>
              <button type="button" className="icon" aria-label={row.favorite ? t("Remove from favorites", "お気に入りから削除")
                : t("Add to favorites", "お気に入りに追加")} aria-pressed={row.favorite}
                onClick={() => void submit({type: "favoriteModel", provider: row.entry.id, model: row.model.id, account: row.account})}>
                <Star size={12} fill={row.favorite ? "currentColor" : "none"}/>
              </button>
            </div>)}
          </div>
          {!rows.length && <div data-slot="combobox-empty" role="status" className={comboboxEmptyClass}>{checking ? t("Checking providers…", "プロバイダーを確認中…")
            : tab === "favorites" && !query.trim() ? t("No favorites yet", "お気に入りはまだありません")
              : t("No models found", "モデルが見つかりません")}</div>}
        </div>
        {(levels.length > 1 || columnOptions.length > 0) ? <div className="provider-traits" onKeyDown={event => {
          if (event.key === "ArrowLeft" && !event.altKey && !event.ctrlKey && !event.metaKey) {
            event.preventDefault(); search.current?.focus();
          } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.altKey && !event.ctrlKey && !event.metaKey) {
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = buttons[index + (event.key === "ArrowDown" ? 1 : -1)];
            if (index >= 0 && next) { event.preventDefault(); event.stopPropagation(); next.focus(); }
          }
        }}>
          {levels.length > 1 && <>
            <div className="provider-traits-heading"><strong>{t("Reasoning", "Reasoning")}</strong><small>{inlineModelName}</small></div>
            <div className="provider-effort-options" role="radiogroup" aria-label={t("Reasoning", "Reasoning")}>
              {levels.map((level) => <button type="button" key={level ?? "default"} className={level === selectedLevel ? "provider-selected" : ""}
                role="radio" tabIndex={level === selectedLevel ? 0 : -1} disabled={saving} aria-checked={level === selectedLevel}
                onClick={() => void tweak({thinkingLevel: level ? thinkingLevel.parse(level) : null})}>
                <span>{level ? effortName(level) : t("Default effort", "既定の強度")}</span>
                {!writer && level === descriptor?.defaultEffort && <small>{t("Default", "デフォルト")}</small>}
                {level === selectedLevel && <Check size={14}/>}</button>)}
            </div>
          </>}
          {columnOptions.map(option => {
            const current = model.options?.[option.id] ?? option.currentValue;
            if (option.type === "boolean") {
              return <label key={option.id} className="provider-option-toggle" title={option.description}>{option.label}
                <Switch disabled={saving} checked={current === true} aria-label={option.label}
                  onCheckedChange={next => void tweak({options: {[option.id]: next}})}/>
              </label>;
            }
            const value = String(current ?? "");
            const name = option.options.find(item => item.id === value)?.label ?? t("Use default", "デフォルトを使用");
            return <Menu key={option.id}>
              <MenuTrigger className="provider-option-button" title={option.description} disabled={saving}
                aria-label={option.label + ": " + name}>
                <span><small>{option.label}</small><span>{name}</span></span><ChevronRight size={12}/>
              </MenuTrigger>
              <MenuPopup side="right" align="start">
                <MenuRadioGroup value={value} onValueChange={picked => void tweak({options: {[option.id]: picked || null}})}>
                  <MenuRadioItem value="">{t("Use default", "デフォルトを使用")}</MenuRadioItem>
                  {option.options.map(item => <MenuRadioItem key={item.id} value={item.id}>{item.label}</MenuRadioItem>)}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>;
          })}
        </div> : null}
      </div>
      {codexCloud && error && <span className="provider-error" role="alert">{error}</span>}
      {!codexCloud && <footer className={`provider-picker-footer${target.scope === "thread" ? " provider-picker-footer-composer" : ""}`}>
        <span className={composerTarget && !error ? "provider-picker-title sr-only" : "provider-picker-title"} title={title}>
          {error ? <span className="provider-error" role="alert">{error}</span> : title}
        </span>
        {serviceTier && serviceTier.options.length > 1 && <div className="provider-picker-speed" role="radiogroup" aria-label={serviceTier.label}>
          {serviceTier.options.map((option) => {
            const checked = String(model.options?.[serviceTier.id] ?? serviceTier.currentValue ?? "") === option.id;
            return <button key={option.id} type="button" role="radio" aria-checked={checked}
              className={checked ? "provider-selected" : ""} disabled={saving}
              onClick={() => void tweak({options: {[serviceTier.id]: option.id}})}>
              {option.label.toLowerCase() === "fast" && <Zap size={12}/>}<span>{option.label}</span>
            </button>;
          })}
        </div>}
        {serviceTier && serviceTier.options.length > 1 && <button type="button" className="provider-speed-reset"
          title={t("Use default speed", "速度のデフォルトを使用")} aria-label={t("Use default speed", "速度のデフォルトを使用")} disabled={saving}
          onClick={() => void tweak({options: {[serviceTier.id]: null}})}><RotateCcw size={12}/></button>}
        {fastMode && <div className="provider-picker-speed" role="radiogroup" aria-label={fastMode.label}>
          {[false, true].map((value) => {
            const checked = (model.options?.[fastMode.id] ?? fastMode.currentValue) === value;
            return <button key={String(value)} type="button" role="radio" aria-checked={checked}
              className={checked ? "provider-selected" : ""} disabled={saving}
              onClick={() => void tweak({options: {[fastMode.id]: value}})}>
              {value && <Zap size={12}/>}<span>{value ? t("Fast", "Fast") : t("Standard", "Standard")}</span>
            </button>;
          })}
        </div>}
        {ultracode && <button type="button" className={`provider-ultracode${ultracodeOn ? " provider-selected" : ""}`}
          aria-pressed={ultracodeOn} disabled={saving}
          onClick={() => void tweak({options: {[ultracode.id]: !ultracodeOn}})}>
          <Workflow size={12}/>{ultracode.label}</button>}
        {target.scope !== "workspace" && !inheritedLabel && <button type="button" className="provider-footer-default" disabled={saving}
          onClick={() => "change" in target ? target.change(undefined) : void submit({type: "inheritModel", target})}>
          {target.scope === "draft" ? target.defaultLabel : t("Use default", "デフォルトを使用")}
        </button>}
        {target.scope === "thread" && <ComposerPermissions workspace={workspace} threadID={target.threadID} invoke={invoke}
          disabled={disabled} onOpenSettings={onOpenSettings}/>}
      </footer>}
        </div>
      </PopoverPopup>
    </Popover>
  </div>;
}

function effortName(level: string | undefined) {
  switch (level) {
    case "low": return "Low";
    case "medium": return "Medium";
    case "high": return "High";
    case "xhigh":
    case "max": return level;
    default: return level ? `${level.charAt(0).toUpperCase()}${level.slice(1)}` : "";
  }
}
