import { orderedProjects } from "../workspace/project-order";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, Bot, CalendarClock, ChevronRight, GitBranch, History, PanelLeftOpen, Pencil, Play, Plus, Square, Trash2 } from "lucide-react";
import type { Project, Snapshot } from "../domain";
import type { ProviderInvoke } from "../providers/contract";
import { Badge } from "../ui/badge";
import { t } from "../i18n";
import { boundThread, isTaskProject, terminal, type AutomationTask, type DelegatedTask, type TaskRequest } from "./contract";
import { childStatus, destinationLabel, draftForTask, formatDate, stageLabel, statusLabel, taskSchedule, taskTiming } from "./format";
import { runStatusOf } from "./schedule";
import { TaskEditor, TaskModelPicker, type TaskInvoke } from "./TaskEditor";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Switch } from "../ui/switch";
import { SettingsGroup } from "../ui/SettingsGroup";
import { Button } from "../ui/button";
import "./tasks.css";

export type { TaskInvoke } from "./TaskEditor";

type TaskContext = {
  snapshot: Snapshot;
  invoke: TaskInvoke;
  openThread(threadID: string): void;
};

type ScheduledTasksProps = TaskContext & {
  provider: ProviderInvoke;
  taskID?: string;
  preferredProject?: string;
  navigation?: { select(taskID?: string): void; showSidebar?: () => void };
};

type ThreadTasksProps = TaskContext & {
  threadID: string;
  openScheduledTask?(taskID: string): void;
  openExternal?(url: string): void;
  showChildren?: boolean;
};

const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const findThread = (snapshot: Snapshot, id: string | undefined) => snapshot.workspace.projects
  .flatMap((project) => project.detached ? [] : project.conversations).find((thread) => thread.id === id && !thread.archived);
const hasGitHub = (task: AutomationTask) => "github" in task.trigger;
const lastRun = (snapshot: Snapshot, task: AutomationTask) => {
  const run = findThread(snapshot, task.lastThreadID)?.automationRun;
  return run?.taskID === task.id ? run : undefined;
};
const taskStatus = (snapshot: Snapshot, task: AutomationTask) => {
  const run = lastRun(snapshot, task);
  return task.lastRunStatus ?? (run ? runStatusOf(run.stage) : "never");
};

function TaskIcon({ status }: { status: string }) {
  return <span className="tasks-entry-icon" aria-label={statusLabel(status)}>
    <CalendarClock size={17} aria-hidden="true"/><span className="tasks-status-dot" data-status={status}/>
  </span>;
}

function TaskSwitch({ task, pending, change }: { task: AutomationTask; pending?: boolean; change(): void }) {
  const label = task.enabled ? t(`Pause ${task.title}`, `${task.title} を一時停止`) : t(`Resume ${task.title}`, `${task.title} を再開`);
  return <Switch nativeButton render={<button type="button" />} checked={task.enabled} aria-label={label} title={label}
    disabled={pending} onCheckedChange={change} />;
}

function useTaskAction(invoke: TaskInvoke) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function perform(request: TaskRequest) {
    setPending(true);
    setError("");
    try { return await invoke(request); }
    catch (reason) { setError(messageOf(reason)); }
    finally { setPending(false); }
  }
  return { error, pending, perform };
}

export default function ScheduledTasks({ snapshot, invoke, provider, openThread, taskID, preferredProject, navigation }: ScheduledTasksProps) {
  const [settingsSelection, setSettingsSelection] = useState(taskID);
  const selected = navigation ? taskID : settingsSelection;
  const select = navigation?.select ?? setSettingsSelection;
  const [editor, setEditor] = useState<AutomationTask | "new">();
  const [deleting, setDeleting] = useState(false);
  const [runtimeErrors, setRuntimeErrors] = useState<Record<string, string>>({});
  const action = useTaskAction(invoke);
  const tasks = snapshot.workspace.automationTasks ?? [];
  const projects = orderedProjects(snapshot.workspace).filter(isTaskProject);
  const task = tasks.find(({ id }) => id === selected);
  useEffect(() => { setSettingsSelection(taskID); setEditor(undefined); setDeleting(false); }, [taskID]);
  useEffect(() => {
    let live = true;
    function read() {
      void invoke({ kind: "errors" }).then((response) => {
        if (live && response.kind === "errors") setRuntimeErrors(response.errors);
      }, () => {});
    }
    read();
    const timer = setInterval(read, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [invoke]);
  const toggle = (task: AutomationTask) => { void action.perform({ kind: "enable", taskID: task.id, enabled: !task.enabled }); };

  const form = editor && <TaskEditor key={editor === "new" ? "new" : editor.id} task={editor === "new" ? undefined : editor}
    workspace={snapshot.workspace} provider={provider} projects={projects} preferredProject={preferredProject ?? snapshot.workspace.selectedProject}
    invoke={invoke} close={() => setEditor(undefined)} saved={(saved) => { select(saved.id); setEditor(undefined); }}/>;
  const project = task && projects.find(({ id }) => id === task.projectID);
  const title = t("Scheduled tasks", navigation ? "スケジュール済みタスク" : "スケジュールタスク");
  const emptyPage = navigation && !tasks.length;
  const newTask = <Button variant={navigation ? "default" : "ghost-muted"} size={navigation ? "sm" : "xs"}
    data-testid="scheduled-tasks-new" disabled={!projects.length} onClick={() => setEditor("new")}>
    <Plus className={navigation ? "size-3.5" : "size-3"}/>{t("New task", "新しいタスク")}
  </Button>;
  return <section className="tasks-page" data-testid={navigation ? "scheduled-tasks-page" : undefined}
    data-standalone={!!navigation || undefined} aria-label={title}>
    {form}
    <header className={task || navigation ? "tasks-header" : "flex min-h-7 items-center justify-between gap-3 px-3 sm:px-4"}>
      {navigation?.showSidebar && <Button size="icon-sm" variant="ghost-muted" className="tasks-show-sidebar" onClick={navigation.showSidebar}
        aria-label={t("Show sidebar", "サイドバーを表示")}><PanelLeftOpen /></Button>}
      {task ? <>
        <Button variant="ghost" size="sm" className="tasks-back" data-testid="scheduled-tasks-back"
          onClick={() => { select(undefined); setDeleting(false); }}>
          <ArrowLeft size={14}/><span>{title}</span>
        </Button>
        <span aria-hidden="true" className="tasks-muted tasks-separator">/</span>
        <h2 title={task.title}>{task.title}</h2>
        <div className="tasks-actions">
          <Button variant="ghost" size="icon-sm" className="icon" title={t("Edit task", "タスクを編集")} aria-label={t("Edit task", "タスクを編集")}
            disabled={action.pending} onClick={() => setEditor(task)}><Pencil size={15}/></Button>
          {!hasGitHub(task) && <Button variant="ghost" size="icon-sm" className="icon" title={t("Run now", "今すぐ実行")} aria-label={t("Run now", "今すぐ実行")}
            disabled={action.pending || taskStatus(snapshot, task) === "running"} onClick={() => { void action.perform({ kind: "run", taskID: task.id }); }}><Play size={15}/></Button>}
          <TaskSwitch task={task} pending={action.pending} change={() => toggle(task)}/>
        </div>
      </> : <>
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        {!emptyPage && newTask}
      </>}
    </header>
    <div key={task ? "detail-" + task.id : "list"} className={task || navigation ? "tasks-body" : "mt-2.5"}>
      {action.error && <p role="alert" className="tasks-error">{action.error}</p>}
      {task ? <>
        <TaskDetail key={task.id} task={task} snapshot={snapshot} project={project} provider={provider} invoke={invoke} openThread={openThread}
          runtimeError={runtimeErrors[task.id]} />
        <div className="tasks-delete">
          {deleting ? <>
            <div><strong>{t("Delete this scheduled task?", "このタスクを削除しますか？")}</strong><p>{task.title}</p></div>
            <div className="tasks-actions">
              <button onClick={() => setDeleting(false)} disabled={action.pending}>{t("Cancel", "キャンセル")}</button>
              <button className="tasks-danger" disabled={action.pending} onClick={() => {
                void action.perform({ kind: "delete", taskID: task.id }).then((response) => {
                  if (response) { setDeleting(false); select(undefined); }
                });
              }}>{t("Delete", "削除")}</button>
            </div>
          </> : <button className="tasks-danger" onClick={() => setDeleting(true)}><Trash2 size={14}/>{t("Delete task", "タスクを削除")}</button>}
        </div>
      </> : emptyPage ? (
        <Empty size="compact" className="tasks-empty-page">
          <EmptyMedia variant="icon"><CalendarClock /></EmptyMedia>
          <EmptyHeader className="gap-1">
            <EmptyTitle>{t("No scheduled tasks yet", "まだタスクはありません")}</EmptyTitle>
            <EmptyDescription>{projects.length ? t(
              "While HiveVibe Code is open, prompts run on your schedule. Each run appears as a thread in the sidebar.",
              "HiveVibe Code の起動中に、指定した時刻や間隔でプロンプトを実行します。結果はサイドバーのスレッドで確認できます。"
            ) : t("Add a project to schedule your first task.", "タスクを作成するには、まずプロジェクトを追加してください。")}</EmptyDescription>
          </EmptyHeader>
          {newTask}
        </Empty>
      ) : <>
        <SettingsGroup>
          {!tasks.length && <div className="mx-auto flex w-full max-w-150 flex-col items-center gap-7 py-8 text-center [&_[data-slot=empty-media]]:mb-0">
            <EmptyMedia variant="icon"><CalendarClock /></EmptyMedia>
            <div className="flex max-w-120 flex-col gap-1.5">
              <h2 className="text-sm font-semibold text-foreground">{t("No scheduled tasks yet", "まだスケジュールタスクはありません")}</h2>
              <p className="text-balance text-sm text-muted-foreground">{t(
                "Tasks run a prompt on a schedule while HiveVibe Code is open. Each run appears in the sidebar as a thread.",
                "HiveVibe Code を起動している間、指定したスケジュールに沿ってプロンプトを実行します。実行時にはサイドバーにスレッドとして表示されます。"
              )}</p>
            </div>
          </div>}
          {tasks.map((item) => <div key={item.id} className="tasks-list-row">
            <button className="tasks-entry" onClick={() => select(item.id)}>
              <TaskIcon status={taskStatus(snapshot, item)}/>
              <span className="tasks-entry-content">
                <strong>{item.title}</strong>
                <small>{[projects.length > 1 && projects.find(({ id }) => id === item.projectID)?.title,
                  taskSchedule(item), !navigation && taskTiming(item)].filter(Boolean).join(" · ")}</small>
                {navigation && <small className="tasks-timing">
                  {item.enabled && item.nextRunAt != null && t("Next run ", "次回 ")}{taskTiming(item)}
                </small>}
                {runtimeErrors[item.id] && <small className="tasks-error">{runtimeErrors[item.id]}</small>}
              </span>
              <ChevronRight size={14} className="tasks-muted"/>
            </button>
            <TaskSwitch task={item} pending={action.pending} change={() => toggle(item)}/>
          </div>)}
        </SettingsGroup>
        {tasks.length > 0 && <p className="tasks-muted tasks-footnote">{t("Tasks run while HiveVibe Code is open.", "HiveVibe Code を起動している間、タスクが実行されます。")}</p>}
      </>}
    </div>
  </section>;
}

function TaskDetail({ task, snapshot, project, provider, invoke, openThread, runtimeError }: {
  task: AutomationTask; snapshot: Snapshot; project?: Project; provider: ProviderInvoke; invoke: TaskInvoke;
  openThread(threadID: string): void; runtimeError?: string;
}) {
  const action = useTaskAction(invoke);
  const [edit, setEdit] = useState<Pick<AutomationTask, "modelSelection">>();
  const bound = findThread(snapshot, boundThread(task));
  const latest = lastRun(snapshot, task);
  return <>
    <dl className="tasks-card tasks-facts">
      <dt>{t("Project", "プロジェクト")}</dt><dd>{project?.title ?? t("Project unavailable", "プロジェクトを利用できません")}</dd>
      <dt>{t("Schedule", "スケジュール")}</dt><dd>{taskSchedule(task)}</dd>
      <dt>{t("Next run", "次回の実行")}</dt><dd>{taskTiming(task)}</dd>
      <dt>{t("Runs post to", "実行先")}</dt>
      <dd>{destinationLabel(task.threadMode)}{bound && <button className="tasks-text-button" onClick={() => openThread(bound.id)}>{bound.title}<ArrowUpRight size={13}/></button>}</dd>
      <dt>{t("Last run", "前回の実行")}</dt><dd>{latest ? stageLabel(latest.stage) : statusLabel(taskStatus(snapshot, task))}</dd>
      <dt>{t("Model", "モデル")}</dt>
      <dd>
        <TaskModelPicker workspace={snapshot.workspace} project={project} provider={provider} disabled={action.pending || !project}
          model={edit ? edit.modelSelection : task.modelSelection} change={modelSelection => setEdit({ modelSelection })}/>
        {edit && <div className="tasks-actions">
          <Button size="xs" variant="outline" disabled={action.pending} onClick={() => setEdit(undefined)}>{t("Cancel", "キャンセル")}</Button>
          <Button size="xs" disabled={action.pending} onClick={() => {
            void action.perform({ kind: "save", draft: draftForTask({ ...task, ...edit }) }).then(response => {
              if (response) setEdit(undefined);
            });
          }}>{t("Save model", "モデルを保存")}</Button>
        </div>}
        {edit && action.error && <p role="alert" className="tasks-error">{action.error}</p>}
      </dd>
    </dl>
    {(runtimeError || latest?.failure) && <p role="alert" className="tasks-error">{runtimeError ?? latest?.failure}</p>}
    <div className="tasks-section">
      <h3>{t("Prompt", "プロンプト")}</h3><div className="tasks-card tasks-prompt">{task.prompt}</div>
    </div>
    {task.fixPrompt && <div className="tasks-section">
      <h3>{t("Fix prompt after approval", "承認後の修正プロンプト")}</h3><div className="tasks-card tasks-prompt">{task.fixPrompt}</div>
    </div>}
    <div className="tasks-section">
      <h3>{t("Run history", "実行履歴")}</h3>
      <SettingsGroup className="tasks-history">
        {!task.runs?.length && <div className="flex items-center justify-center gap-2 px-4 py-6 text-sm text-muted-foreground">
          <History size={16} aria-hidden="true"/>{t("No runs yet", "実行履歴はありません")}
        </div>}
        {task.runs?.map((run) => {
          const thread = findThread(snapshot, run.threadID);
          const label = <>
            <span className="tasks-entry-content">
              <strong>{formatDate(run.startedAt)}</strong>
              {thread && <small>{thread.title}</small>}
              {run.failure && <span className="tasks-error text-xs wrap-anywhere">{run.failure}</span>}
            </span>
            <Badge variant={run.status === "succeeded" ? "success" : run.status === "failed" ? "error" : run.status === "running" ? "info" : "secondary"}>
              {statusLabel(run.status)}
            </Badge>
          </>;
          return <div key={run.id} className="tasks-list-row">
            {thread ? <button className="tasks-entry" onClick={() => openThread(thread.id)}>{label}<ArrowUpRight className="tasks-muted" size={14}/></button>
              : <div className="tasks-entry">{label}</div>}
          </div>;
        })}
      </SettingsGroup>
    </div>
  </>;
}

export function AutomationFixApproval({ snapshot, threadID, invoke }: Pick<ThreadTasksProps, "snapshot" | "threadID" | "invoke">) {
  const action = useTaskAction(invoke);
  const run = findThread(snapshot, threadID)?.automationRun;
  const busy = ["starting", "running", "stopping"].includes(snapshot.threads[threadID]?.phase ?? "");
  if (!run?.fixPrompt || !("waitingForApproval" in run.stage) || busy) return null;
  return <div className="tasks-card tasks-approval">
    <strong>{t("Run the configured fix?", "設定した修正を実行しますか？")}</strong>
    <div className="tasks-prompt">{run.fixPrompt}</div>
    {action.error && <p role="alert" className="tasks-error">{action.error}</p>}
    <div className="tasks-actions">
      <button disabled={action.pending} onClick={() => { void action.perform({ kind: "decideFix", threadID, runID: run.id, approved: false }); }}>{t("Decline", "却下")}</button>
      <button disabled={action.pending} className="primary" onClick={() => { void action.perform({ kind: "decideFix", threadID, runID: run.id, approved: true }); }}>{t("Approve", "承認")}</button>
    </div>
  </div>;
}

export function ThreadTasks(props: ThreadTasksProps) {
  const { snapshot, threadID, invoke, openScheduledTask, openThread, showChildren = true } = props;
  const action = useTaskAction(invoke);
  const thread = findThread(snapshot, threadID);
  if (!thread) return null;
  const tasks = snapshot.workspace.automationTasks?.filter((item) => boundThread(item) === threadID) ?? [];
  const ownTask = snapshot.workspace.delegatedTasks?.find((item) => item.childThreadID === threadID);
  const parent = findThread(snapshot, ownTask?.parentThreadID);
  const run = thread.automationRun;
  const scheduled = snapshot.workspace.automationTasks?.find((item) => item.id === run?.taskID);
  return <div className="tasks-thread">
    {action.error && <p role="alert" className="tasks-error">{action.error}</p>}
    {run && <div className="tasks-thread-summary">
      <TaskIcon status={runStatusOf(run.stage)}/>
      <span>{stageLabel(run.stage)}</span>
      {scheduled && openScheduledTask && <button className="tasks-text-button" onClick={() => openScheduledTask(scheduled.id)}>
        {t("Open automation", "自動化を開く")}<ArrowUpRight size={13}/>
      </button>}
      {run.failure && <span className="tasks-error">{run.failure}</span>}
    </div>}
    <AutomationFixApproval snapshot={snapshot} threadID={threadID} invoke={invoke}/>
    {tasks.length > 0 && <section className="tasks-section">
      <h3>{t("Automations", "自動化")}</h3>
      <div className="tasks-card">{tasks.map((item) => <div className="tasks-list-row" key={item.id}>
        <div className="tasks-entry">
          <TaskIcon status={taskStatus(snapshot, item)}/>
          <span className="tasks-entry-content">
            {openScheduledTask ? <button className="tasks-text-button" onClick={() => openScheduledTask(item.id)}>{item.title}</button>
              : <strong>{item.title}</strong>}
            <small>{taskSchedule(item)} · {taskTiming(item)}</small>
          </span>
          {!hasGitHub(item) && <button className="icon" aria-label={t("Run now", "今すぐ実行")} title={t("Run now", "今すぐ実行")}
            disabled={action.pending || taskStatus(snapshot, item) === "running"}
            onClick={() => { void action.perform({ kind: "run", taskID: item.id }); }}><Play size={14}/></button>}
        </div>
        <TaskSwitch task={item} pending={action.pending} change={() => { void action.perform({ kind: "enable", taskID: item.id, enabled: !item.enabled }); }}/>
      </div>)}</div>
    </section>}
    {(parent || thread.delegatedFrom) && <div className="tasks-thread-summary">
      {parent && <button className="tasks-text-button" onClick={() => openThread(parent.id)}><ArrowLeft size={14}/>{parent.title}</button>}
      {thread.delegatedFrom && <RemoteLink {...props} title={thread.delegatedFrom.title}/>}
    </div>}
    {showChildren && <DelegatedChildren {...props}/>}
  </div>;
}

function RemoteLink({ invoke, threadID, openExternal, childID, title }: Pick<ThreadTasksProps, "invoke" | "threadID" | "openExternal"> & {
  childID?: string; title: string;
}) {
  const action = useTaskAction(invoke);
  if (!openExternal) return null;
  return <>
    <button className="tasks-text-button" disabled={action.pending} onClick={() => {
      void action.perform({ kind: "remoteThreadLink", threadID, taskID: childID }).then((result) => {
        if (result?.kind === "link" && result.url) openExternal(result.url);
      });
    }}>{title}<ArrowUpRight size={14}/></button>
    {action.error && <span className="tasks-error" role="alert">{action.error}</span>}
  </>;
}

export function DelegatedChildren(props: ThreadTasksProps & { parentMessageID?: string; all?: boolean }) {
  const { snapshot, threadID, parentMessageID, all = true } = props;
  const tasks = snapshot.workspace.delegatedTasks?.filter((task) =>
    task.parentThreadID === threadID && (all && parentMessageID == null || task.parentMessageID === parentMessageID)) ?? [];
  if (!tasks.length) return null;
  return <div className="tasks-children" aria-label={t("Delegated tasks", "委任されたタスク")}>
    {tasks.map((task) => <ChildCard key={task.id} {...props} task={task}/>)}
  </div>;
}

function ChildCard({ task, snapshot, threadID, invoke, openThread, openExternal }: ThreadTasksProps & { task: DelegatedTask }) {
  const action = useTaskAction(invoke);
  const local = findThread(snapshot, task.childThreadID);
  const remote = task.remoteSnapshot?.child;
  const state = task.childThreadID ? snapshot.threads[task.childThreadID] : undefined;
  const status = !terminal(task.status) && (state?.toolApprovals?.length || state?.agentQuestions?.length) ? "waiting" : task.status;
  const model = task.remoteSnapshot?.executedModel ?? task.remoteRequest?.model ?? task.model.model;
  const provider = task.remoteSnapshot?.providerInstanceId ?? task.remoteRequest?.providerInstanceId ?? task.model.provider;
  const canStop = !terminal(status) && task.cancelRequestedAt == null;
  const result: ReactNode = task.summary
    ? <div className="tasks-prompt">{task.summary}</div>
    : state?.activity || state?.partial ? <div className="tasks-prompt tasks-muted">{state.activity || state.partial}</div> : null;
  return <details className="tasks-card tasks-child">
    <summary><Bot size={16}/><span className="tasks-entry-content"><strong>{task.title}</strong>
      <small>{[childStatus(status), model, task.isolation === "worktree" && t("Worktree", "ワークツリー")].filter(Boolean).join(" · ")}</small>
    </span><ChevronRight size={14} className="tasks-child-chevron"/></summary>
    <div className="tasks-child-body">
      <div className="tasks-child-detail"><span>{provider}</span>
        <span><GitBranch size={13}/>{task.isolation === "worktree" ? t("Separate worktree", "別のワークツリー") : t("Shared checkout", "共有チェックアウト")}</span>
      </div>
      {result}
      <div className="tasks-actions">
        {local && <button onClick={() => openThread(local.id)}>{t("Open child thread", "子スレッドを開く")}<ArrowUpRight size={14}/></button>}
        {remote && <RemoteLink invoke={invoke} threadID={threadID} openExternal={openExternal} childID={task.id}
          title={t(`Open on ${remote.label}`, `${remote.label} で開く`)}/>}
        {canStop && <button className="tasks-danger" disabled={action.pending} onClick={() => {
          void action.perform({ kind: "cancelChild", threadID, taskID: task.id });
        }}><Square size={12}/>{t("Stop subagent", "サブエージェントを停止")}</button>}
      </div>
      {action.error && <p role="alert" className="tasks-error">{action.error}</p>}
    </div>
  </details>;
}
