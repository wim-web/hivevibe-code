import brandLogo from "../../assets/HiveVibe-Code-logo-bold.png";
import { useState } from "react";
import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { t } from "../i18n";
import { Row, Section } from "./components";
import type { WorkspaceAction } from "./Projects";

export interface AppAbout {
  name: string;
  version: string;
  build?: string;
  update?: { label: string; description?: string; check: () => void; disabled?: boolean };
}

// Adapted from T3 Code v0.1.16 AboutVersionTitle.tsx (MIT).
export function About({about, run, onWelcome}: {
  about?: AppAbout; run: WorkspaceAction; onWelcome?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const version = about?.version;
  const name = about?.name ?? "HiveVibe Code";
  const display = [name, version, about?.build && "(" + about.build + ")"].filter(Boolean).join(" ");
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
    <img src={brandLogo} className="mx-auto mb-5 size-32 rounded-2xl" alt={name} />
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
  </>;
}
