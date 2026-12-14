// Adapted from T3 Code v0.1.16, apps/web/src/components/GitActionsControl.tsx (MIT).
import { useState } from "react";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { Textarea } from "../ui/textarea";
import type { GitStackedAction, GitStatus } from "./contract";

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return <>
    <span className="text-diff-addition">+{additions}</span>
    <span className="text-muted-foreground"> / </span>
    <span className="text-diff-deletion">-{deletions}</span>
  </>;
}

export function CommitDialog({ status, operation, submit, close, onOpenFile, folder }: {
  status: GitStatus;
  operation: GitStackedAction;
  submit(fileIDs: string[], message: string, feature?: boolean): void;
  close(): void;
  onOpenFile?: (path: string) => void;
  folder?: string;
}) {
  const [excluded, setExcluded] = useState(new Set<string>());
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState("");
  const paths = new Map<string, { additions: number; deletions: number }>();
  for (const file of status.files) {
    const counts = paths.get(file.path) ?? { additions: 0, deletions: 0 };
    counts.additions += file.insertions ?? 0;
    counts.deletions += file.deletions ?? 0;
    paths.set(file.path, counts);
  }
  const all = [...paths.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const selected = status.files.filter(file => !excluded.has(file.path));
  const count = all.filter(path => !excluded.has(path)).length;
  const additions = selected.reduce((sum, file) => sum + (file.insertions ?? 0), 0);
  const deletions = selected.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
  const canCommit = !!selected.length && (!!message.trim() || status.canGenerateCommit);
  const primary = operation === "commit_push_pr" ? t("Commit, push & PR", "コミット、プッシュ、PR")
    : operation === "commit_push" ? t("Commit & push", "コミットしてプッシュ") : t("Commit", "コミット");
  const unstageExcluded = message.trim() && status.files.some(file => excluded.has(file.path) && ![" ", "?", "!"].includes(file.indexStatus));
  const messageLabel = status.canGenerateCommit ? t("Commit message (optional)", "コミットメッセージ (省略可)") : t("Commit message", "コミットメッセージ");
  function confirm(feature?: boolean) {
    if (canCommit) submit(selected.map(file => file.id), message, feature);
  }
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup initialFocus={() => document.querySelector<HTMLTextAreaElement>("[data-git-focus]") ?? true}>
      <DialogHeader>
        <DialogTitle>{t("Commit changes", "変更をコミット")}</DialogTitle>
        <DialogDescription>{status.canGenerateCommit
          ? t("Review your changes. Leave the message empty to auto-generate it.", "コミット内容を確認してください。メッセージを空欄にすると自動生成されます。")
          : t("Review your changes and enter a commit message.", "コミット内容を確認し、コミットメッセージを入力してください。")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
          <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
            {folder && <><span className="text-muted-foreground">{t("Folder", "フォルダー")}</span>
              <span className="min-w-0 truncate font-medium">{folder}</span></>}
            <span className="text-muted-foreground">{t("Branch", "ブランチ")}</span>
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span className="truncate font-medium">{status.branch ?? t("(detached HEAD)", "(デタッチされた HEAD)")}</span>
              {status.isDefaultRef && <span className="shrink-0 text-right text-warning">{t("Default branch", "デフォルトブランチ")}</span>}
            </span>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {editing && <Checkbox aria-label={t("Include all files", "すべてのファイルを含める")}
                  checked={count === all.length} indeterminate={count > 0 && count < all.length}
                  onCheckedChange={() => setExcluded(new Set(count === all.length ? all : []))} />}
                <span className="text-muted-foreground">{t("Files", "ファイル")}</span>
                {!editing && count < all.length && <span className="text-muted-foreground">({count} / {all.length})</span>}
              </div>
              <Button variant="ghost" size="xs" onClick={() => setEditing(value => !value)}>
                {editing ? t("Done", "完了") : t("Edit", "編集")}
              </Button>
            </div>
            <div className="space-y-2">
              <div className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                <ScrollArea>
                  <div className="space-y-1 p-1">
                    {all.map(path => {
                      const relative = path.startsWith(status.directoryPrefix) ? path.slice(status.directoryPrefix.length) : "";
                      const omitted = excluded.has(path);
                      return <div key={path} className="flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono hover:bg-accent/50">
                        {editing && <Checkbox aria-label={t("Include " + path, path + " を含める")} checked={!omitted}
                          onCheckedChange={checked => {
                            const next = new Set(excluded);
                            if (checked) next.delete(path);
                            else next.add(path);
                            setExcluded(next);
                          }} />}
                        <button type="button" data-slot="commit-file" className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left enabled:cursor-pointer"
                          disabled={!relative || !onOpenFile} onClick={() => onOpenFile?.(relative)} title={path}>
                          <span className={"truncate " + (omitted ? "text-muted-foreground" : "")} dir="auto">{path}</span>
                          <span className="shrink-0">{omitted ? <span className="text-muted-foreground">{t("Excluded", "除外")}</span>
                            : <LineCounts {...paths.get(path)!} />}</span>
                        </button>
                      </div>;
                    })}
                  </div>
                </ScrollArea>
              </div>
              <div role="group" className="flex justify-end font-mono"
                aria-label={t(additions + " additions, " + deletions + " deletions", "追加 " + additions + " 行、削除 " + deletions + " 行")}>
                <LineCounts additions={additions} deletions={deletions} />
              </div>
            </div>
          </div>
        </div>
        {unstageExcluded && <p className="text-sm text-warning">{t("Committing will unstage the excluded files.", "コミットすると、除外されたファイルのステージが解除されます。")}</p>}
        <div className="space-y-1">
          <p className="text-sm font-medium">{messageLabel}</p>
          <Textarea aria-label={messageLabel} data-git-focus value={message} size="sm"
            placeholder={status.canGenerateCommit ? t("Leave empty to auto-generate", "空欄にすると自動生成されます") : undefined}
            onChange={event => setMessage(event.target.value)} />
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" size="sm" onClick={close}>{t("Cancel", "キャンセル")}</Button>
        {operation === "commit" && status.head && <Button variant="outline" size="sm" disabled={!canCommit}
          onClick={() => confirm(true)}>{t("Commit on new branch", "新しいブランチにコミット")}</Button>}
        <Button size="sm" disabled={!canCommit} onClick={() => confirm()}>{primary}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
