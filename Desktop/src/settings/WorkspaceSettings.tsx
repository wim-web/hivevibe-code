import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { useEffect, useState } from "react";
import { SnoozeSettings } from "./SnoozeSettings";
import { modelSchema, newThreadsUseWorktree, projectEnvironment, workspaceEnvironment, worktreesStartFromRemote, type ModelSettings, type Project, type Workspace } from "../domain";
import { t } from "../i18n";
import { ModelPicker } from "../providers/ComposerControls";
import { ProjectPermissionsSettings } from "../providers/ProvidersSettings";
import { type ProviderEntry, type ProviderInvoke, thinkingLevel } from "../providers/contract";
import { accountName, localModel, orderedModels, providerName } from "../providers/model";
import { Choice, DraftField, Row, Section, Toggle } from "./components";
import {
  appToolNames, defaultCommitWriting, defaultPullRequestGuide, defaultSnoozeOptions, defaultThreadTitles,
  defaultWatchReactions, type SettingsRequest, type WatchReactions,
} from "./contract";
import { z } from "zod";

export type SaveSettings = (request: SettingsRequest) => Promise<boolean>;
type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];
type ProjectPatch = Extract<SettingsRequest, { action: "project" }>["patch"];
const workspaceSave = (save: SaveSettings, patch: WorkspacePatch) => save({ action: "workspace", patch });
const knownModel = z.object(modelSchema.shape);

export function DefaultModel({ workspace, project, invoke }: {
  workspace: Workspace; project?: Project; invoke?: ProviderInvoke;
}) {
  const model = project?.modelOverride ?? workspace.model;
  const title = t("Model", "モデル");
  async function inherit() {
    if (project && invoke) await invoke({ type: "inheritModel", target: { scope: "project", projectID: project.id } });
  }
  return <Row title={title} id="default-model"
    description={project ? t("The default model for this project.", "このプロジェクトの既定のモデルです。")
      : t("The default provider and model for new conversations.", "新しい会話で使う既定のプロバイダーとモデルです。")}
    reset={project?.modelOverride && invoke ? () => void inherit() : undefined}>
    {invoke ? <ModelPicker workspace={workspace} model={model}
      target={project ? { scope: "project", projectID: project.id } : { scope: "workspace" }} invoke={invoke}/>
      : <span>{providerName(model.provider)} · {model.model}</span>}
  </Row>;
}

function useProviders(invoke?: ProviderInvoke) {
  const [entries, setEntries] = useState<ProviderEntry[]>([]);
  useEffect(() => {
    if (!invoke) return;
    let active = true;
    void invoke({ type: "providers" }).then(result => {
      if (active && result.type === "providers") setEntries(result.list.entries);
    }).catch(() => {});
    return () => { active = false; };
  }, [invoke]);
  return entries;
}

function AuxiliaryModel({ workspace, model, entries, title, description, id, onChange, excludeCopilot }: {
  workspace: Workspace; model?: ModelSettings; entries: ProviderEntry[]; title: string; description: string;
  id?: string; onChange: (value: ModelSettings | null) => void; excludeCopilot?: boolean;
}) {
  const models = entries.filter(entry => entry.enabled && entry.status !== "disabled" &&
    (!excludeCopilot || entry.id !== "copilot")).flatMap(entry => orderedModels(entry, workspace.favoriteModels)
      .filter(row => !entry.preferences.hiddenModels?.includes(row.id))
      .map(row => ({
        entry, row, key: JSON.stringify([entry.id, row.id]),
        settings: entry.id === "local" ? localModel(workspace, row.id)
          : { ...knownModel.parse(entry.profiles[0] ?? workspace.model), provider: entry.id, model: row.id },
      })));
  const key = model ? JSON.stringify([model.provider, model.model]) : "";
  const selected = models.find(item => item.key === key);
  const efforts = (selected?.row.efforts ?? selected?.row.levels ?? []).flatMap(level => {
    const parsed = thinkingLevel.safeParse(level);
    return parsed.success ? [parsed.data] : [];
  });
  const inherited = model ?? workspace.model;
  const inheritedMatches = models.find(item => item.settings.provider === inherited.provider && item.settings.model === inherited.model);
  const first = selected ?? inheritedMatches ?? models[0];

  return <Row title={title} description={description} id={id}>
    {model && <>
      <FieldSelect aria-label={title} value={key} onValueChange={picked => {
        const next = models.find(item => item.key === picked);
        if (next) onChange(next.settings);
      }}>
        {!selected && <SelectItem value={key}>{providerName(model.provider)} · {model.model}</SelectItem>}
        {models.map(({ key, row, entry }) => <SelectItem value={key} key={key}>{accountName(entry)} · {row.name}</SelectItem>)}
      </FieldSelect>
      {efforts.length > 0 && <FieldSelect aria-label={t("Reasoning effort", "推論の強度")} value={model.thinkingLevel ?? ""}
        onValueChange={picked => {
          const level = thinkingLevel.safeParse(picked);
          onChange({ ...knownModel.parse(model), thinkingLevel: level.success ? level.data : undefined });
        }}>
        <SelectItem value="">{t("Default effort", "既定の強度")}</SelectItem>
        {efforts.map(level => <SelectItem key={level} value={level}>{level}</SelectItem>)}
      </FieldSelect>}
    </>}
    <Toggle label={t(`Use a separate ${title.toLowerCase()}`, `${title}を個別に指定`)} value={!!model}
      disabled={!model && !first} onChange={value => onChange(value && first ? first.settings : null)}/>
  </Row>;
}

const prFields = [
  ["watchNewLinksEnabled", false, "watch-new-pull-request-links", "Automatically watch linked pull requests", "リンクしたプルリクエストを自動で監視する", "Start watching open pull requests when they are linked to a thread.", "スレッドにリンクした未完了のプルリクエストを監視します。"],
  ["proactivePanels", false, "proactive-pull-request-panels", "Proactive pull request panels", "プルリクエストパネルを自動で開く", "Open the right panel when a thread gets a linked pull request.", "プルリクエストがリンクされたときに右パネルを開きます。"],
  ["settleOnMerge", true, "auto-settle-merged-threads", "Auto-settle merged threads", "マージ済みのスレッドを自動で整理", "Move threads to Settled when their linked pull requests merge or close.", "関連するプルリクエストがマージまたはクローズされたときにスレッドを整理します。"],
  ["keepPullRequests", false, "auto-settle-keep-pull-requests", "Keep threads with a linked pull request", "プルリクエスト付きのスレッドを維持", "Exclude these threads from inactivity-based settlement.", "関連するプルリクエストがあるスレッドを非アクティブによる整理から除外します。"],
] as const;

const watchEvents = [
  ["conflicts", "Merge conflicts appear", "マージの競合が発生したとき"],
  ["failedChecks", "Checks fail", "チェックが失敗したとき"],
  ["feedback", "New comments or reviews arrive", "新しいコメントやレビューが届いたとき"],
  ["passedChecks", "All checks pass", "すべてのチェックに合格したとき"],
  ["closed", "Merged or closed", "マージまたはクローズされたとき"],
] as const;
const approvalLabels = [
  ["Create pull request", "プルリクエストを作成"], ["Update pull request", "プルリクエストを更新"],
  ["Review pull request", "プルリクエストをレビュー"], ["Comment on pull request", "プルリクエストにコメント"],
  ["Merge pull request", "プルリクエストをマージ"], ["Rerun CI jobs", "CI ジョブを再実行"],
  ["Link pull request", "プルリクエストをリンク"], ["Link several pull requests", "複数のプルリクエストをリンク"],
  ["Unlink pull request", "プルリクエストのリンクを解除"], ["Unlink several pull requests", "複数のプルリクエストのリンクを解除"],
  ["Write review guides", "レビューガイドを作成"], ["Watch pull request", "プルリクエストを監視"],
  ["Stop watching pull request", "プルリクエストの監視を停止"], ["Create issue", "イシューを作成"],
  ["Comment on issue", "イシューにコメント"], ["Change issue state", "イシューの状態を変更"],
  ["Link issue", "イシューをリンク"], ["Unlink issue", "イシューのリンクを解除"],
  ["Save scheduled task", "スケジュール済みタスクを保存"], ["Delete scheduled task", "スケジュール済みタスクを削除"],
] as const;

function PullRequestPreferences({ workspace, save }: { workspace: Workspace; save: SaveSettings }) {
  const prefs = workspace.threadPullRequestPreferences;
  const set = (patch: NonNullable<WorkspacePatch["threadPullRequestPreferences"]>) =>
    workspaceSave(save, { threadPullRequestPreferences: patch });
  const days = prefs?.inactivityDays;
  const inactiveTitle = t("Auto-settle inactive threads", "非アクティブなスレッドを自動で整理");
  return <>
    <Section title={t("Pull requests", "プルリクエスト")}>
      {prFields.map(([key, fallback, id, en, ja, details, detailsJA]) => {
        const label = t(en, ja);
        const value = prefs?.[key] ?? fallback;
        return <Row key={id} title={label} description={t(details, detailsJA)} id={id}
          reset={value !== fallback ? () => void set({ [key]: fallback }) : undefined}>
          <Toggle label={label} value={value} onChange={value => void set({ [key]: value })}/>
        </Row>;
      })}
      <Row title={inactiveTitle} id="auto-settle-inactive-threads" description={t(
        "Move threads to Settled after a period without activity.", "一定期間アクティビティのないスレッドを整理します。")}
        reset={days != null ? () => void set({ inactivityDays: null }) : undefined}>
        <Toggle label={inactiveTitle} value={days != null} onChange={value => void set({ inactivityDays: value ? 7 : null })}/>
      </Row>
      {days != null && <Row title={t("Days before auto-settle", "自動整理までの日数")}>
        <DraftField type="number" label={t("Days before auto-settle", "自動整理までの日数")} value={String(days)}
          min={1} max={90} onSave={value => set({ inactivityDays: Number(value) })}/>
      </Row>}
    </Section>
    <Section title={t("Watched pull request changes", "監視中のプルリクエストの変更")} id="pull-request-watch-reactions">
      {watchEvents.map(([event, en, ja]) => {
        const label = t(en, ja);
        const choices: (readonly [NonNullable<WatchReactions[typeof event]>, string])[] = [
          ["ignore", t("Do nothing", "何もしない")], ["report", t("Report", "報告する")],
        ];
        if (event !== "closed" && event !== "passedChecks") choices.push(["act", t("Fix automatically", "自動で修正する")]);
        const configured = prefs?.watchReactions?.[event];
        const fallback = defaultWatchReactions[event];
        const selected = choices.some(([value]) => value === configured) ? configured ?? fallback : fallback;
        return <Row title={label} key={event} reset={selected !== fallback ?
          () => void set({ watchReactions: { [event]: fallback } }) : undefined}>
          <Choice label={label} value={selected} choices={choices}
            onChange={reaction => void set({ watchReactions: { [event]: reaction } })}/>
        </Row>;
      })}
    </Section>
    <Section title={t("Tool approvals", "ツールの承認")} id="tool-approvals">
      {appToolNames.map((name, i) => {
        const translated = approvalLabels[i];
        const title = translated ? t(translated[0], translated[1]) : name;
        const asks = !workspace.toolsWithoutApproval?.includes(name);
        return <Row title={title} description={name} key={name}
          reset={!asks ? () => void save({ action: "toolApproval", name, asks: true }) : undefined}>
          <Toggle label={title} value={asks} onChange={asks => void save({ action: "toolApproval", name, asks })}/>
        </Row>;
      })}
    </Section>
  </>;
}

export function ThreadsSettings({ workspace, project, save, providerInvoke, providerID }: {
  workspace: Workspace; project?: Project; save: SaveSettings; providerInvoke?: ProviderInvoke; providerID?: string;
}) {
  const entries = useProviders(providerInvoke);
  const defaults = workspace.threadTitles ?? defaultThreadTitles;
  const set = (patch: WorkspacePatch) => workspaceSave(save, patch);
  const scoped = (projectPatch: ProjectPatch, workspacePatch: WorkspacePatch) => project ?
    save({ action: "project", projectID: project.id, patch: projectPatch }) : set(workspacePatch);
  const mode = project ? projectEnvironment(project) ?? "" : workspaceEnvironment(workspace);
  const baseLabel = t("New worktree base", "新規ワークツリーの起点");
  const remote = t("Remote", "リモート");
  const local = t("Local", "ローカル");
  const inheritedBase = worktreesStartFromRemote(workspace) ? remote : local;
  const base = project && project.newWorktreesStartFromRemote == null ? ""
    : worktreesStartFromRemote(workspace, project) ? "remote" : "local";
  const streaming = project?.responseStreamingMode ?? (project ? "" : workspace.responseStreamingMode ?? "paragraph");
  const modelPriority = workspace.newThreadModelPriority ?? "lastPicked";
  const generation = t("Text generation", "テキスト生成");
  return <>
    {!project && <Section title={t("New projects", "新規プロジェクト")}>
      <Row title={t("Add project starts in", "プロジェクト追加の開始フォルダ")} id="add-project-starts-in"
        description={t("Leave empty to start in the home directory.", "空欄のままにするとホームフォルダから選択を開始します。")}
        reset={workspace.addProjectBaseDirectory ? () => void set({ addProjectBaseDirectory: "" }) : undefined}>
        <DraftField label={t("Add project starts in", "プロジェクト追加の開始フォルダ")}
          value={workspace.addProjectBaseDirectory ?? ""} placeholder="~/" path
          onSave={addProjectBaseDirectory => set({ addProjectBaseDirectory })}/>
      </Row>
    </Section>}
    <Section title={t("New threads", "新規スレッド")}>
      <DefaultModel workspace={workspace} project={project} invoke={providerInvoke}/>
      {!project && <Row title={t("Start new threads with", "新規スレッドで使うモデル")} id="new-thread-model"
        description={t("Choose which model takes priority when opening a draft.", "下書きを開くときに優先するモデルを選択します。")}
        reset={modelPriority === "project" ? () => void set({ newThreadModelPriority: null }) : undefined}>
        <Choice label={t("Start new threads with", "新規スレッドで使うモデル")}
          value={modelPriority} choices={[["lastPicked", t("Last picked model", "最後に選択したモデル")],
            ["project", t("Project default", "プロジェクトの既定値")]]}
          onChange={newThreadModelPriority => void set({ newThreadModelPriority })}/>
      </Row>}
      <Row title={t("New thread mode", "新規スレッドのモード")} id="new-threads"
        description={t("Choose where new threads start. A CoW worktree shares ignored files such as node_modules and .env with the project folder.",
          "新規スレッドを開始する環境を選びます。CoW では、node_modules や .env など Git の管理外のファイルもプロジェクトのフォルダと共有します。")}
        reset={(project?.threadEnvMode || (!project && workspace.defaultThreadEnvMode)) ?
          () => void scoped({ threadEnvMode: null }, { defaultThreadEnvMode: null }) : undefined}>
        <Choice label={t("New thread mode", "新規スレッドのモード")} value={mode}
          choices={[...(project ? [["", t("Use workspace default", "ワークスペースの既定値を使用")]] as const : []),
            ["local", t("Local", "ローカル")], ["worktree", t("New worktree", "新規ワークツリー")],
            ["cow", t("New worktree (CoW)", "新規ワークツリー（CoW）")]]}
          onChange={value => void scoped({ threadEnvMode: value || null }, { defaultThreadEnvMode: value || null })}/>
      </Row>
      {newThreadsUseWorktree(workspace, project) && <Row title={baseLabel} id="worktree-base"
        description={t("Remote uses the tracked branch when available and falls back to the local branch.",
          "リモートを選ぶと、追跡先のブランチがある場合はそこから、ない場合はローカルブランチから開始します。")}
        reset={(project ? base !== "" : base === "local") ?
          () => void scoped({ newWorktreesStartFromRemote: null }, { newWorktreesStartFromRemote: true }) : undefined}>
        <Choice label={baseLabel} value={base}
          choices={[...(project ? [["", t(`Default (${inheritedBase})`, `既定値（${inheritedBase}）`)]] as const : []),
            ["remote", remote], ["local", local]]}
          onChange={value => void scoped({ newWorktreesStartFromRemote: value ? value === "remote" : null },
            { newWorktreesStartFromRemote: value === "remote" })}/>
      </Row>}
    </Section>
    {project && providerInvoke && <div id="project-permissions" tabIndex={-1}><ProjectPermissionsSettings
      workspace={workspace} projectID={project.id} providerID={providerID} invoke={providerInvoke}/></div>}
    {!project && <>
      <SnoozeSettings options={workspace.snoozeOptions ?? defaultSnoozeOptions} save={save} />
      <PullRequestPreferences workspace={workspace} save={save} />
    </>}
    <Section title={generation}>
      <Row title={t("Response streaming", "応答のストリーミング")} id="response-streaming"
        description={t("Choose when replies appear while the agent writes.", "エージェントが応答を書くときの表示方法を選びます。")}
        reset={(project?.responseStreamingMode || (!project && workspace.responseStreamingMode)) ?
          () => void scoped({ responseStreamingMode: null }, { responseStreamingMode: null }) : undefined}>
        <Choice label={t("Response streaming", "応答のストリーミング")} value={streaming}
          choices={[...(project ? [["", t("Use workspace default", "ワークスペースの既定値を使用")]] as const : []),
            ["paragraph", t("Paragraph by paragraph", "段落ごとに表示")], ["turn", t("Whole turn", "応答をまとめて表示")]]}
          onChange={value => void scoped({ responseStreamingMode: value || null }, { responseStreamingMode: value || null })}/>
      </Row>
      {!project && <>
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
      </>}
    </Section>
  </>;
}

export function SourceControlSettings({ workspace, save, providerInvoke }: {
  workspace: Workspace; save: SaveSettings; providerInvoke?: ProviderInvoke;
}) {
  const entries = useProviders(providerInvoke);
  const commits = workspace.commitWriting ?? defaultCommitWriting;
  const guides = workspace.pullRequestGuide ?? defaultPullRequestGuide;
  const set = (patch: WorkspacePatch) => workspaceSave(save, patch);
  const style = t("Commit and pull request writing", "コミットとプルリクエストの文章作成");
  const instructions = t("Custom commit and pull request instructions", "コミットとプルリクエストのカスタム指示");
  const reviewInstructions = t("Review guide instructions", "レビューガイドの指示");
  return <>
    <Section title={t("Commits & pull requests", "コミットとプルリクエスト")}>
      <Row title={style} id="commit-writing-style" reset={commits.style !== "repo_conventions" || commits.customInstructions ?
        () => void set({ commitWriting: { style: "repo_conventions", customInstructions: "" } }) : undefined}>
        <Choice className="w-56" label={style} value={commits.style}
          choices={[["repo_conventions", t("Repository conventions", "リポジトリの規約")],
            ["conventional_commits", "Conventional Commits"], ["custom", t("Custom instructions", "カスタム指示")]]}
          onChange={style => void set({ commitWriting: { style } })}/>
      </Row>
      {commits.style === "custom" && <div className="settings-form-field">
        <DraftField label={instructions} value={commits.customInstructions} multiline
          placeholder={t("Keep commit subjects under 60 characters.", "コミット件名を60文字以内にする。")}
          onSave={customInstructions => set({ commitWriting: { customInstructions } })}/>
      </div>}
      {providerInvoke && <AuxiliaryModel title={t("Source control writer model", "ソース管理の文章を生成するモデル")}
        id="source-control-writer-model" description={t("Use the thread’s model by default.", "既定ではスレッドのモデルを使用します。")}
        entries={entries} workspace={workspace} model={workspace.commitWriting?.writerModel}
        onChange={writerModel => void set({ commitWriting: { writerModel } })}/>}
    </Section>
    <Section title={t("Review guides", "レビューガイド")}>
      <Row title={t("Enable review guides", "レビューガイドを有効にする")} id="review-guides"
        description={t("Add a Guide tab to pull requests. The model runs when you write or rewrite a guide.",
          "プルリクエストにガイドタブを追加します。ガイドの生成と更新にモデルを使います。")}>
        <Toggle label={t("Enable review guides", "レビューガイドを有効にする")} value={guides.isEnabled}
          onChange={isEnabled => void set({ pullRequestGuide: { isEnabled } })}/>
      </Row>
      {guides.isEnabled && <>
        {providerInvoke && <AuxiliaryModel title={t("Review guide model", "レビューガイドを生成するモデル")}
          description={t("Use the active model by default.", "既定では現在のモデルを使用します。")}
          entries={entries} workspace={workspace} model={workspace.pullRequestGuide?.model} excludeCopilot onChange={model => void set({ pullRequestGuide: { model } })}/>}
        <div className="settings-form-field">
          <label>{reviewInstructions}</label>
          <DraftField label={reviewInstructions} value={guides.instructions} multiline
            onSave={instructions => set({ pullRequestGuide: { instructions } })}/>
        </div>
      </>}
    </Section>
  </>;
}
