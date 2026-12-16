import { actionError } from "../ui/actionError";
import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { t } from "../i18n";
import type { GitBranchChoices, GitInvoke, GitProgress, GitProgressPhase, GitStatus } from "./contract";

export interface GitControlProps {
  threadID: string;
  invoke: GitInvoke;
  revision?: string | number;
}

export function GitActivity({ label }: { label: string }) {
  return <span className="git-activity" role="status"><LoaderCircle size={14} aria-hidden="true" />{label}</span>;
}

const gitChanged = "hvc:git-changed";

export function announceGitChange(threadID: string) {
  window.dispatchEvent(new CustomEvent(gitChanged, { detail: threadID }));
}

export function errorMessage(error: unknown): string {
  return actionError(error) || t("Git action failed.", "Git 操作に失敗しました。");
}

async function status(threadID: string, invoke: GitInvoke): Promise<GitStatus> {
  const result = await invoke({ action: "status", threadID });
  if (result.action !== "status") throw new Error(t("Git status is unavailable.", "Git の状態を取得できません。"));
  return result.status;
}

async function branches(threadID: string, invoke: GitInvoke): Promise<GitBranchChoices> {
  const result = await invoke({ action: "branches", threadID });
  if (result.action !== "branches") throw new Error(t("Branch information is unavailable.", "ブランチの情報を取得できません。"));
  return result.choices;
}

interface GitReadResult<T> {
  threadID: string;
  key: string;
  value?: T;
  error?: string;
}

function useGitRead<T>({ threadID, invoke, revision }: GitControlProps, load: (id: string, invoke: GitInvoke) => Promise<T>) {
  const [refreshCount, setRefreshCount] = useState(0);
  const [result, setResult] = useState<GitReadResult<T>>();
  const refresh = useCallback(() => setRefreshCount((n) => n + 1), []);
  const key = JSON.stringify([revision, refreshCount]);
  useEffect(() => {
    let active = true;
    void load(threadID, invoke).then(
      (value) => { if (active) setResult({ threadID, key, value }); },
      (error: unknown) => { if (active) setResult({ threadID, key, error: errorMessage(error) }); },
    );
    return () => { active = false; };
  }, [threadID, invoke, key, load]);
  useEffect(() => {
    const onChange = (event: Event) => { if ((event as CustomEvent).detail === threadID) refresh(); };
    window.addEventListener(gitChanged, onChange);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener(gitChanged, onChange);
      window.removeEventListener("focus", refresh);
    };
  }, [threadID, refresh]);
  const current = result?.threadID === threadID ? result : undefined;
  // Keep showing the previous value, but start dependent reads only with the new checkout.
  return { value: current?.value, error: current?.error, refresh, readyKey: current?.key === key ? key : undefined };
}

export const useGitStatus = (props: GitControlProps) => useGitRead(props, status);
export const useGitBranches = (props: GitControlProps) => useGitRead(props, branches);

export function useGitProgress(threadID: string, invoke: GitInvoke, running: boolean) {
  const [progress, setProgress] = useState<GitProgress>();
  const poll = running || progress !== undefined;
  useEffect(() => {
    let active = true;
    const read = () => {
      void invoke({ action: "progress", threadID }).then(
        (result) => { if (active && result.action === "progress") setProgress(result.progress); },
        () => {},
      );
    };
    read();
    const timer = poll ? window.setInterval(read, 500) : undefined;
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [threadID, invoke, poll]);
  return progress;
}

export function progressLabel(phase: GitProgressPhase) {
  switch (phase) {
    case "starting": return t("Starting source control action…", "ソース管理の操作を開始しています…");
    case "generating": return t("Generating commit message…", "コミットメッセージを生成しています…");
    case "branch": return t("Preparing feature branch…", "機能ブランチを準備しています…");
    case "commit": return t("Committing…", "コミットしています…");
    case "push": return t("Pushing…", "プッシュしています…");
    case "pull": return t("Pulling latest changes…", "最新の変更をプルしています…");
    case "pr": return t("Preparing PR…", "PR を準備しています…");
    case "publish": return t("Publishing…", "公開しています…");
    case "init": return t("Initializing…", "初期化しています…");
  }
}

export function displayRef(ref: string) {
  return ref.replace(/^refs\/(?:heads|remotes)\//, "");
}
