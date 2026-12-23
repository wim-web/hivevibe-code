import { Bot, ChevronDown, CornerLeftUp, GitFork, GitMerge, MessagesSquare, Quote, Square, Terminal } from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";
import { useBackgroundWork, type ReadBackgroundOutput } from "../chat/BackgroundWork";
import type { WorkspaceRequest } from "../commands";
import type { Conversation } from "../domain";
import { t } from "../i18n";
import { ProviderMark } from "../providers/ProviderMark";
import { terminal } from "../tasks/contract";
import { DelegatedChildren } from "../tasks/Tasks";
import { canMergeBack, threadRelations, threadRunning } from "./model";
import type { ThreadDetailsProps } from "./types";

type Invoke = (request: WorkspaceRequest) => Promise<boolean>;

export function DetailRow({ icon, children, detail, label, title, open, alternate, disabled }: {
  icon: ReactNode; children: ReactNode; detail?: ReactNode; label?: string; title?: string;
  open?: (event: MouseEvent<HTMLButtonElement>) => void; alternate?: () => void; disabled?: boolean;
}) {
  const content = <><span className="hvc-thread-detail-icon" aria-hidden="true">{icon}</span>
    <span className="hvc-thread-detail-label hvc-thread-ellipsis">{children}</span>{detail}</>;
  return open ? <button type="button" className="hvc-thread-detail-row" aria-label={label} title={title ?? label}
    disabled={disabled} onClick={open} onAuxClick={alternate && (event => {
      if (event.button === 1) { event.preventDefault(); alternate(); }
    })}>{content}</button>
    : <div className="hvc-thread-detail-row" aria-label={label} title={title}>{content}</div>;
}

export function ThreadLineage({ snapshot, thread, bridge, onOpenChildThread, invoke, disconnect }: ThreadDetailsProps & {
  invoke: Invoke; disconnect?: ReactNode;
}) {
  const { parent, forks, agentParent, nativeChildren, quoted, quoting } = threadRelations(snapshot, thread);
  const delegated = snapshot.workspace.delegatedTasks?.filter(task => task.parentThreadID === thread.id) ?? [];
  const localDelegatorID = snapshot.workspace.delegatedTasks?.find(task => task.childThreadID === thread.id)?.parentThreadID;
  const localDelegator = localDelegatorID && snapshot.workspace.projects.flatMap(project => project.detached ? [] : project.conversations)
    .find(item => item.id === localDelegatorID);
  const openThread = (threadID: string) => { void invoke({ action: "select", threadID }); };
  const openChild = (threadID: string, flipped: boolean) => {
    if (onOpenChildThread) onOpenChildThread(threadID, flipped);
    else openThread(threadID);
  };
  const active = nativeChildren.filter(child => nativeActive(child.providerSubagent?.status));
  const previous = nativeChildren.filter(child => !nativeActive(child.providerSubagent?.status));
  const running = active.length + delegated.filter(task => !terminal(task.status)).length;
  const agent = agentParent || localDelegator;

  if (!quoted && !quoting.length && !parent && !agent && !thread.delegatedFrom && !forks.length && !delegated.length && !nativeChildren.length && !disconnect) return null;
  return <section className="hvc-thread-detail-section" aria-label={t("Lineage", "派生元")}>
    <div className="hvc-thread-section-heading"><h3>{running ? t(`Lineage · ${running} running`, `派生元 · ${running} 件実行中`) : t("Lineage", "派生元")}</h3>{disconnect}</div>
    {thread.delegatedFrom && <RemoteOrigin thread={thread} invoke={invoke} tasks={bridge.tasks} />}
    {parent && <div className="hvc-thread-detail-split">
      <DetailRow icon={<CornerLeftUp size={14} />} label={t(`Open parent thread: ${parent.title}`, `親スレッドを開く：${parent.title}`)}
        open={() => openThread(parent.id)} disabled={parent.archived}>{parent.title}</DetailRow>
      <button type="button" className="icon hvc-thread-detail-split-action" disabled={!canMergeBack(snapshot, thread, parent)}
        aria-label={t(`Merge back to ${parent.title}`, `${parent.title} にマージバック`)}
        title={canMergeBack(snapshot, thread, parent) ? t(`Merge back to ${parent.title}`, `${parent.title} にマージバック`)
          : t("Complete a run in this fork before merging it back", "マージバックするには、このフォークで実行を完了してください")}
        onClick={() => { void invoke({ action: "mergeBack", threadID: thread.id }); }}><GitMerge size={14} /></button>
    </div>}
    {agent && <DetailRow icon={<CornerLeftUp size={14} />} label={t(`Open parent agent: ${agent.title}`, `親エージェントを開く：${agent.title}`)}
      open={() => openThread(agent.id)} disabled={agent.archived}>{agent.title}</DetailRow>}
    {quoted && <DetailRow icon={<CornerLeftUp size={14} />} label={t(`Open quoted thread: ${quoted.title}`, `引用元のスレッドを開く：${quoted.title}`)}
      open={() => openThread(quoted.id)} disabled={quoted.archived}>{quoted.title}</DetailRow>}
    {forks.map(fork => <DetailRow key={fork.id} icon={<GitFork size={14} />} label={t(`Open fork: ${fork.title}`, `フォークを開く：${fork.title}`)}
      open={() => openThread(fork.id)} disabled={fork.archived}>{fork.title}</DetailRow>)}
    {quoting.map(item => <DetailRow key={item.id} icon={<Quote size={14} />} open={() => openThread(item.id)} disabled={item.archived}
      label={t(`Open thread started from a quote: ${item.title}`, `引用から作成したスレッドを開く：${item.title}`)}>{item.title}</DetailRow>)}
    {active.map(child => <NativeChild key={child.id} child={child} open={flipped => openChild(child.id, flipped)} invoke={invoke} />)}
    <DelegatedChildren snapshot={snapshot} threadID={thread.id} invoke={bridge.tasks} openThread={id => openChild(id, false)}
      openExternal={url => { void invoke({ action: "external", url }); }} />
    {previous.length > 0 && <details className="hvc-thread-previous-agents">
      <summary><ChevronDown size={14} />{t("Previous agents", "以前のエージェント")} <small>{previous.length}</small></summary>
      {previous.map(child => <NativeChild key={child.id} child={child} open={flipped => openChild(child.id, flipped)} invoke={invoke} />)}
    </details>}
  </section>;
}

function RemoteOrigin({ thread, invoke, tasks }: { thread: Conversation; invoke: Invoke; tasks: ThreadDetailsProps["bridge"]["tasks"] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const origin = thread.delegatedFrom;
  if (!origin) return null;
  return <>
    <DetailRow icon={<CornerLeftUp size={14} />} disabled={busy} label={t(`Open parent agent: ${origin.title}`, `親エージェントを開く：${origin.title}`)}
      open={async () => {
        setBusy(true);
        setError(false);
        try {
          const response = await tasks({ kind: "remoteThreadLink", threadID: thread.id });
          if (response.kind === "link" && response.url) await invoke({ action: "external", url: response.url });
          else setError(true);
        } catch { setError(true); }
        finally { setBusy(false); }
      }}>{origin.title}</DetailRow>
    {error && <p role="alert" className="hvc-thread-error">{t("Could not open the parent thread.", "親スレッドを開けませんでした。")}</p>}
  </>;
}

function nativeActive(status: string | undefined) {
  return status === "pending" || status === "running" || status === "waiting";
}

function statusLabel(status: NonNullable<NonNullable<Conversation["providerSubagent"]>["status"]>) {
  const labels = {
    pending: ["Pending", "保留中"], running: ["Running", "実行中"], waiting: ["Waiting", "待機中"], idle: ["Idle", "待機中"],
    completed: ["Completed", "完了"], failed: ["Failed", "失敗"], cancelled: ["Cancelled", "キャンセル済み"], interrupted: ["Interrupted", "中断"],
  } as const;
  const [english, japanese] = labels[status];
  return t(english, japanese);
}

function NativeChild({ child, open, invoke }: { child: Conversation; open: (flipped: boolean) => void; invoke: Invoke }) {
  const [stopping, setStopping] = useState(false);
  const record = child.providerSubagent;
  if (!record) return null;
  const status = record.status ?? "interrupted";
  const working = nativeActive(status);
  const model = [record.model, record.effort].filter(Boolean).join(" · ");
  const snippet = working ? record.progress || record.prompt : record.result || record.progress || record.prompt;
  const details = [model, statusLabel(status), snippet].filter(Boolean).join("\n");
  return <div className="hvc-thread-detail-split">
    <DetailRow icon={record.provider ? <ProviderMark provider={record.provider} size={14} /> : <Bot size={14} />}
      label={t(`Open subagent: ${child.title}`, `サブエージェントを開く：${child.title}`)} title={details || child.title}
      open={event => open(event.metaKey || event.ctrlKey)} alternate={() => open(true)} disabled={child.archived}
      detail={<StatusDot active={working} failed={status === "failed"} label={statusLabel(status)} />}>
      {child.title}
    </DetailRow>
    {working && <button type="button" className="icon hvc-thread-detail-split-action" disabled={stopping}
      title={t("Stop subagent", "サブエージェントを停止")} aria-label={t(`Stop subagent: ${child.title}`, `サブエージェントを停止：${child.title}`)}
      onClick={async () => {
        setStopping(true);
        try { await invoke({ action: "stopChild", threadID: child.id }); }
        finally { setStopping(false); }
      }}><Square size={11} fill="currentColor" /></button>}
  </div>;
}

function StatusDot({ active, failed = false, label }: { active: boolean; failed?: boolean; label: string }) {
  return <span className="hvc-thread-detail-status" data-active={active} data-failed={failed} aria-label={label} title={label} />;
}

export function SideChatRows({ snapshot, thread, onOpenSideChat, invoke }: ThreadDetailsProps & { invoke: Invoke }) {
  if (!thread.sideChats?.length) return null;
  const count = thread.sideChats.filter(chat => threadRunning(snapshot.threads[chat.id])).length;
  return <section className="hvc-thread-detail-section" aria-label={t("Side chats", "サイドチャット")}>
    <div className="hvc-thread-section-heading"><h3>{count ? t(`Side chats · ${count} running`, `サイドチャット · ${count} 件実行中`)
      : t("Side chats", "サイドチャット")}</h3></div>
    {thread.sideChats.map(chat => {
      const active = threadRunning(snapshot.threads[chat.id]);
      return <DetailRow key={chat.id} icon={<MessagesSquare size={14} />} label={t(`Open side chat: ${chat.title}`, `サイドチャットを開く：${chat.title}`)}
        detail={<StatusDot active={active} label={active ? t("Running", "実行中") : t("Idle", "待機中")} />}
        open={() => {
          if (onOpenSideChat) onOpenSideChat(chat.id);
          else void invoke({ action: "openSide", threadID: thread.id, sideChatID: chat.id });
        }}>{chat.title}</DetailRow>;
    })}
  </section>;
}

export function BackgroundWork({ snapshot, thread, invoke, readOutput, onOpenChildThread }: Pick<ThreadDetailsProps, "snapshot" | "thread" | "onOpenChildThread"> & {
  invoke: Invoke; readOutput: ReadBackgroundOutput;
}) {
  const tasks = snapshot.threads[thread.id]?.backgroundTasks ?? [];
  const children = threadRelations(snapshot, thread).nativeChildren.filter(child => nativeActive(child.providerSubagent?.status));
  const { showDetails, stop, stopping, stopLabel, dialog } = useBackgroundWork({
    tasks, readOutput, subagents: children,
    onStop: async () => { await invoke({ action: "stopBackground", threadID: thread.id }); },
    onOpenSubagent: id => {
      if (onOpenChildThread) onOpenChildThread(id, false);
      else void invoke({ action: "select", threadID: id });
    },
  });
  if (!tasks.length && !children.length) return null;
  return <section className="hvc-thread-detail-section" aria-label={t("Background work", "バックグラウンド作業")}>
    <div className="hvc-thread-section-heading"><h3>{t("Background work", "バックグラウンド作業")}</h3>
      <button type="button" className="icon hvc-thread-detail-split-action" disabled={stopping}
        title={stopLabel} aria-label={stopLabel} onClick={() => { void stop(); }}><Square size={11} fill="currentColor" /></button>
    </div>
    <DetailRow icon={<Terminal size={14} />} label={t("Show background work details", "バックグラウンド作業の詳細を表示")}
      open={showDetails} detail={<span className="hvc-thread-detail-meta">{tasks.length + children.length}</span>}>
      {t("Details", "詳細")}
    </DetailRow>
    {dialog}
  </section>;
}
