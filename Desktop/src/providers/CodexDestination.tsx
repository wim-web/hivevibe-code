import { Box, ChevronDown, Cloud, Laptop, RefreshCw, UserRound, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { ComposerControl } from "../chat/ComposerControl";
import { cloudSettings, type Conversation } from "../domain";
import { t } from "../i18n";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { CloudEnvironment, ProviderInvoke, ProviderResponse } from "./contract";

interface Props {
  thread: Conversation;
  provider: string;
  busy: boolean;
  invoke: ProviderInvoke;
  report(error: unknown): void;
}

export function CodexDestination(props: Props) {
  const { thread, busy, invoke, report } = props;
  const threadID = thread.id;
  const cloud = cloudSettings(thread);
  const [pending, setPending] = useState(false);
  const [showEnvironments, setShowEnvironments] = useState(false);
  const local = t("This Mac", "この Mac");
  const label = cloud ? "Codex Cloud" : local;
  const Icon = cloud ? Cloud : Laptop;
  async function choose(value: unknown) {
    if (busy || pending || (value !== "cloud" && value !== "local") || (value === "cloud") === !!cloud) return;
    setPending(true);
    try {
      const result = await invoke({ type: "codexDestination", threadID, destination: value });
      if (result.type === "error") report(new Error(result.error));
      else setShowEnvironments(value === "cloud");
    } catch (error) { report(error); }
    finally { setPending(false); }
  }
  return <>
    <Menu>
      <MenuTrigger render={<ComposerControl size="xs" />} disabled={busy || pending}
        aria-label={t(`Run in: ${label}`, `実行先：${label}`)}>
        <Icon /><span data-composer-control-label="">{label}</span><ChevronDown data-composer-control-chevron="" />
      </MenuTrigger>
      <MenuPopup side="top" align="start" className="w-72" data-keybinding-modal="">
        <MenuRadioGroup value={cloud ? "cloud" : "local"} onValueChange={choose}>
          <MenuRadioItem value="local" closeOnClick>
            <span className="flex items-center gap-2"><Laptop />{local}<MenuRadioItemIndicator className="ms-auto" /></span>
          </MenuRadioItem>
          <MenuRadioItem value="cloud" closeOnClick>
            <span className="flex items-center gap-2"><Cloud />Codex Cloud<MenuRadioItemIndicator className="ms-auto" /></span>
          </MenuRadioItem>
        </MenuRadioGroup>
        <MenuSeparator />
        <p className="px-2 py-1 text-xs leading-relaxed text-muted-foreground">{t(
          "Cloud uses its own workspace and permissions. Local changes don’t sync automatically.",
          "Cloud では専用の作業環境と権限を使います。手元の変更は自動で同期されません。")}</p>
      </MenuPopup>
    </Menu>
    {cloud && <EnvironmentPicker {...props} open={showEnvironments} setOpen={setShowEnvironments} selected={cloud.environment} />}
  </>;
}

type Catalog = Extract<ProviderResponse, { type: "codexEnvironments" }>;

function EnvironmentPicker({ thread, provider, selected, busy, open, setOpen, invoke, report }: Props & {
  selected?: CloudEnvironment; open: boolean; setOpen(value: boolean): void;
}) {
  const threadID = thread.id;
  const [catalog, setCatalog] = useState<Catalog>();
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const name = t("Cloud environment", "Cloud 環境");
  const defaultLabel = t("Default environment", "デフォルト環境");
  const label = selected?.name ?? defaultLabel;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setCatalog(undefined);
    const failed = () => { if (active) setCatalog({ type: "codexEnvironments", error: "unavailable" }); };
    void invoke({ type: "codexEnvironments", threadID, provider }).then(result => {
      if (result.type !== "codexEnvironments") failed();
      else if (active) setCatalog(result);
    }, failed);
    return () => { active = false; };
  }, [open, threadID, provider, attempt, invoke]);

  async function choose(value: unknown) {
    if (busy || saving || typeof value !== "string" || value === (selected?.id ?? "")) return;
    setSaving(true);
    try {
      const result = await invoke({ type: "chooseCodexEnvironment", threadID, provider, environmentID: value || null });
      if (result.type === "error") report(new Error(result.error));
    } catch (error) { report(error); }
    finally { setSaving(false); }
  }

  function option(environment?: CloudEnvironment) {
    const Icon = !environment ? Box : environment.shared ? Users : UserRound;
    const title = environment?.name ?? defaultLabel;
    const detail = !environment ? t("Use the project’s GitHub repository if available", "プロジェクトの GitHub リポジトリがあれば使用")
      : environment.shared ? t("Shared with the workspace", "ワークスペース共有") : t("Personal", "個人用");
    return <MenuRadioItem key={environment?.id ?? ""} value={environment?.id ?? ""} disabled={busy || saving} closeOnClick>
      <span className="flex min-w-0 items-center gap-2.5 py-1">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Icon /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium" title={title}>{title}</span>
          <span className="block text-xs text-muted-foreground">{detail}</span>
        </span>
        <MenuRadioItemIndicator />
      </span>
    </MenuRadioItem>;
  }

  const entries = catalog?.environments;
  const missing = selected && entries && !entries.some(entry => entry.id === selected.id);
  return <Menu open={open} onOpenChange={setOpen}>
    <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
    <MenuTrigger render={<ComposerControl size="xs" className="min-w-0 shrink aria-expanded:bg-accent aria-expanded:text-accent-foreground" />} disabled={saving}
      aria-label={name + ": " + label} title={label}>
      <Box /><span data-composer-control-label="" className="truncate">{label}</span><ChevronDown data-composer-control-chevron="" />
    </MenuTrigger>
    <MenuPopup side="bottom" align="start" className="w-80" aria-label={name} data-keybinding-modal="">
      <MenuRadioGroup value={selected?.id ?? ""} onValueChange={choose}>
        <MenuGroup><MenuGroupLabel>{name}</MenuGroupLabel>{option()}</MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{t("Saved environments", "保存済みの環境")}</MenuGroupLabel>
          {entries?.map(option)}
        </MenuGroup>
      </MenuRadioGroup>
      {(!entries?.length || missing) && <div role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
        {!catalog ? t("Loading…", "読み込み中…")
          : catalog.error === "signed_out" ? t("Sign in to Codex with ChatGPT.", "Codex に ChatGPT でサインインしてください。")
          : !entries ? t("Could not load Cloud environments.", "Cloud 環境を取得できませんでした。")
          : missing ? t("The selected environment is no longer listed.", "選択中の環境が一覧にありません。")
          : t("No saved environments.", "保存済みの環境はありません。")}
      </div>}
      {catalog && !entries && <MenuItem closeOnClick={false} onClick={() => setAttempt(n => n + 1)}>
        <RefreshCw />{t("Retry", "再試行")}
      </MenuItem>}
    </MenuPopup>
  </Menu>;
}
