import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { ArrowDownToLine, ArrowUpToLine, Check, ChevronDown, CircleAlert, CloudUpload, ExternalLink, GitBranch, GitCommitHorizontal, GitPullRequest, Github } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog as BaseDialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { CommitDialog } from "./CommitDialog";
import { t } from "../i18n";
import type { GitPublishInput, GitRequest, GitStackedAction, GitStatus } from "./contract";
import { GitActivity, announceGitChange, errorMessage, progressLabel, useGitProgress, useGitStatus, type GitControlProps } from "./rendererState";
import "./git.css";

type RunRequest = Extract<GitRequest, { action: "run" }>;
type Action = GitStackedAction | "pull" | "publish" | "hint";
type Dialog = { kind: "commit"; operation: GitStackedAction } | { kind: "confirm"; request: RunRequest } | { kind: "publish" };
interface QuickAction { action: Action; label: string; reason?: string }

interface GitActionsControlProps extends GitControlProps {
  busy?: boolean;
  hasOpenPullRequest?: boolean;
  onOpenFile?(path: string): void;
  onOpenURL?(url: string): void;
  publishOwner?: string;
  repositoryName?: string;
}

const commits = (operation: GitStackedAction) => operation === "commit" || operation === "commit_push" || operation === "commit_push_pr";
const commitLabel = () => t("Commit", "コミット");
const pushLabel = () => t("Push", "プッシュ");
const pullLabel = () => t("Pull", "プル");
const createLabel = () => t("Create PR", "PR を作成");
const publishLabel = () => t("Publish repository", "リポジトリを公開");

// Adapted from T3 Code v0.1.12, apps/web/src/components/GitActionsControl.logic.ts.
export function resolveQuickAction(status: GitStatus | undefined, busy: boolean, hasOpenPR: boolean): QuickAction {
  const hint = (reason: string, label = commitLabel()): QuickAction => ({ action: "hint", label, reason });
  if (busy) return hint(t("Git action in progress.", "Git 操作を実行中です。"));
  if (!status) return hint(t("Git status is unavailable.", "Git の状態を取得できません。"));
  if (!status.branch) return hint(t("Check out a branch before pushing or opening a pull request.", "プッシュやプルリクエストの作成の前にブランチをチェックアウトしてください。"));
  const remote = status.remotes.length > 0;
  const ahead = status.aheadCount > 0;
  const behind = status.behindCount > 0;
  const canOpenPR = status.canCreatePullRequest && !hasOpenPR && !status.isDefaultRef;
  if (status.files.length) {
    if (behind || (!status.hasUpstream && !remote)) return { action: "commit", label: commitLabel() };
    return canOpenPR
      ? { action: "commit_push_pr", label: t("Commit, push & PR", "コミット、プッシュ、PR") }
      : { action: "commit_push", label: t("Commit & push", "コミットしてプッシュ") };
  }
  if (status.hasUpstream && ahead && behind) return hint(
    t("Branch has diverged from upstream. Rebase/merge first.", "ブランチがアップストリームから分岐しています。先にリベースまたはマージしてください。"),
    t("Sync ref", "ref を同期"),
  );
  if (status.hasUpstream && behind) return { action: "pull", label: pullLabel() };
  if ((status.hasUpstream || remote) && ahead) return canOpenPR
    ? { action: "create_pr", label: t("Push & create PR", "プッシュして PR を作成") }
    : { action: "push", label: pushLabel() };
  if (status.hasUpstream && canOpenPR && status.aheadOfDefaultCount > 0) return { action: "create_pr", label: createLabel() };
  if (status.canPublishRepository) return { action: "publish", label: publishLabel() };
  if (!status.hasUpstream && remote && !hasOpenPR) return hint(t("No local commits to push.", "プッシュするローカルコミットがありません。"), pushLabel());
  return hint(t("Branch is up to date. No action needed.", "ブランチは最新です。操作は不要です。"));
}

function menuItems(status: GitStatus | undefined, hasOpenPR: boolean): QuickAction[] {
  if (!status) return [];
  const commit: QuickAction = { action: "commit", label: commitLabel(),
    reason: !status.files.length ? t("Working tree clean", "作業ツリーはクリーンです") : undefined };
  if (!status.remotes.length) return [commit];
  const blocked = !status.branch ? t("Detached HEAD", "デタッチされた HEAD")
    : status.behindCount > 0 ? t("Behind upstream. Pull/rebase first.", "アップストリームより遅れています。先にプルまたはリベースしてください。") : undefined;
  const push: QuickAction = { action: "push", label: pushLabel(),
    reason: blocked ?? (status.aheadCount <= 0 ? t("No local commits to push.", "プッシュするローカルコミットがありません。") : undefined) };
  const create: QuickAction = { action: "create_pr", label: createLabel(),
    reason: blocked ?? (status.aheadOfDefaultCount <= 0
      ? t("No local commits to include in a pull request.", "プルリクエストに含めるローカルコミットがありません。") : undefined) };
  return hasOpenPR || !status.canCreatePullRequest ? [commit, push] : [commit, push, create];
}

function ActionIcon({ action }: { action: Action }) {
  if (action === "pull") return <ArrowDownToLine size={14} />;
  if (action === "push" || action === "commit_push" || action === "publish") return <ArrowUpToLine size={14} />;
  if (action === "create_pr" || action === "commit_push_pr") return <GitPullRequest size={14} />;
  if (action === "commit") return <GitCommitHorizontal size={14} />;
  return <CircleAlert size={14} />;
}

function DefaultBranchDialog({ request, status, close, proceed }: {
  request: RunRequest; status: GitStatus; close(): void; proceed(choice: "continue" | "feature"): void;
}) {
  const branch = status.branch ?? "HEAD";
  const withCommit = commits(request.operation);
  const withPR = request.operation === "create_pr" || request.operation === "commit_push_pr";
  const title = withPR ? t("Push & create PR from default ref?", "デフォルトの ref からプッシュして PR を作成しますか？")
    : withCommit ? t("Commit & push to default ref?", "デフォルトの ref にコミットしてプッシュしますか？")
    : t("Push to default ref?", "デフォルトの ref にプッシュしますか？");
  const message = withCommit
    ? t(`This action will commit and push changes on "${branch}".`, `この操作は "${branch}" 上の変更をコミットしてプッシュします。`)
    : t(`This action will push local commits on "${branch}".`, `この操作は "${branch}" 上のローカルコミットをプッシュします。`);
  const feature = withCommit && Boolean(status.head && request.commit?.fileIDs.length);
  const cancel = useRef<HTMLButtonElement>(null);
  return <BaseDialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup initialFocus={cancel}>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{message}</DialogDescription></DialogHeader>
      <DialogFooter variant="bare">
        <Button variant="outline" size="sm" ref={cancel} onClick={close}>{t("Abort", "中止")}</Button>
        {feature && <Button variant="outline" size="sm" onClick={() => proceed("feature")}>
          {t("Check out feature branch & continue", "機能ブランチをチェックアウトして続行")}
        </Button>}
        <Button size="sm" onClick={() => proceed("continue")}>
        {withPR ? t("Push & create PR", "プッシュして PR を作成")
          : withCommit ? t(`Commit & push to ${branch}`, `${branch} にコミットしてプッシュ`)
          : t(`Push to ${branch}`, `${branch} にプッシュ`)}
        </Button>
      </DialogFooter>
    </DialogPopup>
  </BaseDialog>;
}

function PublishDialog({ owner, repositoryName, close, submit }: {
  owner?: string; repositoryName?: string; close(): void; submit(input: GitPublishInput): void;
}) {
  const [account, setAccount] = useState(owner ?? "");
  const [name, setName] = useState(repositoryName?.trim().replace(/[^a-zA-Z0-9_.-]+/g, "-") ?? "");
  const [remote, setRemote] = useState("origin");
  const [isPrivate, setPrivate] = useState(true);
  const [transport, setTransport] = useState<"ssh" | "https">("ssh");
  const accountInput = useRef<HTMLInputElement>(null);
  return <BaseDialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup initialFocus={accountInput}>
    <DialogHeader><DialogTitle>{publishLabel()}</DialogTitle></DialogHeader>
    <DialogPanel>
    <form className="git-publish-form" onSubmit={(event) => {
      event.preventDefault();
      submit({ owner: account.trim(), name: name.trim(), remote: remote.trim(), private: isPrivate, transport });
    }}>
      <div className="git-publish-repo"><Github size={17} />GitHub</div>
      <div className="git-publish-pair">
        <label className="git-field">{t("Owner", "所有者")}
          <Input size="sm" ref={accountInput} required pattern="[a-zA-Z0-9_-]{1,100}" value={account} onChange={(event) => setAccount(event.target.value)} />
        </label>
        <label className="git-field">{t("Repository", "リポジトリ")}
          <Input size="sm" required pattern="[a-zA-Z0-9_.-]{1,100}" value={name} onChange={(event) => setName(event.target.value)} />
        </label>
      </div>
      <div className="git-publish-pair">
        <label className="git-field">{t("Visibility", "公開範囲")}
          <FieldSelect value={isPrivate ? "private" : "public"} onValueChange={picked => setPrivate(picked === "private")}>
            <SelectItem value="private">{t("Private", "プライベート")}</SelectItem>
            <SelectItem value="public">{t("Public", "パブリック")}</SelectItem>
          </FieldSelect>
        </label>
        <label className="git-field">{t("Protocol", "プロトコル")}
          <FieldSelect value={transport} onValueChange={picked => setTransport(picked === "ssh" ? "ssh" : "https")}>
            <SelectItem value="ssh">SSH</SelectItem><SelectItem value="https">HTTPS</SelectItem>
          </FieldSelect>
        </label>
      </div>
      <label className="git-field">{t("Remote name", "リモート名")}
        <Input size="sm" required value={remote} onChange={(event) => setRemote(event.target.value)} />
      </label>
      <div className="git-dialog-footer">
        <Button size="sm" variant="outline" onClick={close}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" type="submit" disabled={!account.trim() || !name.trim() || !remote.trim()}>{t("Publish", "公開")}</Button>
      </div>
    </form>
    </DialogPanel></DialogPopup>
  </BaseDialog>;
}

export function GitActionsControl(props: GitActionsControlProps) {
  return <ActionsContent key={props.threadID} {...props} />;
}

function ActionsContent({ threadID, invoke, revision, busy = false, hasOpenPullRequest = false, onOpenFile, onOpenURL,
  publishOwner, repositoryName }: GitActionsControlProps) {
  const { value: status, error: readError, refresh } = useGitStatus({ threadID, invoke, revision });
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [running, setRunning] = useState<{ label: string; since: number; operationID?: string }>();
  const [elapsed, setElapsed] = useState(0);
  const [success, setSuccess] = useState<{ text: string; url?: string }>();
  const [error, setError] = useState<string>();
  const popup = useRef<HTMLDivElement>(null);
  const progress = useGitProgress(threadID, invoke, Boolean(running));
  const startedAt = progress?.startedAt ?? running?.since;
  const cancelID = progress ? progress.phase === "generating" ? progress.operationID : undefined : running?.operationID;
  const disabled = busy || startedAt !== undefined;
  const primary = resolveQuickAction(status, disabled, hasOpenPullRequest);
  const items = menuItems(status, hasOpenPullRequest);
  const canOpenMenu = !disabled && (items.some((item) => !item.reason) || status?.canPublishRepository || readError);

  useEffect(() => {
    if (!success) return;
    const timeout = window.setTimeout(() => setSuccess(undefined), 10_000);
    return () => clearTimeout(timeout);
  }, [success]);

  useEffect(() => {
    if (startedAt === undefined) return;
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const interval = window.setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [startedAt]);

  async function perform(request: GitRequest, label: string) {
    if (disabled) return;
    const operationID = request.action === "run" ? request.operationID : undefined;
    setRunning({ label, since: Date.now(), operationID });
    setDialog(undefined);
    setMenu(false);
    setError(undefined);
    setSuccess(undefined);
    try {
      const result = await invoke(request);
      if (result.action === "pull") setSuccess({ text: result.pulled ? t("Pulled", "プルしました") : t("Already up to date", "すでに最新です") });
      if (result.action === "init") setSuccess({ text: t("Git initialized", "Git を初期化しました") });
      if (result.action === "publish") setSuccess({ text: t("Repository published", "リポジトリを公開しました"), url: result.url });
      if (result.action === "run") {
        const sha = result.committed?.slice(0, 7);
        const remote = result.pushed;
        const text = result.pullRequestURL ? t("Created PR", "PR を作成しました")
          : sha && remote ? t(`Pushed ${sha} to ${remote}`, `${sha} を ${remote} にプッシュしました`)
          : remote ? t(`Pushed to ${remote}`, `${remote} にプッシュしました`)
          : sha ? t(`Committed ${sha}`, `${sha} をコミットしました`) : t("Done", "完了");
        setSuccess({ text, url: result.pullRequestURL });
      }
    } catch (failure) {
      const reason = errorMessage(failure);
      if (!operationID || !reason.includes("generation cancelled")) setError(reason);
    } finally {
      setRunning(undefined);
      announceGitChange(threadID);
    }
  }

  function run(request: RunRequest) {
    const generating = request.commit && !request.commit.message.trim();
    const operationID = generating ? crypto.randomUUID() : undefined;
    const label = generating ? t("Generating commit message…", "コミットメッセージを生成しています…")
      : request.operation === "push" ? t("Pushing…", "プッシュしています…")
      : request.operation === "create_pr" ? t("Preparing PR…", "PR を準備しています…")
      : t("Committing…", "コミットしています…");
    void perform({ ...request, operationID }, label);
  }

  function select(action: Action) {
    if (!status || disabled) return;
    setMenu(false);
    if (action === "hint") return;
    if (action === "pull") {
      void perform({ action, threadID, revision: status.revision }, t("Pulling latest changes…", "最新の変更をプルしています…"));
    } else if (action === "publish") {
      setDialog({ kind: "publish" });
    } else if (commits(action)) {
      setDialog({ kind: "commit", operation: action });
    } else {
      const request: RunRequest = { action: "run", operation: action, threadID, revision: status.revision };
      if (status.isDefaultRef) setDialog({ kind: "confirm", request });
      else run(request);
    }
  }

  const elapsedText = elapsed < 60 ? `${elapsed}s` : t(`${Math.floor(elapsed / 60)}m ${elapsed % 60}s`, `${Math.floor(elapsed / 60)}分${elapsed % 60}秒`);
  return <section className="git-actions" aria-label={t("Git actions", "Git 操作")}>
    {running || progress ? <>
      <div className="git-running-row">
        <GitActivity label={progress ? progressLabel(progress.phase) : running?.label ?? ""} /><span className="git-spacer" /><span>{elapsedText}</span>
        {cancelID && <button type="button" className="git-inline-button" onClick={() => {
          void invoke({ action: "cancelCommit", threadID, operationID: cancelID }).catch((failure) => setError(errorMessage(failure)));
        }}>{t("Cancel", "キャンセル")}</button>}
      </div>
      {progress?.output && <p className="git-caption git-ellipsis" title={progress.output}>{progress.output}</p>}
    </> : status?.isRepo === false
      ? <button type="button" className="git-context-button" disabled={busy} onClick={() =>
        void perform({ action: "init", threadID }, t("Initializing…", "初期化しています…"))}>
        <GitBranch size={14} />{t("Initialize Git", "Git を初期化")}
      </button>
      : <div className="git-action-split" ref={popup}>
        <button type="button" className="git-action-primary" disabled={primary.action === "hint" || disabled}
          title={primary.reason} onClick={() => select(primary.action)}>
          <ActionIcon action={primary.action} /><span className="git-ellipsis">{primary.label}</span>
        </button>
        <Menu open={menu} onOpenChange={setMenu}>
          <MenuTrigger className="git-action-menu-trigger" disabled={!canOpenMenu}
            aria-label={t("Git action options", "Git 操作のオプション")}><ChevronDown size={16} /></MenuTrigger>
          <MenuPopup anchor={popup} align="end" className="w-(--anchor-width)" data-keybinding-modal=""
            aria-label={t("Git actions", "Git 操作")}>
            {items.map(item => <MenuItem key={item.action} disabled={Boolean(item.reason)} title={item.reason}
              onClick={() => select(item.action)}><ActionIcon action={item.action} />{item.label}</MenuItem>)}
            {status?.canPublishRepository && <MenuItem onClick={() => select("publish")}>
              <CloudUpload className="size-4" />{publishLabel()}...
            </MenuItem>}
            {readError && <MenuItem onClick={() => refresh()}>{t("Refresh Git status", "Git の状態を更新")}</MenuItem>}
          </MenuPopup>
        </Menu>
      </div>}
    {readError && <p className="git-error" role="alert">{readError}</p>}
    {error && <p className="git-error" role="alert">{error}</p>}
    {success && <div className="git-success" role="status">
      <Check size={14} /><span>{success.text}</span>
      {success.url && onOpenURL && <button type="button" className="icon" aria-label={t("Open in browser", "ブラウザーで開く")}
        onClick={() => { if (success.url) onOpenURL(success.url); }}><ExternalLink size={13} /></button>}
    </div>}
    {status && dialog?.kind === "commit" && <CommitDialog folder={repositoryName} status={status} operation={dialog.operation} onOpenFile={onOpenFile}
      close={() => setDialog(undefined)}
      submit={(fileIDs, message, feature) => {
        const request: RunRequest = { action: "run", operation: dialog.operation, threadID, revision: status.revision, commit: { fileIDs, message } };
        if (feature) run({ ...request, defaultBranch: "feature" });
        else if (status.isDefaultRef && dialog.operation !== "commit") setDialog({ kind: "confirm", request });
        else run(request);
      }} />}
    {status && dialog?.kind === "confirm" && <DefaultBranchDialog status={status} request={dialog.request}
      close={() => setDialog(undefined)} proceed={(defaultBranch) => run({ ...dialog.request, defaultBranch })} />}
    {status && dialog?.kind === "publish" && <PublishDialog owner={publishOwner} repositoryName={repositoryName}
      close={() => setDialog(undefined)} submit={(input) => void perform({ action: "publish", threadID, revision: status.revision, ...input },
        t("Publishing…", "公開しています…"))} />}
  </section>;
}
