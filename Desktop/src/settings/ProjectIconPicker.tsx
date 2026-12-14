// Adapted from T3 Code v0.1.16, components/settings/ProjectIconPickerDialog.tsx (MIT).
import { useState } from "react";
import { t } from "../i18n";
import type { Project } from "../domain";
import { projectMonogram } from "../remote/projectMonogram";
import { ProjectIcon } from "../sidebar/controls";
import { projectColor, projectTint } from "../sidebar/projectColors";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { firstEmoji, monogramText, projectIconSymbols, projectIconTints, type SettingsProjectIcon } from "./contract";

const emojis = ["💻", "🛠️", "🚀", "🤖", "✨", "⚡", "🌐", "📱", "☁️", "📦", "📚", "🧪",
                                 "🔒", "🎮", "🎵", "🎬", "🖼️", "🔥", "💡", "🧩", "📊", "🐙", "🌱", "🌈"];
const iconLabels = [
  ["Folder", "フォルダ"], ["Code", "コード"], ["Terminal", "ターミナル"], ["Globe", "地球"],
  ["Server", "サーバー"], ["Database", "データベース"], ["Sparkles", "きらめき"], ["Mobile", "モバイル"],
  ["Desktop", "デスクトップ"], ["Cloud", "クラウド"], ["Package", "パッケージ"], ["Book", "本"], ["Science", "実験"],
  ["Shield", "シールド"], ["Game", "ゲーム"], ["Music", "音楽"], ["Picture", "写真"], ["Shopping", "買い物"],
  ["Branch", "ブランチ"], ["Tools", "ツール"], ["Layers", "レイヤー"],
] as const;

export function ProjectIconPicker({ project, close, apply }: {
  project: Project; close: () => void; apply: (icon: SettingsProjectIcon | undefined) => Promise<boolean>;
}) {
  const existing = project.icon;
  const [mode, setMode] = useState<"monogram" | "emoji" | "symbol">(existing && "emoji" in existing ? "emoji"
    : existing && "symbol" in existing ? "symbol" : existing && "monogram" in existing ? "monogram" : "symbol");
  const [letters, setLetters] = useState(existing && "monogram" in existing ? existing.monogram._0 : projectMonogram(project.title));
  const [emoji, setEmoji] = useState(existing && "emoji" in existing ? existing.emoji._0 : "💻");
  const [customEmoji, setCustomEmoji] = useState(() => emojis.includes(emoji) ? "" : emoji);
  const [color, setColor] = useState(() => {
    const prior = existing && ("monogram" in existing ? existing.monogram._1 : "symbol" in existing ? existing.symbol._1 : undefined);
    const automatic = projectColor(project.title).value;
    return projectIconTints.find(tint => tint === (prior ?? automatic)) ?? "blue";
  });
  const [symbol, setSymbol] = useState(() =>
    projectIconSymbols.find(symbol => existing && "symbol" in existing && existing.symbol._0 === symbol) ?? "folder");
  const normalizedLetters = monogramText(letters);
  const normalizedEmoji = firstEmoji(customEmoji.trim() || emoji);
  const icon = mode === "symbol" ? { symbol: { _0: symbol, _1: color } }
    : mode === "monogram" && normalizedLetters ? { monogram: { _0: normalizedLetters, _1: color } }
    : mode === "emoji" && normalizedEmoji ? { emoji: { _0: normalizedEmoji } } : undefined;
  const tile = "flex aspect-square cursor-pointer items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring";
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogPopup className="w-full sm:w-[32rem]">
      <DialogHeader>
        <DialogTitle>{t("Choose project icon", "プロジェクトのアイコンを選択")}</DialogTitle>
        <DialogDescription>{t("Choose an icon, emoji, or monogram.", "アイコン、絵文字、またはモノグラムを選んでください。")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex min-h-0 flex-col">
        <ToggleGroup aria-label={t("Icon type", "アイコンの種類")} variant="segmented" value={[mode]} onValueChange={next => {
          const [value] = next;
          if (value === "symbol" || value === "emoji" || value === "monogram") setMode(value);
        }}>
          <Toggle value="symbol">{t("Icons", "アイコン")}</Toggle>
          <Toggle value="emoji">{t("Emoji", "絵文字")}</Toggle>
          <Toggle value="monogram">{t("Monogram", "モノグラム")}</Toggle>
        </ToggleGroup>
        {mode !== "emoji" && <div>
          <div className="mb-2 text-xs font-medium text-muted-foreground">{t("Color", "色")}</div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("Icon color", "アイコンの色")}>
            {projectIconTints.map(tint => <button type="button" data-slot="project-color" key={tint} aria-label={tint} aria-pressed={tint === color}
              className={cn("flex size-6 cursor-pointer items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring",
                color === tint && "border-foreground/64")} onClick={() => setColor(tint)}>
              <span className={cn("size-4 rounded-full", projectTint(tint).swatch)} />
            </button>)}
          </div>
        </div>}
        {mode === "symbol" ? <ScrollArea scrollFade className="max-h-64">
          <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
            {projectIconSymbols.map((item, index) => <button type="button" data-slot="project-icon" key={item}
              aria-label={t(iconLabels[index]![0], iconLabels[index]![1])} aria-pressed={symbol === item}
              className={cn(tile, symbol === item && "border-border bg-accent")} onClick={() => setSymbol(item)}>
              <ProjectIcon project={{...project, icon: {symbol: {_0: item, _1: color}}}} size={22} />
            </button>)}
          </div>
        </ScrollArea> : mode === "monogram" ? <div className="flex items-center gap-4 py-2">
          <ProjectIcon project={{...project, icon: {monogram: {_0: normalizedLetters ?? projectMonogram(project.title), _1: color}}}} size={48} />
          <div className="flex-1 space-y-2">
            <label htmlFor="project-monogram" className="text-sm font-medium">{t("Letters", "文字")}</label>
            <Input nativeInput id="project-monogram" value={letters} autoComplete="off" maxLength={64}
              onChange={event => setLetters(event.currentTarget.value)} aria-invalid={!normalizedLetters} aria-describedby="project-monogram-hint" />
            <p id="project-monogram-hint" className="text-xs text-muted-foreground">
              {t("One or two letters or numbers.", "1〜2 文字の英字または数字。")}
            </p>
          </div>
        </div> : <>
          <ScrollArea scrollFade className="max-h-64">
            <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
              {emojis.map(item => <button type="button" data-slot="project-icon" key={item} aria-label={item} aria-pressed={emoji === item}
                className={cn(tile, "text-xl", emoji === item && "border-border bg-accent")}
                onClick={() => { setEmoji(item); setCustomEmoji(""); }}>{item}</button>)}
            </div>
          </ScrollArea>
          <div>
            <div className="mb-2 text-xs font-medium text-muted-foreground">{t("Or paste any emoji", "または絵文字を貼り付け")}</div>
            <Input nativeInput aria-label={t("Custom emoji", "カスタム絵文字")} placeholder={t("Paste an emoji", "絵文字を貼り付け")}
              value={customEmoji} maxLength={64} aria-invalid={!normalizedEmoji} onChange={event => {
                const value = event.currentTarget.value;
                setCustomEmoji(value);
                const next = firstEmoji(value);
                if (next) setEmoji(next);
              }} />
          </div>
        </>}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={close}>{t("Cancel", "キャンセル")}</Button>
        <Button disabled={!icon} onClick={() => { if (icon) void apply(icon); }}>{t("Save icon", "アイコンを保存")}</Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
