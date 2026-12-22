// ProviderSettingsPanel and ProviderInstanceCard, adapted from T3 Code v0.1.16 (MIT).
import { Row as SettingRow } from "../settings/components";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { ScrollArea } from "../ui/scroll-area";
import { SettingsGroup } from "../ui/SettingsGroup";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "../ui/cn";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Button } from "../ui/button";
import { writeClipboard } from "../ui/clipboard";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, KeyRound, Plus, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react";
import { type ToolPermission, type Workspace } from "../domain";
import { t } from "../i18n";
import type { LoginState, ProviderEntry, ProviderInvoke, ProviderList, ProviderPreferencePatch, ProviderRequest } from "./contract";
import { basePermission, localModel, namedAccount, offeredPermissions, permissionLabel, providerName } from "./model";
import { ModelPicker, type OpenPermissionSettings } from "./ComposerControls";
import { ProviderMark } from "./ProviderMark";
import "./providers.css";

type Request = (request: ProviderRequest, refresh?: boolean) => Promise<boolean>;
const idleModes = () => [
  ["onReturn", t("When you return", "戻ってきたとき")],
  ["beforeCacheExpires", t("Before the cache expires (beta)", "キャッシュの期限切れ前 (ベータ)")],
  ["off", t("Never", "しない")],
] as const;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : t("Could not update provider settings.", "プロバイダー設定を更新できませんでした。");

function Group({title, actions, children}: {title: ReactNode; actions?: ReactNode; children: ReactNode}) {
  return <section className="space-y-2.5">
    <header className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 sm:px-4">
      <h3 className="flex min-w-0 items-center gap-2 text-base font-semibold text-foreground">{title}</h3>
      {actions && <div className="flex min-h-7 items-center justify-end gap-1.5">{actions}</div>}
    </header>
    <SettingsGroup className="in-[[data-provider-detail]]:rounded-none in-[[data-provider-detail]]:border-transparent in-[[data-provider-detail]]:bg-transparent in-[[data-provider-detail]]:shadow-none">{children}</SettingsGroup>
  </section>;
}

function Row({title, detail, children}: {title: string; detail?: ReactNode; children?: ReactNode}) {
  return <SettingRow title={title} description={detail}>{children}</SettingRow>;
}

function TextField({label, value, placeholder, save, type = "text", disabled}: {
  label: string; value?: string; placeholder?: string; save: (value: string) => Promise<boolean>; type?: string; disabled?: boolean;
}) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const submit = () => { if (draft !== (value ?? "")) void save(draft); };
  return <Input nativeInput size="sm" className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56" type={type} value={draft} placeholder={placeholder} disabled={disabled} aria-label={label}
    onChange={({target}) => setDraft(target.value)} onBlur={submit} onKeyDown={(event) => {
      if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
      if (event.key === "Escape") { event.preventDefault(); setDraft(value ?? ""); }
    }}/>;
}

export interface ProvidersSettingsProps {
  workspace: Workspace;
  invoke: ProviderInvoke;
  providerID?: string;
  projectID?: string;
  onOpenSettings?: OpenPermissionSettings;
}

function statusLabel(entry: ProviderEntry) {
  switch (entry.status) {
    case "checking": return t("Checking provider status", "プロバイダーの状態を確認中");
    case "ready":
      return entry.signedIn && entry.kind !== "customEndpoint"
        ? t("Authenticated", "認証済み") : t("Available", "利用可能");
    case "warning": return t("Not authenticated", "未認証");
    case "error": return t("Not found", "見つかりません");
    case "disabled": return t("Disabled", "無効");
  }
}

const providerTitle = () => t("Providers", "プロバイダー");

export function ProvidersSettings({workspace, invoke, providerID, projectID, onOpenSettings}: ProvidersSettingsProps) {
  const [list, setList] = useState<ProviderList>();
  const [selected, setSelected] = useState<string | undefined>(providerID);
  const [adding, setAdding] = useState(false);
  const [addingAccount, setAddingAccount] = useState<"codex" | "claude">();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => { setSelected(providerID); }, [providerID]);
  const load = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      const result = await invoke({type: refresh ? "refreshProviders" : "providers"});
      if (result.type === "providers") setList(result.list);
      else if (result.type === "error") throw new Error(result.error);
    } catch (error) { setError(errorMessage(error)); }
    finally { if (refresh) setRefreshing(false); }
  }, [invoke]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const initial = await invoke({type: "providers"});
        if (!active) return;
        if (initial.type === "error") throw new Error(initial.error);
        if (initial.type === "providers") {
          setList(initial.list);
          if (!initial.list.checkedAt) await load(true);
        }
      } catch (error) { if (active) setError(errorMessage(error)); }
    })();
    return () => { active = false; };
  }, [invoke, load]);

  const apply: Request = async (request, refresh) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await invoke(request);
      if (result.type === "error") throw new Error(result.error);
      if (result.type !== "ok") return false;
      await load();
      if (refresh) void load(true);
      if ((request.type === "addProvider" || request.type === "addAccount") && result.provider) {
        setSelected(result.provider); setAdding(false); setAddingAccount(undefined);
      }
      if (request.type === "removeProvider") setSelected(undefined);
      return true;
    } catch (error) { setError(errorMessage(error)); return false; }
    finally { setBusy(false); }
  };

  const entry = list?.entries.find(({id}) => id === (selected ?? workspace.model.provider))
    ?? list?.entries.find(({kind}) => kind !== "agentCLI") ?? list?.entries[0];
  const selectedEntryID = entry?.id;
  // As in Swift's ProviderSettingsView instance list: the agent programs first, then Pi's providers,
  // each group under its own heading.
  const providerGroups = [
    {id: "agents", title: t("Agents", "エージェント"), entries: list?.entries.filter(item => item.kind === "agentCLI") ?? []},
    {id: "pi", title: "Pi", entries: list?.entries.filter(item => item.kind !== "agentCLI") ?? []},
  ];
  const row = (entry: ProviderEntry) => {
    const selected = entry.id === selectedEntryID;
    return <div key={entry.id} className={cn("group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
      selected ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2" : "hover:bg-muted/25")}>
      <div className={cn("pointer-events-none flex min-w-0 flex-1 items-start gap-3 rounded-md text-left transition-opacity",
        !entry.enabled && !selected && "opacity-60 group-hover:opacity-100")}>
        <button type="button" data-slot="provider-row-trigger" aria-label={t("Select " + entry.name, entry.name + " を選択")} aria-pressed={selected}
          className="pointer-events-auto absolute inset-0 cursor-pointer rounded-md bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => { setSelected(entry.id); setError(undefined); }} />
        <ProviderIcon entry={entry} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{entry.name}</span>
            {entry.version && <code className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{version(entry)}</code>}
          </span>
          <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80">
            <span aria-live="polite" className="line-clamp-2 [overflow-wrap:anywhere]">
              {statusLabel(entry)}{entry.enabled && entry.authLabel && " · " + entry.authLabel}
            </span>
          </span>
        </span>
      </div>
      <Switch className="relative" aria-label={t("Enable " + entry.name, entry.name + " を有効にする")} checked={entry.enabled}
        disabled={busy} onCheckedChange={enabled => void apply({type: "providerPreferences", provider: entry.id, patch: {enabled}}, true)} />
    </div>;
  };
  const target = projectID ? {scope: "project", projectID} as const : {scope: "workspace"} as const;
  const projectModel = workspace.projects.find(({id}) => id === projectID)?.modelOverride;

  const addLabel = t("Add provider", "プロバイダーを追加");
  const add = () => { setAdding(true); setError(undefined); };
  const age = list?.checkedAt ? Math.max(0, Math.floor((Date.now() - list.checkedAt) / 60_000)) : undefined;
  return <div className="@container/providers flex min-w-0 flex-col gap-8">
    <section className="space-y-2.5">
      <header className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-1">
          <h2 className="text-base font-semibold text-foreground">{providerTitle()}</h2>
          <Tooltip>
            <TooltipTrigger render={<Button size="icon-xs" variant="ghost-muted" aria-label={addLabel} onClick={add} />}>
              <Plus className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{addLabel}</TooltipPopup>
          </Tooltip>
        </div>
        <Button type="button" variant="ghost-muted" size="xs" className="-me-2" disabled={refreshing}
          aria-label={t("Refresh provider status", "プロバイダーのステータスを更新")}
          onClick={() => { setError(undefined); void load(true); }}>
          <RefreshCw className={cn("size-3", refreshing && "motion-safe:animate-spin")} />
          {refreshing ? t("Checking…", "確認中…") : age == null ? t("Refresh", "更新")
            : age < 1 ? t("Checked just now", "確認: たった今")
            : t("Checked " + age + "m ago", age + "分前に確認")}
        </Button>
      </header>
      {error && !adding && !addingAccount && <div className="provider-error" role="alert">{error}</div>}
      {list?.piInstalled === false && <div className="provider-error" role="alert">{t(
        "Pi CLI was not found. To use Pi models, install Pi 1.10.0 or newer on PATH and refresh providers.",
        "Pi CLI が見つかりません。Pi のモデルを使うには Pi 1.10.0 以降をインストールし、PATH に追加してからプロバイダーを更新してください。")}</div>}
      {list?.modelsConfigWarning && <div className="provider-error" role="alert">{t(
        "Some Pi models could not be loaded. Check models.json and refresh providers.",
        "Pi の一部のモデルを読み込めませんでした。models.json を確認し、プロバイダーを更新してください。")}</div>}
      <SettingsGroup divided={false} className="overflow-hidden @min-[48rem]/providers:grid @min-[48rem]/providers:grid-cols-[17rem_minmax(0,1fr)] @min-[48rem]/providers:h-[min(44rem,calc(100dvh-11rem))] @min-[48rem]/providers:min-h-[32rem]">
        <div className="border-b border-border/60 bg-muted/10 @min-[48rem]/providers:flex @min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-col @min-[48rem]/providers:border-r @min-[48rem]/providers:border-b-0">
          <ScrollArea scrollFade chainVerticalScroll className="@min-[48rem]/providers:min-h-0 @min-[48rem]/providers:flex-1">
            <div>
              {providerGroups.map(group => <section key={group.id} data-provider-group={group.id}>
                <h3 className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground sm:px-4">{group.title}</h3>
                <div className="divide-y divide-border/50">
                  {group.entries.map(row)}
                </div>
              </section>)}
              <div className="border-t border-border/50">
                <button type="button" onClick={add}
                  className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4">
                  <Plus className="size-4 shrink-0" />{addLabel}
                </button>
              </div>
            </div>
          </ScrollArea>
        </div>
        <div data-provider-detail className="min-w-0 @min-[48rem]/providers:min-h-0">
          <ScrollArea key={selectedEntryID} scrollFade chainVerticalScroll className="@min-[48rem]/providers:h-full">
            <div className="space-y-6 py-4">
              {entry && <ProviderEditor key={entry.id} entry={entry} workspace={workspace} invoke={invoke} apply={apply} changed={() => void load()}
                openAddAccount={family => { setError(undefined); setAddingAccount(family); }} busy={busy} />}
            </div>
          </ScrollArea>
        </div>
      </SettingsGroup>
    </section>
    {adding && <AddProvider list={list} apply={apply} busy={busy} refreshing={refreshing} error={error}
      close={() => { setAdding(false); setError(undefined); }} />}
    {addingAccount && <AccountForm family={addingAccount} busy={busy} error={error}
      close={() => { setAddingAccount(undefined); setError(undefined); }} apply={apply} />}
    <Group title={t("Default model", "デフォルトモデル")}>
        <Row title={t("Start new threads with", "新しいスレッドのモデル")}>
          <ModelPicker model={projectModel ?? workspace.model} workspace={workspace} target={target} invoke={invoke} onOpenSettings={onOpenSettings}/>
        </Row>
    </Group>
    <Group title={t("Advanced", "詳細設定")}>
        <Row title={t("Compact idle threads", "アイドル状態のスレッドを圧縮")}
          detail={t("Choose when to compact idle Claude threads. Each Claude provider can override this.", "休止中の Claude スレッドをいつ圧縮するか選びます。プロバイダーごとに上書きできます。")}>
          <FieldSelect className="w-full sm:w-56" aria-label={t("Compact idle threads", "アイドル状態のスレッドを圧縮")} value={workspace.idleCompaction ?? "onReturn"}
            onValueChange={picked => void apply({type: "idleCompaction", mode: picked as (ReturnType<typeof idleModes>)[number][0]})}>
            {idleModes().map(([mode, label]) => <SelectItem key={mode} value={mode}>{label}</SelectItem>)}
          </FieldSelect>
        </Row>
    </Group>
  </div>;
}

const version = (entry: ProviderEntry) => entry.version?.replace(/^(?!v)/, "v");

function ProviderIcon({entry}: {entry: ProviderEntry}) {
  return <span className="relative flex size-5 shrink-0 items-center justify-center"><ProviderMark provider={entry.id} size={16}/>
    {/^#[\da-f]{6}$/i.test(entry.preferences.accentColor ?? "") && <i className="absolute -end-0.5 -bottom-0.5 size-2 rounded-full border border-background" style={{backgroundColor: entry.preferences.accentColor}}/>}
  </span>;
}

function AddProvider({list, apply, busy, refreshing, close, error}: {
  list?: ProviderList; apply: Request; busy: boolean; refreshing: boolean; close: () => void; error?: string;
}) {
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const candidates = list?.addable.filter(({name, id}) => (name + " " + id).toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const groups = [
    {title: t("Sign in", "サインイン"), entries: candidates.filter(({kind}) => kind === "piSignIn")},
    {title: t("API key", "API キー"), entries: candidates.filter(({kind}) => kind === "apiKey")},
    {title: t("Local", "ローカル"), entries: candidates.filter(({kind}) => kind === "customEndpoint")},
  ];
  const rows = groups.flatMap(({entries}) => entries);
  const pick = (provider: string) => void apply({type: "addProvider", provider});
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogPopup className="max-w-3xl">
      <DialogHeader>
        <DialogTitle>{t("Add provider", "プロバイダーを追加")}</DialogTitle>
        <DialogDescription>{t("Choose a Pi provider or a local endpoint.", "Pi のプロバイダーかローカルの接続先を選びます。")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <InputGroup>
          <InputGroupAddon><Search className="size-3.5" /></InputGroupAddon>
          <InputGroupInput type="text" role="searchbox" autoFocus value={query}
            onChange={({target}) => { setQuery(target.value); setHighlight(0); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight(Math.max(0, Math.min(rows.length - 1, highlight + (event.key === "ArrowDown" ? 1 : -1))));
              } else if (event.key === "Enter" && !busy && rows[highlight]) {
                event.preventDefault();
                pick(rows[highlight].id);
              }
            }}
            placeholder={t("Search providers", "プロバイダーを検索")} aria-label={t("Search providers", "プロバイダーを検索")} />
        </InputGroup>
        {groups.filter(({entries}) => entries.length).map(({title, entries}) => <section key={title} className="space-y-2">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {entries.map(({id, name}) => <button key={id} type="button" disabled={busy}
              className={cn("relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-border/60 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring",
                rows[highlight]?.id === id && "bg-primary/10 ring-2 ring-inset ring-primary")}
              onMouseEnter={() => setHighlight(rows.findIndex(row => row.id === id))}
              onFocus={() => setHighlight(rows.findIndex(row => row.id === id))}
              onClick={() => pick(id)}>
              <ProviderMark provider={id} size={16} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{name}</span>
              {rows[highlight]?.id === id && <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
                <Check className="size-3.5" />
              </span>}
            </button>)}
          </div>
        </section>)}
        {!candidates.length && <p className="text-sm text-muted-foreground">{refreshing ? t("Reading the Pi catalog…", "Pi カタログを読み込み中…")
          : list?.catalogUnavailable ? t("Could not load the Pi catalog.", "Pi カタログを読み込めませんでした。")
          : t("No matching providers", "一致するプロバイダーがありません")}</p>}
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      </DialogPanel>
      <DialogFooter><Button variant="outline" size="sm" onClick={close} disabled={busy}>{t("Cancel", "キャンセル")}</Button></DialogFooter>
    </DialogPopup>
  </Dialog>;
}

function AccountForm({family, apply, busy, close, error}: {
  family: "codex" | "claude"; apply: Request; busy: boolean; close: () => void; error?: string;
}) {
  const [name, setName] = useState("");
  const [homePath, setPath] = useState("");
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogPopup className="max-w-xl">
      <DialogHeader>
        <DialogTitle>{t("Add " + providerName(family) + " account", providerName(family) + " のアカウントを追加")}</DialogTitle>
        <DialogDescription>{t("Choose the name that appears in your provider list.", "プロバイダーの一覧に表示する名前を入力します。")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form id="provider-account" className="space-y-5" onSubmit={event => {
          event.preventDefault();
          if (!busy && name.trim()) void apply({ type: "addAccount", family, name: name.trim(), homePath: homePath.trim() || undefined });
        }}>
          <div className="space-y-1.5">
            <Label htmlFor="provider-account-name">{t("Display name", "表示名")}</Label>
            <Input nativeInput id="provider-account-name" required autoFocus value={name} onChange={event => setName(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="provider-config-directory">{t("Config directory", "設定ディレクトリ")}</Label>
            <Input nativeInput id="provider-config-directory" value={homePath} onChange={event => setPath(event.target.value)} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" type="button" onClick={close} disabled={busy}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" type="submit" form="provider-account" disabled={busy || !name.trim()}>{t("Add account", "アカウントを追加")}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}

function ProviderEditor({entry, workspace, invoke, apply, busy, changed, openAddAccount}: {
  entry: ProviderEntry; workspace: Workspace; invoke: ProviderInvoke; apply: Request; busy: boolean;
  changed: () => void; openAddAccount: (family: "codex" | "claude") => void;
}) {
  const prefs = entry.preferences;
  const provider = entry.id;
  const patch = (patch: ProviderPreferencePatch, refresh = false) => apply({type: "providerPreferences", provider, patch}, refresh);
  const local = localModel(workspace, entry.defaultModel);
  const cli = entry.kind === "agentCLI";
  const [copyError, setCopyError] = useState<string>();
  const [copiedSignIn, setCopiedSignIn] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmShare, setConfirmShare] = useState(false);
  useEffect(() => {
    if (!copiedSignIn || entry.signedIn) return;
    const refresh = () => { void invoke({type: "refreshProviders"}).then(changed).catch(() => undefined); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [copiedSignIn, entry.signedIn, invoke, changed]);
  const text = (label: string, field: "displayName" | "binaryPath" | "homePath" | "launchArgs" | "serverUrl" | "autoCompactWindow" | "endpoint",
    description?: string, placeholder?: string) =>
    <Row title={label} detail={description}>
      <TextField label={label} value={field === "endpoint" ? local.endpoint : prefs[field]} placeholder={placeholder}
        disabled={busy || (field === "homePath" && namedAccount(provider))}
        save={(value) => patch({[field]: value.trim() || null}, field !== "displayName")}/>
    </Row>;
  return <>
    <Group title={<><ProviderIcon entry={entry} /><span className="truncate">{entry.name}</span></>} actions={<>
      {entry.version && <code className="text-xs text-muted-foreground">{version(entry)}</code>}
      {Object.keys(prefs).some(key => key !== "enabled") && <Tooltip>
        <TooltipTrigger render={<Button type="button" variant="ghost-muted" size="icon-micro"
          aria-label={t("Reset provider settings", "プロバイダー設定をリセット")} onClick={() => void apply({type: "resetProvider", provider}, true)} />}>
          <RotateCcw className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>{t("Reset provider settings", "プロバイダー設定をリセット")}</TooltipPopup>
      </Tooltip>}
    </>}>
      <Row title={t("Status", "ステータス")} detail={entry.error ?? [statusLabel(entry), entry.authLabel].filter(Boolean).join(" · ")} />
      <Row title={t("Display name", "表示名")}>
        <ProviderAccentColorPicker layout="inline" displayName={entry.name} value={prefs.accentColor}
          onCommit={value => void patch({accentColor: value || null})} />
        <TextField label={t("Display name", "表示名")} value={prefs.displayName} placeholder={providerName(provider)}
          save={(value) => patch({displayName: value.trim() || null})}/>
      </Row>
      <Row title={t("Base permission", "基本権限")} detail={t("Used when this provider has no project override.", "プロジェクトで上書きされていない場合に使います。")}>
        <FieldSelect aria-label={t("Base permission", "基本権限")} value={basePermission(provider, prefs)}
          onValueChange={picked => void patch({toolPermission: picked as ToolPermission})}>
          {offeredPermissions(provider).map((mode) => <SelectItem key={mode} value={mode}>{permissionLabel(mode)}</SelectItem>)}
        </FieldSelect>
      </Row>
    </Group>
    {(entry.family === "codex" || entry.family === "claude" || entry.kind === "piSignIn" || entry.kind === "apiKey" || entry.signInCommand) &&
      <Group title={t("Setup", "セットアップ")} actions={(entry.family === "codex" || entry.family === "claude") &&
        <Button type="button" variant="ghost-muted" size="xs" onClick={() => openAddAccount(entry.family as "codex" | "claude")}>
          <Plus className="size-3" />{t("Add account…", "アカウントを追加…")}
        </Button>}>
      {entry.kind === "piSignIn" || entry.kind === "apiKey" && !entry.keyOnly ? <>
        <LoginRow entry={entry} invoke={invoke} changed={changed}/>
        {entry.kind === "apiKey" && (entry.keySaved ?? entry.signedIn) && <Row title={t("Saved credentials", "保存済みの認証情報")}>
          <Button type="button" variant="outline" size="sm" onClick={() => void apply({type: "removeKey", provider})}>{t("Clear credentials", "認証情報を消去")}</Button>
        </Row>}
      </> : entry.kind === "apiKey" ? <SecretRow title={t("API key", "API キー")} saved={entry.keySaved ?? entry.signedIn}
        save={(key) => apply({type: "saveKey", provider, key})} remove={() => apply({type: "removeKey", provider})}/> :
        entry.signInCommand && <Row title={t("Sign-in command", "サインインコマンド")}
          detail={copyError ?? t("Run the copied command in Terminal to sign in to this account.", "コピーしたコマンドをターミナルで実行してサインインします。")}>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            if (entry.signInCommand) void writeClipboard(entry.signInCommand).then(() => setCopiedSignIn(true))
              .catch((error) => setCopyError(errorMessage(error)));
          }}>{t("Copy sign-in command", "サインインコマンドをコピー")}</Button>
        </Row>}
      {entry.piKeyShare && <Row title={t("Share API key with Pi", "API キーを Pi と共有")}
        detail={entry.piKeyShare === "shared" ? t(
          "Pi and apps using the same Pi configuration can ask Keychain for this key.",
          "Pi と同じ設定を使うアプリが、このキーへのアクセスをキーチェーンに要求できます。") : entry.piKeyShare === "occupied" ? t(
          "Pi already has a credential for this provider.",
          "Pi にはこのプロバイダーの認証情報がすでにあります。") : t(
          "Use this Keychain key in the Pi CLI, Paseo and T3 Code.",
          "このキーチェーンのキーを Pi CLI、Paseo、T3 Code で使えます。")}>
        {entry.piKeyShare === "available" && <Button type="button" variant="outline" size="sm" disabled={busy}
          onClick={() => setConfirmShare(true)}>{t("Share…", "共有…")}</Button>}
        {entry.piKeyShare === "shared" && <Button type="button" variant="outline" size="sm" disabled={busy}
          onClick={() => void apply({type: "shareKey", provider, shared: false})}>{t("Remove Pi reference", "Pi の参照を削除")}</Button>}
      </Row>}
    </Group>}
    {confirmShare && <Dialog open onOpenChange={open => { if (!open && !busy) setConfirmShare(false); }}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Share this API key with Pi?", "この API キーを Pi と共有しますか？")}</DialogTitle>
          <DialogDescription>{t(
            "The key stays in Keychain. Pi’s auth.json will point to the key using /usr/bin/security.",
            "キーはキーチェーンに保存したまま、Pi の auth.json から /usr/bin/security で参照できるようにします。")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <p className="text-sm">{t(
            "macOS may prompt for access when Pi uses the key. If you choose Always Allow, any program running as you can use /usr/bin/security to read it.",
            "Pi がキーを使うときに、macOS がアクセス許可を求める場合があります。「常に許可」を選ぶと、あなたの権限で実行されるどのプログラムも /usr/bin/security でこのキーを読み取れます。")}</p>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmShare(false)}>{t("Cancel", "キャンセル")}</Button>
          <Button type="button" disabled={busy} onClick={() => void apply({type: "shareKey", provider, shared: true})
            .then(ok => { if (ok) setConfirmShare(false); })}>{t("Share API key", "API キーを共有")}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>}
    <Group title={t("Runtime", "ランタイム")}>
      {cli && text(t("Binary path", "実行ファイルのパス"), "binaryPath", t("Leave empty to discover the CLI on PATH.", "空欄の場合は PATH から CLI を探します。"))}
      {(entry.family === "codex" || entry.family === "claude") && text(t("Config directory", "設定ディレクトリ"), "homePath")}
      {entry.family === "claude" && <>
        {text(t("Auto-compact after", "自動圧縮のしきい値"), "autoCompactWindow", t("Tokens, from 100,000 to 1,000,000.", "100,000〜1,000,000 トークン。"))}
        <Row title={t("Compact idle threads", "アイドル状態のスレッドを圧縮")}>
          <FieldSelect className="w-full sm:w-56" aria-label={t("Compact idle threads", "アイドル状態のスレッドを圧縮")} value={prefs.idleCompaction ?? ""}
            onValueChange={picked => void patch({idleCompaction: (picked || null) as ProviderPreferencePatch["idleCompaction"]})}>
            <SelectItem value="">{t("Use default", "デフォルトを使用")}</SelectItem>
            {idleModes().map(([mode, label]) => <SelectItem key={mode} value={mode}>{label}</SelectItem>)}
          </FieldSelect>
        </Row>
      </>}
      {provider === "opencode" && <>
        {text(t("Server URL", "サーバー URL"), "serverUrl", t("Connect to an existing OpenCode server.", "既存の OpenCode サーバーに接続します。"))}
        <SecretRow title={t("Server password", "サーバーパスワード")} saved={entry.serverPasswordSaved}
          save={(password) => apply({type: "saveServerPassword", provider, password}, true)}
          remove={() => apply({type: "removeServerPassword", provider}, true)}/>
      </>}
      {entry.kind === "customEndpoint" && <>
        {text(t("Base URL", "ベース URL"), "endpoint", t("A loopback OpenAI-compatible endpoint.", "OpenAI 互換のループバックエンドポイント。"))}
        <Row title={t("Context window", "コンテキストウィンドウ")} detail={t("8,192 to 2,000,000 tokens.", "8,192〜2,000,000 トークン。")}>
          <TextField label={t("Context window", "コンテキストウィンドウ")} value={String(local.contextWindow)}
            save={(value) => patch({contextWindow: Number(value)})}/>
        </Row>
        <Row title={t("Coding tools", "コーディングツール")}><Switch
          aria-label={t("Model supports coding tools", "モデルがコーディングツールに対応")} checked={local.localTools === true}
          onCheckedChange={localTools => void patch({localTools})}/></Row>
        <Row title={t("Image input", "画像入力")}><Switch
          aria-label={t("Model supports image input", "モデルが画像入力に対応")} checked={local.localImages === true}
          onCheckedChange={localImages => void patch({localImages})}/></Row>
        <SecretRow title={t("API key (optional)", "API キー（任意）")} saved={entry.localKeySaved}
          save={(key) => apply({type: "saveKey", provider, key})} remove={() => apply({type: "removeKey", provider})}/>
      </>}
      {provider !== "opencode" && text(t("Launch arguments", "起動引数"), "launchArgs",
        cli ? undefined : t("Additional CLI arguments passed to Pi on session start.", "セッション開始時に Pi に渡す追加の CLI 引数。"),
        cli ? undefined : "--approve")}
    </Group>
    <Group title={t("Models", "モデル")}>
      <ProviderModelsSection entry={entry} workspace={workspace} apply={apply} busy={busy} />
    </Group>
    {(namedAccount(provider) || !cli) && <Group title={t("Remove", "削除")}>
      <Row title={t("Remove provider", "プロバイダーを削除")}
        detail={confirmRemove && entry.kind === "apiKey" ? t("This removes the saved API key from Keychain.", "保存した API キーをキーチェーンから削除します。") : undefined}>
        {confirmRemove && <Button type="button" variant="outline" size="sm" onClick={() => setConfirmRemove(false)}>{t("Cancel", "キャンセル")}</Button>}
        <Button type="button" variant="destructive-outline" size="sm" disabled={busy} onClick={() => {
          if (confirmRemove) void apply({type: "removeProvider", provider});
          else setConfirmRemove(true);
        }}>{confirmRemove ? t("Confirm removal", "削除を確定") : t("Remove", "削除")}</Button>
      </Row>
    </Group>}
  </>;
}

function SecretRow({title, saved, save, remove}: {
  title: string; saved?: boolean; save: (value: string) => Promise<boolean>; remove: () => Promise<boolean>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try { if (await save(value)) setValue(""); }
    finally { setBusy(false); }
  };
  return <Row title={title} detail={saved ? t("Saved in Keychain", "キーチェーンに保存済み") : undefined}>
    <form className="provider-inline-form" onSubmit={(event) => void submit(event)}>
      <Input nativeInput size="sm" type="password" aria-label={title} autoComplete="off" value={value} onChange={({target}) => setValue(target.value)}/>
      <Button variant="default" size="sm" type="submit" disabled={busy || !value}>{t("Save", "保存")}</Button>
      {saved && <Button type="button" variant="ghost" size="icon-sm" className="icon" aria-label={t("Clear saved credential", "保存済みの認証情報を消去")}
        onClick={() => void remove()}><Trash2 size={14}/></Button>}
    </form>
  </Row>;
}

function LoginRow({entry, invoke, changed}: {entry: ProviderEntry; invoke: ProviderInvoke; changed: () => void}) {
  const [login, setLogin] = useState<LoginState>();
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string>();
  const id = login?.id;
  const pending = login?.state === "pending";
  const changedRef = useRef(changed);
  useEffect(() => { changedRef.current = changed; }, [changed]);
  const apply = useCallback(async (request: ProviderRequest) => {
    try {
      const result = await invoke(request);
      if (result.type === "error") throw new Error(result.error);
      if (result.type === "login") {
        setLogin(result.login);
        if (result.login.state === "complete") changedRef.current();
      }
    } catch (error) { setError(errorMessage(error)); }
  }, [invoke, changedRef]);
  useEffect(() => {
    if (!id || !pending) return;
    const poll = setInterval(() => void apply({type: "loginState", id}), 350);
    return () => clearInterval(poll);
  }, [id, pending, apply]);
  useEffect(() => {
    if (!id || !pending) return;
    return () => { void invoke({type: "loginCancel", id}).catch(() => undefined); };
  }, [id, pending, invoke]);
  useEffect(() => { setAnswer(""); }, [login?.prompt?.id]);
  const prompt = login?.prompt;
  return <div>
    <Row title={entry.kind === "piSignIn" ? t("Account", "アカウント") : t("Credentials", "認証情報")}
      detail={entry.signedIn ? t("Signed in", "サインイン済み") : undefined}>
      {pending && id ? <Button type="button" variant="outline" size="sm" onClick={() => void apply({type: "loginCancel", id})}>{t("Cancel", "キャンセル")}</Button> :
      <>
        <Button type="button" variant="outline" size="sm" onClick={() => { setError(undefined); void apply({type: "loginStart", provider: entry.id}); }}>
          <KeyRound size={14}/>{entry.kind === "apiKey" ? t("Set up credentials", "認証情報を設定")
            : entry.signedIn ? t("Sign in again", "再サインイン") : t("Sign in", "サインイン")}
        </Button>
        {(entry.id === "pi:openai-codex" || entry.id === "pi:anthropic") && <Button type="button" variant="outline" size="sm"
          onClick={() => { setError(undefined); void apply({type: "loginStart", provider: entry.id, method: "code"}); }}>
          {t("Use a code", "コードを使う")}
        </Button>}
      </>}
    </Row>
    {(error || login?.error) && <div className="provider-error provider-login-extra" role="alert">{error ?? login?.error}</div>}
    {pending && id && <div className="provider-login-extra">
      {login.url && <Button type="button" variant="outline" size="sm" onClick={() => void apply({type: "loginOpen", id})}>{t("Open sign-in page", "サインインページを開く")}</Button>}
      {login.deviceCode && <Button type="button" variant="outline" size="sm" className="provider-code" title={t("Copy code", "コードをコピー")}
        onClick={() => void writeClipboard(login.deviceCode!).catch((error) => setError(errorMessage(error)))}>{login.deviceCode}</Button>}
      {login.notes.map((note, index) => <div key={index}>{note.message} {note.links?.map(({url, label}) =>
        <a key={url} href={url} target="_blank" rel="noreferrer">{label ?? url}</a>)}</div>)}
      {prompt ? <form className="provider-answer" onSubmit={(event) => {
        event.preventDefault(); void apply({type: "loginAnswer", id, promptID: prompt.id, value: answer}); setAnswer("");
      }}>
        <label>{prompt.message}{prompt.kind === "select"
          ? <FieldSelect value={answer} onValueChange={picked => setAnswer(picked)}>
            <SelectItem value="">{t("Select an option", "項目を選択")}</SelectItem>
            {prompt.options?.map(({id, label}) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
          </FieldSelect>
          : <Input nativeInput size="sm" autoFocus type={prompt.kind === "secret" ? "password" : "text"} value={answer} placeholder={prompt.placeholder}
            autoComplete="off" onChange={({target}) => setAnswer(target.value)}/>}</label>
        <Button type="submit" variant="default" size="sm" disabled={prompt.kind === "select" && !answer}>{t("Continue", "続行")}</Button>
      </form> : <small>{t("Waiting for sign-in…", "サインインを待っています…")}</small>}
    </div>}
  </div>;
}
