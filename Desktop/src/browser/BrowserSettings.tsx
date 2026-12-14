import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsGroup } from "../ui/SettingsGroup";
import { RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { defaultBrowserSearch, searchEngines, searchTemplateIssue } from "./address";
import type { BrowserInvoke, BrowserSearchSettings } from "./contract";
import "./browser.css";

// Adapted from T3 Code v0.1.16, apps/web/src/components/settings/IntegrationsSettings.tsx
// and settings/settingsLayout.tsx (MIT), limited to HiveVibe Code's search engine setting.
export function BrowserSettings({ invoke }: { invoke: BrowserInvoke }) {
  const [settings, setSettings] = useState<BrowserSearchSettings>(defaultBrowserSearch);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const saveVersion = useRef(0);

  useEffect(() => {
    let live = true;
    void invoke({ type: "searchSettings" }).then(result => {
      if (live && result.type === "searchSettings") {
        setSettings(result.settings);
        setLoaded(true);
      }
    }).catch((failure: unknown) => { if (live) setError(String(failure)); });
    return () => { live = false; };
  }, [invoke]);

  function save(next: BrowserSearchSettings) {
    setSettings(next);
    setError("");
    if (next.engine === "Custom" && searchTemplateIssue(next.customURL) === "credentials") return;
    const version = ++saveVersion.current;
    void invoke({ type: "setSearchSettings", settings: next }).then(result => {
      if (version === saveVersion.current && result.type === "searchSettings") setSettings(result.settings);
    }).catch((failure: unknown) => {
      if (version === saveVersion.current) setError(String(failure));
    });
  }

  const dirty = settings.engine !== defaultBrowserSearch.engine || settings.customURL !== defaultBrowserSearch.customURL;
  const issue = searchTemplateIssue(settings.customURL);
  return <section className="browser-settings" aria-label={t("Browser settings", "ブラウザ設定")}>
    <h2>{t("Browsing", "ブラウジング")}</h2>
    <SettingsGroup className="browser-settings-group">
      <div data-slot="settings-row" className="browser-settings-row">
        <label htmlFor="browser-search-engine">
          <span className="browser-settings-label">{t("Search engine", "検索エンジン")}</span>
          <small>{t("Used when the address bar contains search terms.", "アドレスバーに検索語を入力したときに使用します。")}</small>
        </label>
        <FieldSelect id="browser-search-engine" aria-label={t("Search engine", "検索エンジン")}
          className="browser-search-select" disabled={!loaded} value={settings.engine}
          onValueChange={picked => save({ ...settings, engine: picked as BrowserSearchSettings["engine"] })}>
          {searchEngines.map(engine => <SelectItem key={engine} value={engine}>{engine === "Custom" ? t("Custom", "カスタム") : engine}</SelectItem>)}
        </FieldSelect>
        {dirty && <Button type="button" variant="ghost-muted" size="icon-micro"
          title={t("Reset search engine to default", "検索エンジンをリセット")}
          aria-label={t("Reset search engine to default", "検索エンジンをリセット")}
          className="browser-settings-reset" onClick={() => save(defaultBrowserSearch)}>
          <RotateCcw size={14} aria-hidden="true" />
        </Button>}
      </div>
      {settings.engine === "Custom" && <div data-slot="settings-row" className="browser-settings-row">
        <label htmlFor="browser-custom-url">
          <span className="browser-settings-label">{t("Custom search URL", "カスタム検索 URL")}</span>
          <small>{t("Use %s where the search terms go.", "検索語を入れる位置に %s を使います。")}</small>
        </label>
        <Input id="browser-custom-url" aria-label={t("Custom search URL", "カスタム検索 URL")}
          size="sm" value={settings.customURL} maxLength={2048}
          placeholder="https://example.com/search?q=%s" onValueChange={value => {
            saveVersion.current++;
            setSettings({ ...settings, customURL: value });
          }}
          onBlur={() => save(settings)} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
      </div>}
    </SettingsGroup>
    {settings.engine === "Custom" && issue && <p className="browser-settings-status" role="status">
      {issue === "credentials"
        ? t("Remove the username and password from the search URL.", "検索 URL からユーザー名とパスワードを削除してください。")
        : t("Enter an HTTP or HTTPS URL containing %s. Searches use DuckDuckGo until then.", "HTTP または HTTPS の URL に %s を入れてください。それまでは DuckDuckGo で検索します。")}
    </p>}
    {error && <div role="alert" className="browser-notice">{error}</div>}
  </section>;
}
