// Adapted from T3 Code v0.1.16, apps/web/src/components/settings/ThemeSettings.tsx (MIT).
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { t } from "../i18n";
import type { ProviderInvoke, ProviderLimit } from "../providers/contract";
import { setSidebarLimitProvider, sidebarLimitProviders } from "../providers/sidebarLimits";
import { deviceIcons } from "../sidebar/deviceIcons";
import { defaultDeviceSettings, sidebarDeviceIcons, themeIDs, type DeviceSettings, type SettingsRequest, type ThemeID } from "./contract";
import { palettes } from "./palettes";
import { themeColors } from "../ui/colors";
import { cn } from "../ui/cn";
import { ThemeWireframe } from "./ThemeWireframe";
import { ThemePreviewButton, STANDARD_THEME_PREVIEW_COLORS } from "./ThemePreviewCircles";
import { Choice, DraftField, Row, Section, Toggle } from "./components";
import { AdvancedSettings } from "./AdvancedSettings";
import { SidebarLayoutEditor } from "./SidebarLayoutEditor";
import { FontFamilyPicker, useFontEnumeration } from "./FontFamilyPicker";
import { PromptFontPreview, CodeFontPreview, TerminalFontPreview } from "./FontPreviews";

type Patch = Extract<SettingsRequest, { action: "device" }>["patch"];
type Save = (patch: Patch) => Promise<boolean>;
type Mode = "light" | "dark";
const modeLabel = (mode: DeviceSettings["colorScheme"]) =>
  mode === "light" ? t("Light", "ライト") : mode === "dark" ? t("Dark", "ダーク") : t("System", "システム");

function preview(id: ThemeID, mode: Mode) {
  return id === "t3-code" ? STANDARD_THEME_PREVIEW_COLORS[mode] : themeColors(id, mode);
}

// Pairs use the existing light and dark preferences. No separate preview preference is persisted.
function ThemeCards({ device, save }: { device: DeviceSettings; save: Save }) {
  const light = preview(device.lightTheme, "light");
  const dark = preview(device.darkTheme, "dark");
  return <section id="appearance-color-scheme" tabIndex={-1} className="min-w-0 space-y-3">
    <h2 className="flex min-h-7 items-center px-3 text-base font-semibold text-foreground sm:px-4">{t("Color scheme", "配色")}</h2>
    <div aria-label={t("Appearance mode", "配色モード")} className="grid w-full grid-cols-3 gap-3" role="group">
      {(["system", "light", "dark"] as const).map(mode => {
        const selected = device.colorScheme === mode;
        return <button type="button" key={mode} data-slot="theme-mode" aria-pressed={selected}
          aria-label={mode === "system" ? t("Follow the system appearance", "システムの外観に従う")
            : mode === "light" ? t("Use light mode", "ライトモードを使用") : t("Use dark mode", "ダークモードを使用")}
          onClick={() => void save({ colorScheme: mode })}
          className={cn("flex cursor-pointer flex-col items-stretch gap-1.5 rounded-xl border p-2 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-7 focus-visible:outline-foreground/60",
            selected ? "border-transparent bg-accent/30 ring-2 ring-inset ring-ring forced-colors:bg-[Highlight]"
              : "border-border/70 bg-card/60 hover:bg-accent/10")}>
          <ThemeWireframe className="h-[8.75rem]" panes={mode === "system"
            ? [{ clip: "left", colors: light }, { clip: "right", colors: dark }]
            : [{ colors: mode === "light" ? light : dark }]}/>
          <span className={cn("flex items-center justify-center text-xs font-medium", selected ? "text-foreground" : "text-muted-foreground")}>{modeLabel(mode)}</span>
        </button>;
      })}
    </div>
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-3 px-3 pt-5 sm:px-4">
      <h2 className="text-base font-semibold text-foreground" id="theme" tabIndex={-1}>{t("Themes", "テーマ")}</h2>
    </div>
    <div className="grid w-full gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))" }}>
      {themeIDs.map(id => {
        const label = palettes[id].label;
        const choosePair = () => void save({ lightTheme: id, darkTheme: id });
        return <div key={id} data-theme-library-card={id} onClick={choosePair}
          className="cursor-pointer overflow-hidden rounded-xl border border-border/70 bg-card/60 transition-colors hover:bg-accent/10">
          <div className="relative">
            <div className="flex min-h-16 items-center justify-center gap-2.5 px-3 pt-3">
              {(["light", "dark"] as const).map(mode => <ThemePreviewButton key={mode} mode={mode} label={label}
                colors={preview(id, mode)} selected={(mode === "light" ? device.lightTheme : device.darkTheme) === id}
                onChoose={() => void save(mode === "light" ? { lightTheme: id } : { darkTheme: id })}/>)}
            </div>
          </div>
          <div className="flex min-h-11 items-center gap-2 px-3 pb-3 pt-2">
            <button type="button" data-slot="theme-name" aria-label={t("Use " + label + " theme", label + " テーマを使用")}
              aria-pressed={device.darkTheme === id && device.lightTheme === id}
              onClick={event => { event.stopPropagation(); choosePair(); }}
              className="min-w-0 cursor-pointer truncate rounded-sm text-left text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card">
              {label}
            </button>
          </div>
        </div>;
      })}
    </div>
  </section>;
}

const roles = [
  ["sans", "interfaceSize", 12, 20, "Interface font", "インターフェイスのフォント", "interface-font"],
  ["composer", "promptSize", 12, 20, "Prompt font", "プロンプトのフォント", "prompt-font"],
  ["code", "codeSize", 10, 18, "Code font", "コードのフォント", "code-font"],
  ["terminal", "terminalSize", 8, 20, "Terminal font", "ターミナルのフォント", "terminal-font"],
] as const;

export const detailItems = [
  ["environment", "Environment and worktree", "環境とワークツリー"],
  ["openIn", "Open in editor", "エディターで開く"],
  ["branch", "Branch and pull request", "ブランチとプルリクエスト"],
  ["gitActions", "Git actions", "Git 操作"], ["changes", "Changes", "変更"], ["servers", "Servers", "サーバー"],
  ["automations", "Automations", "自動化"], ["lineage", "Lineage", "系譜"], ["sideChats", "Side chats", "サイドチャット"],
  ["usage", "Usage limits", "使用量の上限"], ["context", "Context window", "コンテキストウィンドウ"],
] as const;
export type DetailItem = typeof detailItems[number][0];
const defaultVisible = (key: DetailItem) => key !== "usage" && key !== "context";
export function showsThreadDetail(key: DetailItem, stored: string) {
  return stored.split(",").includes(defaultVisible(key) ? key : "+" + key) ? !defaultVisible(key) : defaultVisible(key);
}

// Adapted from T3 Code v0.1.16, ThreadDetailsItemsRow and ThreadDetailsItemsMenu.
function VisibilityMenu<T extends string>({ label, heading, items, checked, change, reset, empty }: {
  label: string; heading: string; items: readonly (readonly [T, string])[]; checked: (id: T) => boolean;
  change: (id: T, active: boolean) => void; reset?: () => void; empty?: string;
}) {
  const count = items.filter(([id]) => checked(id)).length;
  const summary = t(count + " of " + items.length + " on", items.length + " 個中 " + count + " 個がオン");
  return <Menu>
    <MenuTrigger render={<Button variant="outline" size="sm" className="w-full justify-between sm:w-40"
      aria-label={label + ": " + summary}/>}>
      {summary}<ChevronDown aria-hidden/>
    </MenuTrigger>
    <MenuPopup align="end">
      <MenuGroup>
        <MenuGroupLabel>{heading}</MenuGroupLabel>
        {items.map(([id, name]) => <MenuCheckboxItem key={id} checked={checked(id)}
          onCheckedChange={active => change(id, active)}>{name}</MenuCheckboxItem>)}
        {!items.length && <MenuItem disabled>{empty}</MenuItem>}
      </MenuGroup>
      <MenuSeparator/>
      <MenuItem disabled={!reset} onClick={reset}>{t("Reset to default", "デフォルトに戻す")}</MenuItem>
    </MenuPopup>
  </Menu>;
}

function SidebarLimits({ device, save, invoke }: { device: DeviceSettings; save: Save; invoke: ProviderInvoke }) {
  const [limits, setLimits] = useState<ProviderLimit[]>([]);
  useEffect(() => {
    let active = true;
    void invoke({ type: "providerLimits" }).then(result => {
      if (active && result.type === "providerLimits") setLimits(result.limits);
    }).catch(() => {});
    return () => { active = false; };
  }, [invoke]);
  const stored = device.sidebarLimits;
  const selected = sidebarLimitProviders(stored);
  const showsLimit = (provider: string) => selected?.includes(provider) ?? true;
  const show = (provider: string, visible: boolean) => {
    const sidebarLimits = setSidebarLimitProvider(stored, limits.map(limit => limit.provider), provider, visible);
    void save({ sidebarLimits });
  };
  return <Row id="sidebar-limits" title={t("Usage limits in sidebar", "サイドバーの利用上限")}
    description={t("Choose which accounts appear at the bottom of the sidebar.", "サイドバーの下部に表示するアカウントを選択します。")}
    reset={stored ? () => void save({ sidebarLimits: "" }) : undefined}>
    <VisibilityMenu label={t("Usage limits in sidebar", "サイドバーの利用上限")}
      heading={t("Show in sidebar", "サイドバーに表示")} items={limits.map(item => [item.provider, item.name] as const)}
      checked={showsLimit} change={show} reset={stored ? () => void save({ sidebarLimits: "" }) : undefined}
      empty={t("No limits have been read yet.", "利用上限はまだ取得されていません。")}/>
  </Row>;
}

export function Appearance({ device, save, providerInvoke, anchor, machineName, stage = "release" }: {
  anchor?: string; machineName?: string;
  device: DeviceSettings; save: Save; providerInvoke?: ProviderInvoke; stage?: "release" | "dev";
}) {
  const hidden = device.threadDetailsHiddenItems;
  const changeDetail = (key: DetailItem, checked: boolean) => {
    const values = new Set(hidden.split(",").filter(Boolean));
    const raw = defaultVisible(key) ? key : "+" + key;
    if (checked === defaultVisible(key)) values.delete(raw);
    else values.add(raw);
    void save({ threadDetailsHiddenItems: [...values].sort().join(",") });
  };
  const typography = device.typography;
  const fonts = useFontEnumeration();
  const descriptions = {
    sans: t("Everything outside code blocks and the terminal.", "コードブロックとターミナル以外のすべて。"),
    composer: t("Only the box you write prompts in. Mono works well here.", "プロンプトを入力する欄だけに適用されます。等幅フォントも適しています。"),
    code: typography.separate ? t("Code blocks, diffs, and file previews.", "コードブロック、差分、ファイルのプレビュー。")
      : t("Code blocks, diffs, file previews, and the terminal.", "コードブロック、差分、ファイルのプレビュー、ターミナル。"),
    terminal: t("Terminal output, independent from code blocks and diffs.", "コードブロックや差分とは別にターミナルの出力に適用されます。"),
  };
  const stageOptions = stage === "dev" ? [
    ["artwork", t("Dev artwork", "開発版のアートワーク")], ["nightly-artwork", t("Nightly artwork", "ナイトリー版のアートワーク")],
    ["pill", t("Version pill", "バージョンラベル")], ["none", t("None", "なし")],
  ] as const : [
    ["artwork", t("None", "なし")], ["nightly-artwork", t("Nightly artwork", "ナイトリー版のアートワーク")],
    ["dev-artwork", t("Dev artwork", "開発版のアートワーク")],
  ] as const;
  const options: readonly (readonly [DeviceSettings["environmentIdentification"], string])[] =
    stageOptions.some(([value]) => value === device.environmentIdentification) ? stageOptions
      : [...stageOptions, [device.environmentIdentification,
        device.environmentIdentification === "pill" ? t("Version pill", "バージョンラベル") : t("None", "なし")]];
  return <>
    <ThemeCards device={device} save={save}/>
    <Section title={t("Interface", "インターフェイス")}>
      <Row title={t("Chat width", "チャットの幅")} id="appearance-chat-width" description={t(
        "Set how wide messages and the composer can grow on large screens.", "大きな画面でメッセージと入力欄を広げられる幅を設定します。")}
        reset={device.chatWidth !== "comfortable" ? () => void save({ chatWidth: "comfortable" }) : undefined}>
        <Choice label={t("Chat width", "チャットの幅")} value={device.chatWidth}
          choices={[["comfortable", t("Comfortable", "標準"), t("Comfortable (default)", "標準 (デフォルト)")], ["wide", t("Wide", "広い")], ["full", t("Full", "全幅")]]}
          onChange={chatWidth => void save({ chatWidth })}/>
      </Row>
      <Row title={t("Thread details", "スレッドの詳細")} id="thread-details-items" description={t(
        "Choose what the thread details card shows.", "スレッド詳細カードに表示する項目を選びます。")}
        reset={hidden ? () => void save({ threadDetailsHiddenItems: "" }) : undefined}>
        <VisibilityMenu label={t("Thread details", "スレッドの詳細")}
          heading={t("Show in thread details", "スレッドの詳細に表示")}
          items={detailItems.map(([key, en, ja]) => [key, t(en, ja)] as const)}
          checked={key => showsThreadDetail(key, hidden)} change={changeDetail}
          reset={hidden ? () => void save({ threadDetailsHiddenItems: "" }) : undefined}/>
      </Row>
      {providerInvoke && <SidebarLimits device={device} save={save} invoke={providerInvoke}/>}
      <Row title={t("Group sidebar by project", "サイドバーをプロジェクトごとにまとめる")} id="boring-sidebar"
        description={t("Group threads into project folders.", "スレッドをプロジェクトのフォルダにまとめます。")}>
        <Toggle label={t("Group sidebar by project", "サイドバーをプロジェクトごとにまとめる")}
          value={device.groupThreadsByProject} onChange={groupThreadsByProject => void save({ groupThreadsByProject })}/>
      </Row>
      {device.groupThreadsByProject && <Row title={t("Separate icon and title rows", "アイコン行とタイトル行に分ける")} id="boring-sidebar-multiline"
        description={t("Customize icons, hover actions and spacing below.", "下の設定でアイコンやホバー操作、余白を調整できます。")}>
        <Toggle label={t("Separate icon and title rows", "アイコン行とタイトル行に分ける")} value={device.sidebarFolderRowsMultiline}
          onChange={sidebarFolderRowsMultiline => void save({ sidebarFolderRowsMultiline })}/>
      </Row>}
      {device.groupThreadsByProject && device.sidebarFolderRowsMultiline &&
        <Row title={t("Sidebar device icon", "サイドバーの端末アイコン")} id="sidebar-device-icon"
          description={machineName ?? t("This Mac", "このMac")}
          reset={device.sidebarDeviceIcon !== defaultDeviceSettings.sidebarDeviceIcon
            ? () => void save({ sidebarDeviceIcon: defaultDeviceSettings.sidebarDeviceIcon }) : undefined}>
          <div role="group" aria-label={t("Sidebar device icon", "サイドバーの端末アイコン")}
            className="flex flex-wrap gap-0.5 rounded-lg bg-muted p-1">
            {sidebarDeviceIcons.map(icon => {
              const [Glyph, en, ja] = deviceIcons[icon];
              const active = device.sidebarDeviceIcon === icon;
              return <Button key={icon} size={Glyph ? "icon" : "sm"} variant={active ? "outline" : "ghost-muted"}
                aria-pressed={active} aria-label={t(en, ja)} title={t(en, ja)} onClick={() => void save({ sidebarDeviceIcon: icon })}>
                {Glyph ? <Glyph aria-hidden/> : t(en, ja)}
              </Button>;
            })}
          </div>
        </Row>}
      <Row title={t("Environment identification", "環境の識別")} id="environment-identification"
        description={t("Show Dev or Nightly artwork in the sidebar header.", "サイドバーの上部に開発版またはナイトリー版のアートワークを表示します。")}
        reset={device.environmentIdentification !== "artwork" ? () => void save({ environmentIdentification: "artwork" }) : undefined}>
        <Choice label={t("Environment identification", "環境の識別")} value={device.environmentIdentification} choices={options}
          onChange={environmentIdentification => void save({ environmentIdentification })}/>
      </Row>
    </Section>
    {device.groupThreadsByProject && device.sidebarFolderRowsMultiline &&
      <SidebarLayoutEditor device={device} save={sidebarRowLayout => save({ sidebarRowLayout })}/>}
    <Section title={t("Typography", "タイポグラフィ")}>
      {roles.filter(([family]) => typography.separate || family === "sans" || family === "code").map(([family, size, min, max, en, ja, id]) => {
        const label = family === "code" && !typography.separate ? t("Monospace font", "等幅フォント") : t(en, ja);
        const mono = family === "code" || family === "terminal";
        const defaults = defaultDeviceSettings.typography;
        const defaultFamily = mono ? "Menlo" : "SF Pro";
        const set = (value: string) => save({ typography: { [family]: value } });
        const ariaLabel = t(label + " family", label + " のファミリー");
        const preview = family === "composer" || (family === "sans" && !typography.separate) ? <PromptFontPreview/>
          : mono ? <>
            {family === "code" && <CodeFontPreview/>}
            {(family === "terminal" || !typography.separate) &&
              <TerminalFontPreview size={typography[size]} family={typography[family]}/>}
          </> : undefined;
        return <Row key={family} title={label} id={id} description={descriptions[family]} preview={preview}
          reset={typography[family] || typography[size] !== defaults[size] ?
            () => void save({ typography: { [family]: "", [size]: defaults[size] } }) : undefined}>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto @min-[32rem]/settings-row:flex-nowrap">
            <div className="min-w-36 flex-1 sm:w-44 sm:flex-none">
              {fonts.status === "granted" ? <FontFamilyPicker ariaLabel={ariaLabel} defaultFamily={defaultFamily}
                selectedFamily={typography[family]} requireMonospace={mono} onSelect={set}/>
                : <DraftField className="min-w-0 flex-1" label={ariaLabel} value={typography[family]}
                  placeholder={defaultFamily} onSave={set}/>}
            </div>
            <FieldSelect className="w-22 shrink-0" aria-label={t(en + " size", ja + "サイズ")} value={typography[size]}
              onValueChange={picked => void save({ typography: { [size]: Number(picked) } })}>
              {Array.from({ length: max - min + 1 }, (_, offset) =>
                <SelectItem hideIndicator key={min + offset} value={String(min + offset)}>{min + offset} px</SelectItem>)}
            </FieldSelect>
          </div>
        </Row>;
      })}
      <Row title={t("Word wrap", "折り返し")} id="word-wrap" description={t(
        "Wrap long lines in code blocks, diffs, and file previews by default.", "コードブロック、差分、ファイルのプレビューで、長い行をデフォルトで折り返します。")}
        reset={!device.wordWrap ? () => void save({ wordWrap: true }) : undefined}>
        <Toggle label={t("Wrap code, diffs, and file previews by default", "コード、差分、ファイルのプレビューをデフォルトで折り返す")}
          value={device.wordWrap} onChange={wordWrap => void save({ wordWrap })}/>
      </Row>
      <AdvancedSettings reveal={anchor === "separate-fonts" || anchor === "font-smoothing" ? anchor : undefined}>
        <Row title={t("Separate fonts", "フォントを個別に設定")} id="separate-fonts"
          description={t("Set the prompt, code, and terminal fonts separately instead of one monospace font.",
            "1 つの等幅フォントの代わりに、プロンプト、コード、ターミナルのフォントを個別に設定します。")}>
          <Toggle label={t("Separate fonts", "フォントを個別に設定")} value={typography.separate}
            onChange={separate => void save({ typography: { separate } })}/>
        </Row>
        <Row title={t("Font smoothing", "フォントのスムージング")} id="font-smoothing"
          description={t("Use thinner grayscale text smoothing instead of the macOS default.", "macOS のデフォルトの代わりに、細めのグレースケールのテキストスムージングを使用します。")}
          reset={!device.fontSmoothing ? () => void save({ fontSmoothing: true }) : undefined}>
          <Toggle label={t("Font smoothing", "フォントのスムージング")} value={device.fontSmoothing}
            onChange={fontSmoothing => void save({ fontSmoothing })}/>
        </Row>
      </AdvancedSettings>
    </Section>
  </>;
}
