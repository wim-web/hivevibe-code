import { useEffect, useState } from "react";
import {
  newThreadsUseWorktree, projectEnvironment, workspaceEnvironment, worktreesStartFromRemote,
  type ModelSettings, type Project, type ToolPermission, type Workspace,
} from "../domain";
import { t } from "../i18n";
import { ModelPicker } from "../providers/ComposerControls";
import type { ProviderEntry, ProviderInvoke } from "../providers/contract";
import { accountName, basePermission, offeredPermissions, permissionLabel, permissionSummary, providerName } from "../providers/model";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Choice, DraftField, Row, Toggle } from "./components";
import { defaultThreadTitles, type ProjectOverride, type SettingsInvoke, type SettingsRequest } from "./contract";
import { ThreadControls, ThreadSection, ThreadSettingRow } from "./ThreadSettingRow";
import { ThreadPreferences, ToolApprovals } from "./ThreadPreferences";
import { AuxiliaryModel, useProviders, type SaveSettings } from "./WorkspaceSettings";

const tabs = [
  ["start", "New threads", "新規スレッド"],
  ["permissions", "Permissions", "権限"],
  ["reply", "Replies & titles", "応答とタイトル"],
  ["organize", "Organization", "整理"],
  ["pr", "PRs", "PR"],
] as const;

function tabFor(anchor = "") {
  if (anchor === "permissions" || anchor === "project-permissions" || anchor === "tool-approvals" || anchor.startsWith("approvals-")) return "permissions";
  if (["reply", "response-streaming", "automatic-thread-titles", "thread-title-interval", "thread-title-model"].includes(anchor)) return "reply";
  if (anchor === "organize" || anchor === "snooze-options" || anchor.startsWith("auto-settle-")) return "organize";
  if (["pr", "watch-new-pull-request-links", "proactive-pull-request-panels", "pull-request-watch-reactions"].includes(anchor)) return "pr";
  return "start";
}

export function ThreadTabs({ anchor, go }: { anchor?: string; go: (key: string) => void }) {
  return <nav className="thread-settings-tabs" aria-label={t("Thread settings", "スレッド設定のカテゴリ")}>
    {tabs.map(([key, en, ja]) => <button key={key} type="button" aria-current={key === tabFor(anchor) ? "page" : undefined}
      onClick={() => go(key)}>{t(en, ja)}</button>)}
  </nav>;
}

type Props = {
  workspace: Workspace; projects: Project[]; project?: Project; save: SaveSettings; invoke: SettingsInvoke;
  providerInvoke?: ProviderInvoke; providerID?: string; anchor?: string;
  choose: (id?: string) => void; go: (anchor: string) => void;
};
type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];

function ScopedChoice<T extends string>({ id, title, fixed, project, choices, base, override, change, description, reset, disabled, autoFocus, permission }: {
  id: string; title: string; fixed: (value: T) => ProjectOverride; project?: Project; choices: readonly (readonly [T, string])[];
  base: T; override: (project: Project) => T | undefined; change: (value: T | null) => void;
  permission?: (value: T) => string;
  description?: string; reset?: () => void; disabled?: boolean; autoFocus?: boolean;
}) {
  const label = (value: T) => choices.find(([key]) => key === value)?.[1] ?? value;
  const own = project && override(project);
  return <ThreadSettingRow<T> id={id} title={title} base={base} label={label} description={description}
    override={override} fixed={fixed} permission={permission}
    picker={(value, pick, busy) => <FieldSelect aria-label={t("Fixed value", "固定する値")} value={value} valueLabel={label(value)}
      disabled={busy} className="w-auto" onValueChange={key => {
        const picked = choices.find(([choice]) => choice === key);
        if (picked) pick(picked[0]);
      }}>
      {choices.map(([key, name]) => <SelectItem key={key} value={key}>{name}</SelectItem>)}
    </FieldSelect>}
    reset={reset} inherit={() => change(null)} disabled={disabled}>
    <FieldSelect aria-label={title} value={project ? own ?? "" : base} valueLabel={label(own ?? base)}
      autoFocus={autoFocus} disabled={disabled} className="w-40" onValueChange={key => {
        if (project && !key) return change(null);
        const picked = choices.find(([value]) => value === key);
        if (picked) change(picked[0]);
      }}>
      {project && <SelectItem value="">{t(`Use default (${label(base)})`, `既定値を使用（${label(base)}）`)}</SelectItem>}
      {choices.map(([key, name]) => <SelectItem key={key} value={key}>{name}</SelectItem>)}
    </FieldSelect>
  </ThreadSettingRow>;
}

function modelLabel(model: ModelSettings) {
  return [providerName(model.provider), model.model, model.thinkingLevel].filter(Boolean).join(" · ");
}

function NewThreads({ workspace, project, save, providerInvoke }: Props) {
  const model = project?.modelOverride ?? workspace.model;
  const local = t("Local", "ローカル");
  const priority = workspace.newThreadModelPriority ?? "lastPicked";
  const set = (patch: WorkspacePatch) => save({ action: "workspace", patch });
  const [error, setError] = useState("");
  const inheritModel = async () => {
    if (!project || !providerInvoke) return;
    setError("");
    try {
      const result = await providerInvoke({ type: "inheritModel", target: { scope: "project", projectID: project.id } });
      if (result.type === "error") setError(result.error);
    } catch (problem) { setError(String(problem)); }
  };
  return <>
    <ThreadSection title={project ? t("New threads", "新規スレッド") : t("New thread defaults", "新規スレッドの既定値")} overridable>
      <ThreadSettingRow<ModelSettings> id="default-model" title={t("Model", "モデル")} fixed={value => ({ setting: "modelOverride", value })}
        description={priority === "lastPicked" ? t("New threads prefer the last model you picked.", "新規スレッドでは、最後に選択したモデルが優先されます。")
          : t("New threads prefer the project's model.", "新規スレッドでは、プロジェクトのモデルが優先されます。")}
        base={workspace.model} label={modelLabel} override={p => p.modelOverride}
        picker={(value, change, busy) => providerInvoke && <ModelPicker workspace={workspace} invoke={providerInvoke}
          disabled={busy} model={value} target={{ scope: "draft", change, defaultLabel: t("Use default", "既定値を使用") }}/>}
        inherit={() => void inheritModel()} disabled={!providerInvoke}>
        {providerInvoke ? <ModelPicker workspace={workspace} model={model} invoke={providerInvoke}
          target={project ? { scope: "project", projectID: project.id } : { scope: "workspace" }}/> : modelLabel(model)}
        {error && <p role="alert" className="settings-error">{error}</p>}
      </ThreadSettingRow>
      <ScopedChoice id="new-threads" title={t("New thread mode", "新規スレッドのモード")} project={project}
        fixed={value => ({ setting: "threadEnvMode", value })} base={workspaceEnvironment(workspace)} override={projectEnvironment}
        choices={[["local", local], ["worktree", t("New worktree", "新規ワークツリー")], ["cow", t("New worktree (CoW)", "新規ワークツリー（CoW）")]]}
        description={t("CoW shares ignored files such as node_modules and .env with the project folder.",
          "CoW では、node_modules や .env など Git の管理外のファイルもプロジェクトと共有します。")}
        reset={workspace.defaultThreadEnvMode ? () => void set({ defaultThreadEnvMode: null }) : undefined}
        change={value => project ? void save({ action: "project", projectID: project.id, patch: { threadEnvMode: value } })
          : void set({ defaultThreadEnvMode: value })}/>
      {newThreadsUseWorktree(workspace, project) && <ScopedChoice id="worktree-base" title={t("New worktree base", "新規ワークツリーの起点")}
        project={project} fixed={value => ({ setting: "newWorktreesStartFromRemote", value: value === "remote" })}
        base={worktreesStartFromRemote(workspace) ? "remote" : "local"}
        override={p => p.newWorktreesStartFromRemote == null ? undefined : p.newWorktreesStartFromRemote ? "remote" : "local"}
        choices={[["remote", t("Remote", "リモート")], ["local", local]]}
        description={t("Remote uses the tracked branch when available and falls back to the local branch.",
          "リモートを選ぶと、追跡先のブランチがある場合はそこから、ない場合はローカルブランチから開始します。")}
        reset={workspace.newWorktreesStartFromRemote === false ? () => void set({ newWorktreesStartFromRemote: true }) : undefined}
        change={value => project ? void save({ action: "project", projectID: project.id, patch: { newWorktreesStartFromRemote: value ? value === "remote" : null } })
          : void set({ newWorktreesStartFromRemote: value === "remote" })}/>}
    </ThreadSection>
    <ThreadSection title={t("Common settings", "共通設定")}>
      <Row title={t("Start new threads with", "新規スレッドで使うモデル")} id="new-thread-model"
        description={t("Choose which model takes priority when opening a draft.", "下書きを開くときに優先するモデルを選択します。")}
        reset={priority === "project" ? () => void set({ newThreadModelPriority: null }) : undefined}>
        <Choice label={t("Start new threads with", "新規スレッドで使うモデル")} value={priority}
          choices={[["lastPicked", t("Last picked model", "最後に選択したモデル")], ["project", t("Project default", "プロジェクトの既定値")]]}
          onChange={newThreadModelPriority => void set({ newThreadModelPriority })}/>
      </Row>
      <Row title={t("Add project starts in", "プロジェクト追加の開始フォルダ")} id="add-project-starts-in"
        description={t("Leave empty to start in the home directory.", "空欄のままにするとホームフォルダから選択を開始します。")}
        reset={workspace.addProjectBaseDirectory ? () => void set({ addProjectBaseDirectory: "" }) : undefined}>
        <DraftField label={t("Add project starts in", "プロジェクト追加の開始フォルダ")}
          value={workspace.addProjectBaseDirectory ?? ""} placeholder="~/" path
          onSave={addProjectBaseDirectory => set({ addProjectBaseDirectory })}/>
      </Row>
    </ThreadSection>
  </>;
}

function Permissions({ workspace, project, providerInvoke, providerID }: Props) {
  const [entries, setEntries] = useState<ProviderEntry[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!providerInvoke) return;
    let active = true;
    void providerInvoke({ type: "providers" }).then(result => {
      if (!active) return;
      if (result.type === "providers") setEntries(result.list.entries);
      if (result.type === "error") setError(result.error);
    }).catch(problem => { if (active) setError(String(problem)); });
    return () => { active = false; };
  }, [providerInvoke]);

  async function change(provider: string, permission: ToolPermission | null) {
    if (!providerInvoke) return;
    setError("");
    setBusy(true);
    try {
      const result = await providerInvoke(project ? { type: "projectPermission", projectID: project.id, provider, permission }
        : { type: "providerPreferences", provider, patch: { toolPermission: permission } });
      if (result.type === "error") setError(result.error);
    } catch (problem) { setError(String(problem)); }
    finally { setBusy(false); }
  }
  if (!providerInvoke) return null;
  return <ThreadSection id="project-permissions" overridable title={project
    ? t("Project permissions", "プロジェクトの権限") : t("Default permissions", "権限の既定値")}>
    {entries?.map(entry => {
      const provider = entry.id;
      const base = basePermission(provider, workspace.providers?.[provider]);
      return <ScopedChoice key={provider} id={"permission-" + provider} project={project} title={accountName(entry)}
        fixed={value => ({ setting: { provider, basePermission: base }, value })} base={base} override={p => p.toolPermissions?.[provider]}
        permission={permissionSummary}
        choices={offeredPermissions(provider).map(value => [value, permissionLabel(value)] as const)}
        description={permissionSummary(project?.toolPermissions?.[provider] ?? base)} autoFocus={providerID === provider} disabled={busy}
        change={permission => void change(provider, permission)}/>;
    })}
    {!error && !entries?.length && <p className="px-4 py-3 text-sm text-muted-foreground">{entries
      ? t("No providers available.", "利用できるプロバイダーがありません。") : t("Loading…", "読み込み中…")}</p>}
    {error && <p role="alert" className="settings-error">{error}</p>}
  </ThreadSection>;
}

function Replies({ workspace, project, save, providerInvoke }: Props) {
  const entries = useProviders(providerInvoke);
  const defaults = workspace.threadTitles ?? defaultThreadTitles;
  const set = (patch: WorkspacePatch) => save({ action: "workspace", patch });
  return <>
    <ThreadSection title={project ? t("Replies", "応答の表示") : t("Reply defaults", "応答の既定値")} overridable>
      <ScopedChoice title={t("Response streaming", "応答のストリーミング")} id="response-streaming"
        project={project} fixed={value => ({ setting: "responseStreamingMode", value })}
        base={workspace.responseStreamingMode ?? "paragraph"} override={p => p.responseStreamingMode}
        choices={[["paragraph", t("Paragraph by paragraph", "段落ごとに表示")], ["turn", t("Whole turn", "応答をまとめて表示")]]}
        description={t("Choose when replies appear while the agent writes.", "エージェントが応答を書くときの表示方法を選びます。")}
        reset={workspace.responseStreamingMode ? () => void set({ responseStreamingMode: null }) : undefined}
        change={value => project ? void save({ action: "project", projectID: project.id, patch: { responseStreamingMode: value } })
          : void set({ responseStreamingMode: value })}/>
    </ThreadSection>
    <ThreadSection title={t("Thread titles", "スレッド名")}>
      <Row title={t("Automatic thread titles", "スレッド名の自動生成")} id="automatic-thread-titles"
        description={t("Generate titles from the conversation. Manually named threads keep their titles.", "会話からスレッド名を生成します。手動で付けた名前は維持します。")}>
        <Toggle label={t("Automatic thread titles", "スレッド名の自動生成")} value={defaults.enabled}
          onChange={enabled => void set({ threadTitles: { enabled } })}/>
      </Row>
      <Row title={t("Thread title update interval", "スレッド名の更新間隔")} id="thread-title-interval"
        description={t("Generate a title after this many additional messages. Use 0 to generate it only after the first message.",
          "指定したメッセージ数ごとに名前を更新します。最初のメッセージの後だけ生成するには 0 を指定してください。")}
        reset={defaults.interval !== 0 ? () => void set({ threadTitles: { interval: 0 } }) : undefined}>
        <DraftField label={t("Thread title update interval", "スレッド名の更新間隔")} type="number" min={0}
          value={String(defaults.interval)} onSave={value => set({ threadTitles: { interval: Number(value) } })}/>
      </Row>
      {providerInvoke && <AuxiliaryModel title={t("Thread title model", "スレッド名を生成するモデル")} id="thread-title-model"
        description={t("Use the thread’s model by default.", "既定ではスレッドのモデルを使用します。")} entries={entries}
        workspace={workspace} model={workspace.threadTitles?.model} excludeCopilot onChange={model => void set({ threadTitles: { model } })}/>}
    </ThreadSection>
  </>;
}

export function ThreadsSettings(props: Props) {
  const { anchor, projects, project, choose, invoke } = props;
  const tab = tabFor(anchor);
  return <ThreadControls key={anchor ?? tab} projects={projects} project={project} choose={choose} invoke={invoke}>
    {tab === "start" && <NewThreads {...props}/>}
    {tab === "permissions" && <>
      {!anchor?.startsWith("approvals-") && <Permissions {...props}/>}
      <ToolApprovals {...props}/>
    </>}
    {tab === "reply" && <Replies {...props}/>}
    {(tab === "organize" || tab === "pr") && <ThreadPreferences {...props} organize={tab === "organize"}/>}
  </ThreadControls>;
}
