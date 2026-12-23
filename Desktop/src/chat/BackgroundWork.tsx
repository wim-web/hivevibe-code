import { Bot, Radio, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { WorkspaceResponse } from "../commands";
import type { Conversation, ThreadState } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { useElapsed } from "./useElapsed";
import { ChatDialog } from "./ChatDialog";

type Tasks = NonNullable<ThreadState["backgroundTasks"]>;
export type ReadBackgroundOutput = (taskID: string) => Promise<WorkspaceResponse>;

interface BackgroundWorkOptions {
  tasks: Tasks;
  readOutput?: ReadBackgroundOutput;
  onStop?: () => Promise<void> | void;
  subagents?: Conversation[];
  onOpenSubagent?: (id: string) => void;
}

export function useBackgroundWork({ tasks, readOutput, onStop, subagents = [], onOpenSubagent }: BackgroundWorkOptions) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const active = !!(tasks.length || subagents.length);
  useEffect(() => {
    if (!active) {
      setOpen(false);
      setError("");
    }
  }, [active]);

  async function stop() {
    if (stopping || !onStop) return;
    setError("");
    setStopping(true);
    try { await onStop(); }
    catch (failure) {
      setError(failure instanceof Error ? failure.message : t("Could not stop background work.", "バックグラウンド作業を停止できませんでした。"));
    } finally { setStopping(false); }
  }

  const stopLabel = t("Stop background work", "バックグラウンド作業を停止");
  const dialog = active && open && (
    <ChatDialog title={t("Background work", "バックグラウンド作業")} onClose={() => setOpen(false)}
      actions={onStop && <Button type="button" variant="outline" onClick={stop} disabled={stopping}>{stopLabel}</Button>}>
      {subagents.map(child => <section className="hvc-thread-background-task" key={child.id}>
        <h3><Bot size={14} />{child.title}<small>{t("Waiting", "待機中")}</small></h3>
        {child.providerSubagent?.progress && <p>{child.providerSubagent.progress}</p>}
        <Button type="button" variant="outline" onClick={() => {
          setOpen(false);
          onOpenSubagent?.(child.id);
        }}>{t("Open subagent", "サブエージェントを開く")}</Button>
      </section>)}
      {tasks.map(task => <section className="hvc-thread-background-task" key={task.id}>
        <h3>{task.kind === "monitor" ? <Radio size={14} /> : <Terminal size={14} />}
          {task.label && task.label !== task.command ? task.label : task.kind === "monitor" ? t("Monitor", "監視") : t("Command", "コマンド")}
          <TaskStatus startedAt={task.startedAt} /></h3>
        {task.command && <pre>{task.command}</pre>}
        {task.outputFile && readOutput && <TaskOutput taskID={task.id} readOutput={readOutput} />}
      </section>)}
      {error && <p role="alert">{error}</p>}
    </ChatDialog>
  );
  return { showDetails: () => setOpen(true), stop, stopping, stopLabel, dialog, error: active && !open && error, canStop: !!onStop };
}

export function BackgroundControls({ tasks, work }: { tasks: Tasks; work: ReturnType<typeof useBackgroundWork> }) {
  const first = tasks[0];
  if (!first) return null;
  const summary = tasks.length === 1
    ? first.label || first.command || (first.kind === "monitor" ? t("Monitor", "監視") : t("Command", "コマンド"))
    : t(`Running ${tasks.length} background tasks`, `バックグラウンドで${tasks.length}件実行中`);
  const details = t("Show background work details", "バックグラウンド作業の詳細を表示");
  return <div className="flex min-w-0 flex-1 basis-40 items-center gap-1 text-xs text-muted-foreground">
    <Terminal size={14} className="shrink-0" />
    <span className="min-w-0 flex-1 truncate" title={summary}>{summary}</span>
    <Button size="xs" variant="ghost-muted" aria-label={details} title={details} onClick={work.showDetails}>{t("Details", "詳細")}</Button>
    {work.canStop && <Button size="xs" variant="ghost-destructive" aria-label={work.stopLabel} title={work.stopLabel}
      disabled={work.stopping} onClick={work.stop}>{work.stopping ? t("Stopping…", "停止中…") : t("Stop", "停止")}</Button>}
  </div>;
}

function TaskStatus({ startedAt }: { startedAt?: number }) {
  const elapsed = useElapsed(startedAt);
  return <small>{t("Running", "実行中")}{startedAt !== undefined && " · " + elapsed}</small>;
}

function TaskOutput({ taskID, readOutput }: { taskID: string; readOutput: ReadBackgroundOutput }) {
  const [text, setText] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const output = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let active = true;
    let loading = false;
    const read = () => {
      if (loading) return;
      loading = true;
      void readOutput(taskID).then(response => {
        if (active && response.type === "output") {
          setText(response.text);
          setUnavailable(false);
        }
      }).catch(() => { if (active) setUnavailable(true); }).finally(() => { loading = false; });
    };
    read();
    const interval = window.setInterval(read, 500);
    return () => { active = false; window.clearInterval(interval); };
  }, [taskID, readOutput]);
  useEffect(() => { if (output.current) output.current.scrollTop = output.current.scrollHeight; }, [text]);
  return text ? <pre className="hvc-thread-background-output" ref={output}>{text}</pre>
    : unavailable ? <p>{t("Task output is unavailable.", "作業の出力を取得できません。")}</p> : null;
}
