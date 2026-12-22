import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { useEffect, useState } from "react";
import { modelSchema, type ModelSettings, type Project, type Workspace } from "../domain";
import { t } from "../i18n";
import { ModelPicker } from "../providers/ComposerControls";
import { type ProviderEntry, type ProviderInvoke, thinkingLevel } from "../providers/contract";
import { accountName, localModel, orderedModels, providerName } from "../providers/model";
import { Choice, DraftField, Row, Section, Toggle } from "./components";
import {
  defaultCommitWriting, defaultPullRequestGuide, type SettingsRequest,
} from "./contract";
import { z } from "zod";

export type SaveSettings = (request: SettingsRequest) => Promise<boolean>;
type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];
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

export function useProviders(invoke?: ProviderInvoke) {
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

export function AuxiliaryModel({ workspace, model, entries, title, description, id, onChange, excludeCopilot }: {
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
