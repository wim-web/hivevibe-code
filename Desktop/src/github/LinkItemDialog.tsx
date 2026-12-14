// Adapted from T3 Code v0.1.16, components/pullRequest/LinkPullRequestDialog.tsx (MIT).
import { useRef, useState } from "react";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { githubNumber, parseGithubLocation, type GithubInvoke, type GithubKind, type GithubLocation, type GithubScope } from "./contract";
import { githubResult, scopeKey, useAction, useResource } from "./ui";

export function linkTitle(kind: GithubKind) {
  return kind === "pullRequest" ? t("Link pull request", "プルリクエストをリンク") : t("Link issue", "Issue をリンク");
}

export function LinkItemDialog({scope, kind, invoke, close, onLinked}: {
  scope: GithubScope; kind: GithubKind; invoke: GithubInvoke; close: () => void;
  onLinked: (location: GithubLocation, title?: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const {busy, run, error, setError} = useAction();
  const target = value.trim();
  const isPull = kind === "pullRequest";
  const link = parseGithubLocation(target)?.ref;
  const url = link?.kind === kind ? link : undefined;
  const number = /^#?\d+$/.test(target) ? githubNumber.safeParse(Number(target.replace(/^#/, ""))).data : undefined;
  const repo = useResource(number ? scopeKey(scope) : undefined, () => githubResult(invoke, {op: "repository", scope}, "repository"));
  const repository = url?.repository ?? repo.value?.repository;
  const validation = !target || url ? undefined : number
    ? repo.error && (isPull
      ? t("Paste the full pull request URL. This thread has no repository to resolve a number.",
        "プルリクエストの完全な URL を貼り付けてください。このスレッドには番号を解決するためのリポジトリがありません。")
      : t("Paste the full issue URL. This thread has no repository to resolve a number.",
        "Issue の完全な URL を貼り付けてください。このスレッドには番号を解決するためのリポジトリがありません。"))
    : isPull ? t("Use a pull request URL, 123, or #123.", "プルリクエストの URL、123、#123 のいずれかを使用してください。")
      : t("Use an issue URL, 123, or #123.", "Issue の URL、123、#123 のいずれかを使用してください。");
  const submit = () => {
    if (!repository || validation || busy) return;
    void run(async () => {
      const result = await githubResult(invoke, {op: "link", scope, kind, target}, "updated");
      close();
      onLinked({ref: result.ref, tab: "summary"}, result.detail?.title);
    });
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogPopup className="max-w-xl" initialFocus={input}>
      <DialogHeader>
        <DialogTitle>{linkTitle(kind)}</DialogTitle>
        <DialogDescription>{isPull ? t("Attach a pull request to this thread by its URL, or by its number for this thread's repository.",
          "URL、またはこのスレッドのリポジトリでの番号を指定して、プルリクエストをこのスレッドに関連付けます。")
          : t("Attach an issue to this thread by its URL, or by its number for this thread's repository.",
            "URL、またはこのスレッドのリポジトリでの番号を指定して、Issue をこのスレッドに関連付けます。")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <Input ref={input} nativeInput aria-label={t("GitHub URL or number", "GitHub の URL または番号")}
          placeholder={isPull ? t("Pull request URL or #42", "プルリクエストの URL または #42") : t("Issue URL or #42", "Issue の URL または #42")}
          maxLength={4096} value={value} readOnly={busy}
          onChange={event => { setValue(event.target.value); setError(undefined); }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            submit();
          }} />
        {repository && <p className="truncate text-xs text-muted-foreground">github.com/{repository} #{url?.number ?? number}</p>}
        {(validation ?? error) && <p role="alert" className="text-xs text-destructive">{validation ?? error}</p>}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={close} disabled={busy}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" onClick={submit} disabled={!repository || !!validation || busy}>
          {busy ? t("Linking…", "リンク中…") : t("Link", "リンク")}
        </Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
