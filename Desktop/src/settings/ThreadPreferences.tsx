import { ChevronLeft, ChevronRight, CircleDot, GitMerge, GitPullRequest, Timer, type LucideIcon } from "lucide-react";
import type { Workspace } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Choice, DraftField, Row, Toggle } from "./components";
import { appToolNames, defaultSnoozeOptions, defaultWatchReactions, type SettingsRequest, type WatchReactions } from "./contract";
import { SnoozeSettings } from "./SnoozeSettings";
import { ThreadSection } from "./ThreadSettingRow";
import type { SaveSettings } from "./WorkspaceSettings";

type Props = { workspace: Workspace; save: SaveSettings; anchor?: string; go: (anchor: string) => void };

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

const groups = [
  ["pr", GitPullRequest, "PRs and CI", "PR の作成・レビューと CI", 0, 6],
  ["links", GitMerge, "PR links, watches and guides", "PR のリンク・監視とレビューガイド", 6, 13],
  ["issues", CircleDot, "Issues", "イシュー", 13, 18],
  ["tasks", Timer, "Scheduled tasks", "スケジュール済みタスク", 18, appToolNames.length],
] as const;

function LinkRow({ icon: Icon, title, summary, open }: {
  icon: LucideIcon; title: string; summary: string; open: () => void;
}) {
  return <button type="button" aria-label={title} className="flex w-full cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-left text-sm hover:bg-accent" onClick={open}>
    <Icon className="size-4 shrink-0 text-muted-foreground"/><span className="min-w-0 flex-1">{title}</span>
    <span className="text-xs text-muted-foreground tabular-nums">{summary}</span><ChevronRight className="size-3.5 shrink-0 text-muted-foreground"/>
  </button>;
}

function Back({ title, onClick }: { title: string; onClick: () => void }) {
  return <Button size="xs" variant="ghost-muted" className="ms-1 self-start" onClick={onClick}>
    <ChevronLeft/>{t("Back to " + title, title + "に戻る")}
  </Button>;
}

export function ToolApprovals({ workspace, save, anchor, go }: Props) {
  const selected = groups.find(([key]) => anchor === "approvals-" + key);
  const asks = (name: typeof appToolNames[number]) => !workspace.toolsWithoutApproval?.includes(name);
  if (!selected) return <ThreadSection title={t("Tool approvals", "ツールの承認")} id="tool-approvals" links>
    {groups.map(([key, icon, en, ja, first, end]) => {
      const count = appToolNames.slice(first, end).filter(asks).length;
      return <LinkRow key={key} icon={icon} title={t(en, ja)}
        summary={t(`Ask for ${count} of ${end - first}`, `${count} / ${end - first} 件で確認`)} open={() => go("approvals-" + key)}/>;
    })}
  </ThreadSection>;
  const [, , en, ja, first, end] = selected;
  return <>
    <Back title={t("Permissions", "権限")} onClick={() => go("tool-approvals")}/>
    <ThreadSection title={t(en, ja)} id={anchor}>
      <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">{t("Ask for approval before running the enabled actions.", "オンにした操作は実行前に承認を求めます。")}</p>
      {appToolNames.slice(first, end).map((name, i) => {
        const translated = approvalLabels[first + i];
        const title = translated ? t(translated[0], translated[1]) : name;
        return <Row title={title} description={name} key={name}
          reset={!asks(name) ? () => void save({ action: "toolApproval", name, asks: true }) : undefined}>
          <Toggle label={title} value={asks(name)} onChange={value => void save({ action: "toolApproval", name, asks: value })}/>
        </Row>;
      })}
    </ThreadSection>
  </>;
}

type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];
export function ThreadPreferences({ workspace, save, anchor, go, organize }: Props & { organize: boolean }) {
  const prefs = workspace.threadPullRequestPreferences;
  const set = (patch: NonNullable<WorkspacePatch["threadPullRequestPreferences"]>) =>
    save({ action: "workspace", patch: { threadPullRequestPreferences: patch } });
  const days = prefs?.inactivityDays;
  const inactiveTitle = t("Auto-settle inactive threads", "非アクティブなスレッドを自動で整理");
  const snooze = workspace.snoozeOptions ?? defaultSnoozeOptions;
  const reactions = t("Watched pull request changes", "監視中のプルリクエストの変更");
  if (anchor === "snooze-options") return <>
    <Back title={t("Organization", "整理")} onClick={() => go("organize")}/>
    <SnoozeSettings options={snooze} save={save}/>
  </>;
  if (anchor === "pull-request-watch-reactions") return <>
    <Back title={t("Pull requests", "PR")} onClick={() => go("pr")}/>
    <ThreadSection title={reactions} id={anchor}>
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
    </ThreadSection>
  </>;
  return <>
    <ThreadSection title={organize ? t("Auto-settle", "自動整理") : t("Pull requests", "プルリクエスト")}>
      {prFields.filter(([key]) => (key === "settleOnMerge" || key === "keepPullRequests") === organize).map(([key, fallback, id, en, ja, details, detailsJA]) => {
        const label = t(en, ja);
        const value = prefs?.[key] ?? fallback;
        return <Row key={id} title={label} description={t(details, detailsJA)} id={id}
          reset={value !== fallback ? () => void set({ [key]: fallback }) : undefined}>
          <Toggle label={label} value={value} onChange={value => void set({ [key]: value })}/>
        </Row>;
      })}
      {organize && <Row title={inactiveTitle} id="auto-settle-inactive-threads" description={t(
        "Move threads to Settled after a period without activity.", "一定期間アクティビティのないスレッドを整理します。")}
        reset={days != null ? () => void set({ inactivityDays: null }) : undefined}>
        <Toggle label={inactiveTitle} value={days != null} onChange={value => void set({ inactivityDays: value ? 7 : null })}/>
      </Row>}
      {organize && days != null && <Row title={t("Days before auto-settle", "自動整理までの日数")}>
        <DraftField type="number" label={t("Days before auto-settle", "自動整理までの日数")} value={String(days)}
          min={1} max={90} onSave={value => set({ inactivityDays: Number(value) })}/>
      </Row>}
    </ThreadSection>
    {organize ? <ThreadSection title={t("Snooze", "スヌーズ")} links>
      <LinkRow icon={Timer} title={t("Snooze options", "スヌーズの候補")} summary={t(String(snooze.length), snooze.length + "件")} open={() => go("snooze-options")}/>
    </ThreadSection> : <ThreadSection title={t("Watching", "監視")} links>
      <LinkRow icon={GitPullRequest} title={reactions} summary={t("5 options", "5項目")} open={() => go("pull-request-watch-reactions")}/>
    </ThreadSection>}
  </>;
}
