// Adapted from T3 Code v0.1.16, apps/web/src/components/DiffPanel.tsx (MIT).
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Combobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxSearchInput, ComboboxTrigger } from "../ui/combobox";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSub, MenuSubPopup, MenuSubTrigger, MenuTrigger } from "../ui/menu";
import type { ChangesScope, GitCommitEntry, GitStatus } from "./contract";
import { GitActivity, displayRef } from "./rendererState";

function scopeLabel(scope: ChangesScope) {
  if (scope.kind === "commit") return t("Commit", "コミット");
  return scope.kind === "changes" ? t("Changes", "変更") : t("Uncommitted", "未コミット");
}

export function DiffScopePicker({ scope, onSelect, onOpenHistory, history, error, comparisonBase }: {
  scope: ChangesScope;
  onSelect(scope: ChangesScope): void;
  onOpenHistory(open: boolean): void;
  history?: GitCommitEntry[];
  error?: string;
  comparisonBase?: string;
}) {
  const label = scopeLabel(scope);
  return <Menu>
    <MenuTrigger render={<Button size="xs" variant="secondary" />} className="max-w-full"
      aria-label={t("Diff scope: " + label, "差分の範囲: " + label)}>
      <span className="truncate" dir="auto">{label}</span>
      <ChevronDown className="size-3.5 shrink-0 opacity-70" />
    </MenuTrigger>
    <MenuPopup align="start" data-keybinding-modal="">
      <MenuRadioGroup value={scope.kind} onValueChange={value => {
        if (value === "changes") onSelect({ kind: "changes", baseRef: comparisonBase });
        if (value === "uncommitted") onSelect({ kind: "uncommitted" });
      }}>
        <MenuRadioItem value="changes" closeOnClick><span>{t("Changes", "変更")}</span></MenuRadioItem>
        <MenuRadioItem value="uncommitted" closeOnClick><span>{t("Uncommitted", "未コミット")}</span></MenuRadioItem>
      </MenuRadioGroup>
      <MenuSub onOpenChange={onOpenHistory}>
        <MenuSubTrigger>{t("Commits", "コミット")}</MenuSubTrigger>
        <MenuSubPopup className="max-h-80 w-96">
          {error && <p className="git-error" role="alert">{error}</p>}
          {!history && !error && <GitActivity label={t("Loading commits…", "コミットを読み込み中…")} />}
          {history?.length === 0 && <p className="git-empty">{t("No commits", "コミットはありません")}</p>}
          <MenuRadioGroup value={scope.kind === "commit" ? scope.commit : null}
            onValueChange={commit => { if (commit) onSelect({ kind: "commit", commit }); }}>
            {history?.map(commit => <MenuRadioItem key={commit.id} value={commit.id} closeOnClick title={commit.subject}>
              <span className="min-w-0 flex-1 truncate" dir="auto">{commit.subject}</span>
              <span className="font-mono text-xs text-muted-foreground">{commit.id.slice(0, 7)}</span>
            </MenuRadioItem>)}
          </MenuRadioGroup>
        </MenuSubPopup>
      </MenuSub>
    </MenuPopup>
  </Menu>;
}

export function ComparisonPicker({ repository, base, onOpenBranch, onSelect }: {
  repository: GitStatus;
  base?: string;
  onOpenBranch?(): void;
  onSelect(ref?: string): void;
}) {
  const [query, setQuery] = useState("");
  const head = repository.branch ?? repository.head?.slice(0, 7) ?? "HEAD";
  const automatic = t("Automatic", "自動");
  const target = base ? displayRef(base) : automatic;
  const description = head + " → " + (base ? target : repository.automaticRef ? displayRef(repository.automaticRef) : "HEAD");
  const byRef = new Map(repository.refs.filter(ref => !ref.current).map(ref => [ref.id, ref]));
  const items = ["auto", ...byRef.keys()];
  const display = (id: string) => byRef.get(id)?.name ?? automatic;
  const filtered = items.filter(id => display(id).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground" aria-label={description}>
    <span className="hvc-diff-head min-w-0 items-center gap-2 overflow-hidden" title={description}>
      {repository.branch && onOpenBranch
        ? <button className="min-w-0 max-w-48 truncate hover:text-foreground" type="button" data-slot="diff-head" onClick={onOpenBranch}>{head}</button>
        : <span className="min-w-0 max-w-48 truncate">{head}</span>}
      <ArrowRight className="size-3.5 shrink-0 opacity-70" />
    </span>
    <span className="hvc-diff-vs" title={description}>vs</span>
    <Combobox items={items} filteredItems={filtered} value={base ?? "auto"} autoHighlight
      onOpenChange={open => { if (!open) setQuery(""); }}
      onValueChange={value => { if (value) onSelect(value === "auto" ? undefined : value); }}>
      <ComboboxTrigger render={<Button variant="ghost-muted" size="xs" />}
        className="min-w-9 max-w-48 shrink-0" aria-label={t("Change comparison target", "比較対象を変更")}>
        <span className="min-w-0 truncate">{target}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-70" />
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden" data-keybinding-modal="">
        <ComboboxSearchInput placeholder={t("Search refs...", "ref を検索...")} value={query}
          onChange={event => setQuery(event.target.value)} />
        <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-3xs text-muted-foreground uppercase tracking-wide">
          <span aria-hidden="true" />
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
            <span>{t("Branch", "ブランチ")}</span>
            <span className="text-right">{t("Remote", "リモート")}</span>
          </div>
        </div>
        <ComboboxEmpty>{t("No matching refs.", "一致する ref がありません。")}</ComboboxEmpty>
        <ComboboxList className="min-w-0 overflow-x-hidden" scrollAreaClassName="max-h-64">
          {(id: string) => <ComboboxItem key={id} value={id} className="w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)]">
            <span className="block min-w-0 truncate">{display(id)}</span>
            {byRef.get(id)?.isRemote && <Check className="ms-auto size-3" role="img" aria-label={t("Remote", "リモート")} />}
          </ComboboxItem>}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  </div>;
}
