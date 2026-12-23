import { AlertTriangle, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import type { LinkInvoke, LinkRequest, LinkState, ReviewState } from "./contract";
import "./review.css";

function ReviewDialog({ title, children, actions, onClose }: {
  title: string; children: ReactNode; actions: ReactNode; onClose(): void;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return createPortal(<dialog ref={dialog} className="hvc-link-review" aria-labelledby={heading} onCancel={event => {
    event.preventDefault();
    onClose();
  }}>
    <h2 id={heading}>{title}</h2>
    <div className="hvc-link-review-content">{children}</div>
    <footer>{actions}</footer>
  </dialog>, document.body);
}

function Progress({ children }: { children: ReactNode }) {
  return <span className="hvc-link-progress" role="status"><LoaderCircle size={15} aria-hidden="true" />{children}</span>;
}

function Review({ review, invoke, linkError, disabled }: { review: ReviewState; invoke: LinkInvoke; linkError?: string; disabled?: boolean }) {
  const [error, setError] = useState<string>();
  const startedLookup = useRef(false);
  const { id: reviewID, link, target, clone, activity, alreadyOpened, projects } = review;
  const pullRequest = link.kind === "pullRequest";
  const run = (request: LinkRequest) => {
    setError(undefined);
    void invoke(request).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  useEffect(() => {
    if (pullRequest && !alreadyOpened && !startedLookup.current) {
      startedLookup.current = true;
      if (!review.target && !review.activity && !review.error) {
        void invoke({ action: "resolvePullRequest", reviewID }).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)));
      }
    }
  }, [pullRequest, alreadyOpened, reviewID, invoke, review.target, review.activity, review.error]);

  const locked = activity === "checkout" || activity === "open";
  const blocked = Boolean(activity || disabled);
  const cancel = () => {
    if (!locked) run({ action: clone ? "closeClone" : "dismiss", reviewID });
  };
  const title = clone ? t("Clone repository", "リポジトリをクローン")
    : alreadyOpened ? t("This link is open", "このリンクは開いています")
      : target?.kind === "checkout" ? t("Check out pull request?", "プルリクエストをチェックアウトしますか？")
        : target?.kind === "thread" ? t("Open linked pull request thread", "リンクされたプルリクエストのスレッドを開く")
          : target?.kind === "missingProject" && pullRequest ? t(`You don’t have ${link.repository}`, `${link.repository} がありません`)
            : pullRequest ? t("Review pull request link", "プルリクエストのリンクを確認") : t("Review shared prompt", "共有されたプロンプトを確認");

  const scratch = <button type="button" className={link.repository ? undefined : "primary"} disabled={blocked}
    onClick={() => run({ action: "scratch", reviewID })}>{t("Use without project", "プロジェクトなしで使用")}</button>;
  const cloneButton = <button type="button" disabled={blocked} onClick={() => run({ action: "cloneInfo", reviewID })}>
    {pullRequest ? t("Clone Repository", "リポジトリをクローン") : t(`Clone ${link.repository}`, `${link.repository} をクローン`)}</button>;

  let actions: ReactNode;
  if (clone) {
    actions = <button type="button" className="primary" disabled={blocked} onClick={() => run({ action: "clone", reviewID, confirmationID: clone.confirmationID })}>
      {t("Clone", "クローン")}</button>;
  } else if (alreadyOpened) {
    actions = <button type="button" className="primary" disabled={blocked} onClick={() => run({ action: "reopen", reviewID })}>{t("Open It Again", "もう一度開く")}</button>;
  } else if (!pullRequest) {
    actions = scratch;
  } else {
    actions = <>
      {(review.error || error) && <button type="button" disabled={blocked} onClick={() => run({ action: "resolvePullRequest", reviewID })}>{t("Refresh", "更新")}</button>}
      {target?.kind === "checkout" && <button type="button" className="primary" disabled={blocked}
        onClick={() => run({ action: "checkout", reviewID, confirmationID: target.confirmationID })}>
        {activity === "checkout" ? t("Checking out…", "チェックアウトしています…") : t("Check out", "チェックアウト")}</button>}
      {target?.kind === "thread" && <>
        <button type="button" className="primary" disabled={blocked}
          onClick={() => run({ action: "openPullRequestThread", reviewID, confirmationID: target.confirmationID, replaceDraft: false })}>
          {t("Open Thread", "スレッドを開く")}</button>
        {target.needsReplacement && <button type="button" disabled={blocked}
          onClick={() => run({ action: "openPullRequestThread", reviewID, confirmationID: target.confirmationID, replaceDraft: true })}>
          {t("Replace Draft and Open", "下書きを置き換えて開く")}</button>}
      </>}
      {target?.kind === "missingProject" && <>{cloneButton}{scratch}</>}
    </>;
  }

  return <ReviewDialog title={title} onClose={cancel} actions={<>
    <button type="button" disabled={locked} onClick={cancel}>{t("Cancel", "キャンセル")}</button>{actions}
  </>}>
    {clone ? <>
      <p className="hvc-link-path" dir="auto">{clone.remote}</p>
      <dl className="hvc-link-details"><dt>{t("Destination folder", "保存先フォルダ")}</dt><dd className="hvc-link-path" dir="auto">{clone.destination}</dd></dl>
      {activity === "clone" && <Progress>{t("Cloning repository…", "リポジトリをクローンしています…")}</Progress>}
    </> : <>
      {pullRequest ? <p className="hvc-link-path">{link.repository}#{link.number}</p>
        : link.repository && <p>{t(`Repository: ${link.repository}`, `リポジトリ: ${link.repository}`)}</p>}
      {target?.kind === "checkout" && <>
        <p dir="auto">{target.title}</p>
        <p className="hvc-link-path"><bdi>{target.branch}</bdi> · <bdi>{target.head}</bdi></p>
        <p className="hvc-link-path" dir="auto">{target.root}</p>
        <p className="hvc-link-muted">{t(`Check out this commit in a new worktree for ${target.project.title}.`,
          `${target.project.title} の新しいworktreeでこのコミットをチェックアウトします。`)}</p>
      </>}
      {target?.kind === "thread" && <>
        <p dir="auto">{target.title}</p>
        <p className="hvc-link-path" dir="auto">{target.directory}</p>
        {target.needsReplacement && <p className="hvc-link-muted">{t("This thread already has a draft. Open it as is or replace its draft text with the linked prompt.",
          "このスレッドにはすでに下書きがあります。そのまま開くか、リンク先のプロンプトで下書きのテキストを置き換えてください。")}</p>}
      </>}
      {target?.kind === "missingProject" && <p className="hvc-link-muted">{t("Clone the repository and open the link again, or open a draft with the pull request URL.",
        "リポジトリをクローンしてリンクを開き直すか、プルリクエストのURLを含む下書きを開いてください。")}</p>}
      {pullRequest && !alreadyOpened && !target && !review.error && !error && <Progress>{t("Looking up the pull request…", "プルリクエストを検索しています…")}</Progress>}
      {link.prompt && <pre className="hvc-link-prompt" tabIndex={0} dir="auto">{link.prompt}</pre>}
      {link.removedHiddenCharacters && <p className="hvc-link-warning"><AlertTriangle size={16} aria-hidden="true" />
        {t("Hidden characters were removed. Review the prompt before sending it.", "非表示の文字が削除されました。送信する前にプロンプトを確認してください。")}</p>}
      {link.kind === "new" && link.modelHint && <p className="hvc-link-muted">{t("If the requested model isn’t configured here, the draft uses the default model.",
        "要求されたモデルがここで設定されていない場合、下書きではデフォルトのモデルが使用されます。")}</p>}
      {!pullRequest && !alreadyOpened && link.repository && <div className="hvc-link-projects">
        {activity === "projects" ? <Progress>{t("Checking registered projects…", "登録済みのプロジェクトを確認しています…")}</Progress>
          : !projects || review.error ? <button type="button" disabled={blocked} onClick={() => run({ action: "findProjects", reviewID })}>
            {t("Find Registered Project", "登録済みのプロジェクトを探す")}</button> : null}
        {projects?.length === 0 && <>
          <p className="hvc-link-muted">{t("No registered project matches this repository.", "このリポジトリに一致する登録済みのプロジェクトはありません。")}</p>
          {cloneButton}
        </>}
        {!!projects?.length && <div className="hvc-link-project-list">{projects.map(project => <button type="button" key={project.id} disabled={blocked}
          onClick={() => run({ action: "project", reviewID, projectID: project.id, confirmationID: project.confirmationID })}>
          <span dir="auto">{project.title}</span><small className="hvc-link-path" dir="auto">{project.path}</small>
        </button>)}</div>}
      </div>}
    </>}
    {(review.error || error || linkError) && <p className="hvc-link-error" role="alert">{review.error || error || linkError}</p>}
  </ReviewDialog>;
}

export function PromptLinkReview({ state, invoke, disabled }: { state: LinkState; invoke: LinkInvoke; disabled?: boolean }) {
  if (state.review) return <Review key={state.review.id} review={state.review} invoke={invoke} linkError={state.error} disabled={disabled} />;
  if (!state.error) return null;
  const dismiss = () => { void invoke({ action: "dismissError" }); };
  return <ReviewDialog title={t("Couldn’t open link", "リンクを開けませんでした")} onClose={dismiss}
    actions={<button type="button" className="primary" onClick={dismiss}>{t("Dismiss", "閉じる")}</button>}>
    <p role="alert">{state.error}</p>
  </ReviewDialog>;
}
