import brandLogo from "../../assets/HiveVibe-Code-logo-bold.png";
import { useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { t } from "../i18n";
import { Row, Section } from "./components";
import type { WorkspaceAction } from "./Projects";
import bundledNotices from "./notices.json";

export interface Notice {
  id: string;
  name: string;
  version?: string;
  license?: string;
  texts?: { file: string; text: string }[];
}

export interface AppAbout {
  name: string;
  version: string;
  build?: string;
  notices?: Notice[];
  update?: { label: string; description?: string; check: () => void; disabled?: boolean };
}

// Adapted from T3 Code v0.1.16 OpenSourceLicenses.tsx and AboutVersionTitle.tsx (MIT).
function Licenses({notices, focusSearch}: {notices: Notice[]; focusSearch?: boolean}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(!!focusSearch);
  const [open, setOpen] = useState<string>();
  const filter = query.trim().toLocaleLowerCase();
  const results = notices.filter(notice =>
    [notice.id, notice.name, notice.license, notice.version].join(" ").toLocaleLowerCase().includes(filter));
  const count = <p className="whitespace-nowrap text-xs font-normal text-muted-foreground tabular-nums">
    {results.length === notices.length ? t(notices.length + " notices", notices.length + " 件の通知")
      : t(results.length + " of " + notices.length, results.length + " / " + notices.length)}
  </p>;
  const label = t("Search open-source licenses", "オープンソースライセンスを検索");
  const search = t("Search licenses", "ライセンスを検索");
  const action = !searching ? <div className="flex items-center gap-1.5">
    {count}
    <Tooltip>
      <TooltipTrigger render={<Button size="icon-micro" variant="ghost-muted" aria-label={label} onClick={() => setSearching(true)} />}>
        <Search className="size-3" />
      </TooltipTrigger>
      <TooltipPopup>{search}</TooltipPopup>
    </Tooltip>
  </div> : <div className="flex items-center gap-2">
    <div className="hidden sm:block">{count}</div>
    <InputGroup className="w-36 sm:w-44">
      <InputGroupAddon><Search aria-hidden className="size-3" /></InputGroupAddon>
      <InputGroupInput nativeInput id="licenses-search" autoFocus aria-label={label} placeholder={search} size="sm" type="search"
        value={query} onChange={event => setQuery(event.currentTarget.value)}
        onBlur={() => { if (!query.length) setSearching(false); }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.closest<HTMLElement>("[data-app-modal]")?.focus();
          setQuery("");
          setSearching(false);
        }} />
    </InputGroup>
  </div>;
  return <Section title={t("Third-party notices", "サードパーティの通知")} action={action}>
    <div className="text-base sm:text-sm">
      {results.map(notice => <Collapsible key={notice.id} open={open === notice.id}
        onOpenChange={next => setOpen(next ? notice.id : undefined)}>
        <article>
          <div className="flex min-h-10 items-center hover:bg-muted/35 sm:min-h-9">
            <CollapsibleTrigger className="group flex min-h-10 min-w-0 flex-1 items-center gap-2.5 px-3 text-left sm:min-h-9 sm:px-4">
              <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90" />
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="truncate font-medium text-foreground">{notice.name}</span>
                {notice.version && <code className="shrink-0 text-xs text-muted-foreground">{notice.version}</code>}
              </span>
              <span className="max-w-[42%] shrink-0 truncate text-xs text-muted-foreground">{notice.license}</span>
            </CollapsibleTrigger>
          </div>
          <CollapsiblePanel>
            <div className="px-9 pt-1 pb-4 sm:px-10">
              {notice.texts?.map(({file, text}) => <pre key={file} aria-label={file}
                className="max-w-[76ch] font-mono text-xs/5 whitespace-pre-wrap break-words text-foreground/80">{text}</pre>)}
            </div>
          </CollapsiblePanel>
        </article>
      </Collapsible>)}
      {!results.length && <p className="px-3 py-8 text-center text-sm/6 text-muted-foreground sm:px-4">
        {t("No licenses match that search.", "その検索に一致するライセンスはありません。")}
      </p>}
    </div>
  </Section>;
}

export function About({about, run, onWelcome, licenses, showLicenses, focusSearch}: {
  about?: AppAbout; run: WorkspaceAction; onWelcome?: () => void;
  licenses: boolean; showLicenses: () => void; focusSearch?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const notices = [...(about?.notices ?? []), ...bundledNotices.filter(notice =>
    !about?.notices?.some(other => other.name === notice.name))];
  if (licenses) return <Licenses key={String(focusSearch)} notices={notices} focusSearch={focusSearch}/>;
  const version = about?.version;
  const display = [about?.name ?? "HiveVibe Code", version, about?.build && "(" + about.build + ")"].filter(Boolean).join(" ");
  const versionTitle = <span className="inline-flex items-baseline gap-2">
    <span>{t("Version", "バージョン")}</span>
    <code className="text-2xs font-medium">
      {version ? <Tooltip onOpenChange={open => { if (!open) setCopied(false); }}>
        <TooltipTrigger render={<InlineButton tone="muted" aria-label={t("Copy version " + version, "バージョン " + version + " をコピー")}
          onClick={() => void run({action: "copy", text: display}).then(setCopied)} />}>
          {version}
        </TooltipTrigger>
        <TooltipPopup>{copied ? t("Copied", "コピーしました") : t("Copy version", "バージョンをコピー")}</TooltipPopup>
      </Tooltip> : t("Unavailable", "取得できません")}
    </code>
  </span>;
  return <>
    <img src={brandLogo} className="mx-auto mb-5 size-32 rounded-2xl" alt="HiveVibe Code" />
    <Section title={t("App", "アプリ")}>
      <Row title={versionTitle} id="app-version" description={about?.update?.description ?? t("Current version of the application.", "アプリケーションの現在のバージョンです。")}>
        {about?.update && <Button size="sm" variant="outline" onClick={about.update.check} disabled={about.update.disabled}>
          {about.update.label}
        </Button>}
      </Row>
      {onWelcome && <Row title={t("Welcome page", "ようこそページ")} id="welcome-page"
        description={t("Set up a model and add projects.", "モデルを設定し、プロジェクトを追加します。")}>
        <Button size="sm" variant="outline" onClick={onWelcome}>{t("Open", "開く")}</Button>
      </Row>}
    </Section>
    <Section title={t("Legal", "法的情報")}>
      <Row title={t("Open source licenses", "オープンソースライセンス")} description={t(
        "Notices for dependencies, assets, and optional tools used by HiveVibe Code.", "HiveVibe Code が使う依存関係、素材、オプションツールの通知です。")}>
        <Button size="sm" variant="outline" onClick={showLicenses}>{t("View licenses", "ライセンスを表示")}</Button>
      </Row>
    </Section>
  </>;
}
