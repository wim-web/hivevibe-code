import { useState } from "react";
import { mergeBlockLabel } from "../../../Desktop/src/github/checks";
import type { GithubCreation, GithubOverview } from "../../../Desktop/src/github/contract";
import type { RemoteGithub } from "../shared/protocol";
import { StatusIcon } from "./icons";
import { useText } from "./text";

type Merge = Extract<RemoteGithub, { op: "merge" }>;
type Review = Extract<RemoteGithub, { op: "review" }>;
type Change = Extract<RemoteGithub, { op: "createPullRequest" | "updateIssue" | "merge" | "review" }>;
export type Revision = Omit<Merge, "op" | "method" | "admin">;
export type GithubEdit =
  | { kind: "create"; target: GithubCreation }
  | { kind: "edit" | "state"; overview: GithubOverview }
  | { kind: "review"; overview: GithubOverview; revision: Revision }
  | { kind: "merge"; overview: GithubOverview; revision: Revision; admin?: true };

export interface GithubFormProps {
  mode: GithubEdit;
  cancel: () => void;
  save: (request: Change) => Promise<void>;
  saving: boolean;
  error: string;
}

export function GithubForm({ mode, cancel, save, saving, error }: GithubFormProps) {
  const t = useText();
  const detail = mode.kind === "create" ? undefined : mode.overview.detail;
  const [title, setTitle] = useState(mode.kind === "edit" ? mode.overview.detail.title : "");
  const [body, setBody] = useState(mode.kind === "edit" ? mode.overview.detail.body : "");
  const [draft, setDraft] = useState(false);
  const [verdict, setVerdict] = useState<Review["verdict"]>("comment");
  const [method, setMethod] = useState(mode.kind === "merge" ? mode.overview.permissions.defaultMergeMethod : undefined);
  const closing = mode.kind === "state" && mode.overview.permissions.close;
  const bypass = mode.kind === "merge" && mode.admin;
  const block = bypass && mode.overview.permissions.mergeBlock;
  const submit = () => {
    switch (mode.kind) {
      case "create": return save({ op: "createPullRequest", title: title.trim(), body, draft,
        base: mode.target.base, expectedRepository: mode.target.repository, expectedBranch: mode.target.branch, expectedHeadSha: mode.target.headSha });
      case "review": return save({ op: "review", ...mode.revision, verdict, body });
      case "merge": return method && save({ op: "merge", ...mode.revision, method, ...(mode.admin && { admin: true }) });
      case "state": return save({ op: "updateIssue", target: mode.overview.detail.ref.url, state: closing ? "closed" : "open" });
      case "edit": {
        const original = mode.overview.detail;
        return save({ op: "updateIssue", target: original.ref.url, ...(title !== original.title && { title: title.trim() }),
          ...(body !== original.body && { body }) });
      }
    }
  };
  const invalid = (mode.kind === "edit" || mode.kind === "create") && (!title.trim() || title.length > 1024)
    || mode.kind === "edit" && title === detail?.title && body === detail.body
    || mode.kind === "review" && verdict !== "approve" && !body.trim()
    || mode.kind === "merge" && !method || body.length > 65_536;
  const label = bypass ? t("Bypass rules and merge", "ルールを無視してマージ")
    : mode.kind === "merge" ? t("Confirm merge", "マージを確定")
    : mode.kind === "review" ? t("Submit review", "レビューを送信")
    : mode.kind === "create" ? t("Push and create", "プッシュして作成")
    : mode.kind === "edit" ? t("Save", "保存")
    : closing ? t("Close issue", "クローズする") : t("Reopen issue", "再オープンする");
  return <>
    <div className="thread-sheet-body">
      {detail && <><p className="muted">{detail.ref.repository}#{detail.ref.number}</p><h2>{detail.title}</h2></>}
      {mode.kind === "create" && <>
        <p>{mode.target.repository}</p>
        <code>{mode.target.base} ← {mode.target.branch} · {mode.target.headSha.slice(0, 8)}</code>
        <p className="muted">{t("Push this branch and its committed changes to GitHub.", "このブランチのコミット済みの変更を GitHub にプッシュします。")}</p>
        {mode.target.context && <details><summary>{t("Commits", "コミット")}</summary><p className="commit-list">{mode.target.context}</p></details>}
      </>}
      {"revision" in mode && <code>{mode.revision.expectedBase} ← {detail?.headBranch} · {mode.revision.expectedHeadSha.slice(0, 8)}</code>}
      {bypass && <div className="merge-warning"><StatusIcon status="failed" size={16} />
        <p>{block && <strong>{mergeBlockLabel(block, t)}</strong>}
          {t("Merges even if the reviews and checks the branch rules require are missing.",
            "ブランチのルールが求めるレビューやチェックを満たしていなくてもマージします。")}</p>
      </div>}
      {mode.kind === "merge" && <label>{t("Merge method", "マージ方法")}
        <select disabled={saving} value={method} onChange={event => setMethod(event.target.value as Merge["method"])}>
          {mode.overview.permissions.mergeMethods.map(value => <option key={value} value={value}>
            {value === "squash" ? "Squash and merge" : value === "rebase" ? "Rebase and merge" : "Merge commit"}
          </option>)}
        </select>
      </label>}
      {mode.kind === "review" && <label>{t("Review type", "レビューの種類")}
        <select disabled={saving} value={verdict} onChange={event => setVerdict(event.target.value as Review["verdict"])}>
          <option value="comment">{t("Comment", "コメント")}</option>
          {mode.overview.permissions.approve && <>
            <option value="approve">{t("Approve", "承認")}</option>
            <option value="request-changes">{t("Request changes", "変更を依頼")}</option>
          </>}
        </select>
      </label>}
      {(mode.kind === "create" || mode.kind === "edit") && <label>{t("Title", "タイトル")}
        <input value={title} maxLength={1024} disabled={saving} onChange={event => setTitle(event.target.value)} />
      </label>}
      {(mode.kind === "create" || mode.kind === "edit" || mode.kind === "review") && <label>
        {mode.kind === "review" ? t("Comment", "コメント") : t("Description", "説明")}
        <textarea value={body} maxLength={65_536} rows={5} disabled={saving} onChange={event => setBody(event.target.value)} />
      </label>}
      {mode.kind === "create" && <label className="github-draft">
        <input type="checkbox" checked={draft} disabled={saving} onChange={event => setDraft(event.target.checked)} />
        {t("Create as draft", "下書きとして作成")}
      </label>}
      {mode.kind === "state" && <p>{closing ? t("Close this issue on GitHub?", "GitHub でこの Issue をクローズしますか？")
        : t("Reopen this issue on GitHub?", "GitHub でこの Issue を再オープンしますか？")}</p>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="thread-sheet-actions">
      <button type="button" disabled={saving} onClick={cancel}>{t("Cancel", "キャンセル")}</button>
      <button type="button" className={bypass ? "primary destructive" : "primary"} disabled={saving || invalid} onClick={() => void submit()}>
        {saving ? t("Saving…", "処理中…") : label}
      </button>
    </div>
  </>;
}
