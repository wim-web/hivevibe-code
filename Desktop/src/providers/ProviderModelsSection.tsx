// Adapted from T3 Code v0.1.16, components/settings/ProviderModelsSection.tsx (MIT).
import { ArrowDown, ArrowUp, Plus, Star, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { account, type Workspace } from "../domain";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ProviderEntry, ProviderModel, ProviderRequest } from "./contract";
import { providerModelRows } from "./model";

type ModelRow = ReturnType<typeof providerModelRows>[number];
type Apply = (request: ProviderRequest) => Promise<boolean>;

function ModelAction({name, tip, disabled, pressed, onClick, children}: {
  name: string; tip: string; disabled?: boolean; pressed?: boolean; onClick: () => void; children: ReactNode;
}) {
  return <Tooltip>
    <TooltipTrigger render={<Button size="icon-micro" variant="ghost-muted" disabled={disabled}
      aria-label={name} aria-pressed={pressed} onClick={onClick} />}>{children}</TooltipTrigger>
    <TooltipPopup>{tip}</TooltipPopup>
  </Tooltip>;
}

function modelCapabilities(model: ProviderModel, flagMissingReasoning: boolean) {
  const labels: string[] = [];
  if (model.options?.some(option => option.id === "fastMode" || (option.id === "serviceTier" &&
    option.type === "select" && option.options.some(item => item.id === "fast" || item.label === "Fast")))) {
    labels.push(t("Fast mode", "高速モード"));
  }
  if (flagMissingReasoning && !model.efforts?.length && !model.levels?.length &&
    model.id !== "default" && model.id !== "auto") labels.push(t("No reasoning", "推論なし"));
  return labels.join(" · ");
}

function ModelListRow({row, provider, accountID, filtering, canMoveUp, canMoveDown, flagMissingReasoning, apply, busy}: {
  row: ModelRow; provider: string; accountID: string; filtering: boolean; canMoveUp: boolean; canMoveDown: boolean;
  flagMissingReasoning: boolean; apply: Apply; busy: boolean;
}) {
  const {model, group, custom} = row;
  const {id, name} = model;
  const hidden = group === "hidden";
  const star = group === "favorite";
  return <div data-model-slug={id} className={cn(
    "grid h-7 grid-cols-[1.5rem_minmax(0,1fr)_auto_minmax(5.5rem,auto)_auto] items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/30",
    hidden && "opacity-50")}>
    <ModelAction name={star ? t("Remove " + name + " from favorites", name + " をお気に入りから削除")
      : t("Add " + name + " to favorites", name + " をお気に入りに追加")}
      tip={star ? t("Remove from favorites", "お気に入りから削除") : t("Add to favorites", "お気に入りに追加")}
      pressed={star} disabled={busy} onClick={() => void apply({type: "favoriteModel", provider, model: id, account: accountID})}>
      <Star className={cn("size-3", star && "fill-current text-warning")} />
    </ModelAction>
    <span className="flex min-w-0 items-baseline gap-2">
      <Tooltip>
        <TooltipTrigger render={<span tabIndex={0} className="flex min-w-0 items-baseline gap-2 overflow-hidden" />}>
          <span className={cn("max-w-full shrink-0 truncate text-xs", hidden ? "text-muted-foreground" : "text-foreground/90")}>{name}</span>
          {name !== id && <code className="truncate font-mono text-2xs text-muted-foreground/70">{id}</code>}
        </TooltipTrigger>
        <TooltipPopup align="start"><div>{name}</div>
          {name !== id && <code className="font-mono text-2xs text-muted-foreground">{id}</code>}
        </TooltipPopup>
      </Tooltip>
      {custom && <span className="shrink-0 text-2xs text-muted-foreground/70">{t("custom", "カスタム")}</span>}
    </span>
    <span className="text-2xs text-muted-foreground/70">
      {!custom && <span className="hidden sm:inline">{modelCapabilities(model, flagMissingReasoning)}</span>}
    </span>
    <span className="flex shrink-0 items-center justify-end gap-0.5">
      {!hidden && !filtering && <>
        <ModelAction name={t("Move " + name + " up", name + " を上に移動")} tip={t("Move up", "上に移動")}
          disabled={busy || !canMoveUp} onClick={() => void apply({type: "moveModel", provider, model: id, direction: "up"})}>
          <ArrowUp className="size-3" />
        </ModelAction>
        <ModelAction name={t("Move " + name + " down", name + " を下に移動")} tip={t("Move down", "下に移動")}
          disabled={busy || !canMoveDown} onClick={() => void apply({type: "moveModel", provider, model: id, direction: "down"})}>
          <ArrowDown className="size-3" />
        </ModelAction>
      </>}
      {custom && <ModelAction name={t("Remove " + id, id + " を削除")} tip={t("Remove custom model", "カスタムモデルを削除")}
        disabled={busy} onClick={() => void apply({type: "customModel", provider, model: id, remove: true})}>
        <X className="size-3" />
      </ModelAction>}
    </span>
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0 items-center" />}>
        <Switch size="sm" checked={!hidden} disabled={busy || custom}
          onCheckedChange={checked => void apply({type: "hideModel", provider, model: id, hidden: !checked})}
          aria-label={t("Show " + name + " in the model picker", name + " をモデルの選択メニューに表示")} />
      </TooltipTrigger>
      <TooltipPopup>{custom ? t("Custom models are always shown in the picker", "カスタムモデルは常に選択メニューに表示されます")
        : hidden ? t("Hidden from picker", "選択メニューで非表示") : t("Shown in picker", "選択メニューに表示")}</TooltipPopup>
    </Tooltip>
  </div>;
}

export function ProviderModelsSection({entry, workspace, apply, busy}: {
  entry: ProviderEntry; workspace: Workspace; apply: Apply; busy: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState("");
  const cancel = () => { setAdding(false); setInput(""); };
  const accountID = entry.profiles[0] ? account(entry.profiles[0]) : entry.id;
  const rows = providerModelRows(entry, workspace.favoriteModels);
  const query = filter.trim().toLowerCase();
  const visible = query ? rows.filter(({model}) => (model.id + " " + model.name).toLowerCase().includes(query)) : rows;
  const favorites = rows.filter(row => row.group === "favorite").length;
  const hidden = rows.filter(row => row.group === "hidden").length;
  const builtIn = rows.filter(row => !row.custom).length;
  const allHidden = hidden === builtIn;
  const flagMissingReasoning = rows.some(({model}) => model.efforts?.length || model.levels?.length);
  const placeholder = entry.family === "codex" ? "gpt-6.7-codex-ultra-preview" : entry.family === "claude" ? "claude-sonnet-5"
    : entry.family === "opencode" ? "openai/gpt-5" : "model-slug";
  return <div className="px-3 py-3 sm:px-4">
    <p className="mb-3 text-xs text-muted-foreground">{entry.kind === "piSignIn" || entry.kind === "apiKey"
      ? t("For models missing from Pi, add a definition to Pi’s models.json and refresh providers.",
        "Pi にないモデルは Pi の models.json に定義を追加し、プロバイダーを更新してください。")
      : t("Model preferences and custom models are saved in this workspace.",
        "モデルの設定とカスタムモデルはこのワークスペースに保存されます。")}</p>
    <div className="lg:flex lg:h-full lg:min-h-0 lg:flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {(rows.length > 8 || filter) && <Input nativeInput size="sm" className="w-56 max-w-full" value={filter}
          onChange={event => setFilter(event.target.value)} onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || (!filter && !event.repeat)) return;
            event.stopPropagation();
            setFilter("");
          }} placeholder={t("Filter models", "モデルを絞り込む")} aria-label={t("Filter models", "モデルを絞り込む")} spellCheck={false} />}
        <div className="flex items-center gap-2">
          {builtIn > 0 && <Button size="xs" variant="ghost-muted" disabled={busy}
            onClick={() => void apply({type: "hideAllModels", provider: entry.id, hidden: !allHidden})}>
            {allHidden ? t("Enable all", "すべて有効にする") : t("Disable all", "すべて無効にする")}
          </Button>}
          <span className="text-xs text-muted-foreground">
            {t(rows.length + (rows.length === 1 ? " model" : " models"), rows.length + " 個のモデル")}
            {favorites > 0 && " · " + t(favorites + (favorites === 1 ? " favorite" : " favorites"), "お気に入り " + favorites + " 件")}
            {hidden > 0 && " · " + t(hidden + " hidden", hidden + " 件非表示")}
          </span>
        </div>
        {!adding && <Button size="xs" variant="ghost-muted" className="-me-2 ml-auto" onClick={() => setAdding(true)}>
          <Plus className="size-3" />{t("Add custom model", "カスタムモデルを追加")}
        </Button>}
      </div>
      <div data-hvc-provider-models className="mt-2 -mx-2 max-h-64 overflow-y-auto lg:max-h-none lg:min-h-0 lg:flex-1">
        {!visible.length && <p className="px-2 py-2 text-xs text-muted-foreground">
          {query ? t("No models match.", "一致するモデルがありません。")
            : t("No models reported for this provider yet.", "このプロバイダーのモデルはまだ報告されていません。")}</p>}
        {visible.map((row, index) => {
          const sameGroup = visible[index - 1]?.group === row.group;
          const heading = row.group === "favorite" ? t("Favorites", "お気に入り") : row.group === "hidden"
            ? t("Hidden from picker", "選択メニューで非表示") : favorites > 0 ? t("All", "すべて") : undefined;
          return <div key={row.model.id}>
            {!sameGroup && heading && <div className={cn("px-2 pb-1.5 text-2xs text-muted-foreground", index ? "pt-5" : "pt-1")}>{heading}</div>}
            <ModelListRow row={row} provider={entry.id} accountID={accountID} filtering={!!query} canMoveUp={sameGroup}
              canMoveDown={visible[index + 1]?.group === row.group} flagMissingReasoning={flagMissingReasoning} apply={apply} busy={busy} />
          </div>;
        })}
      </div>
      {adding && <form className="mt-3 flex flex-col gap-2 sm:flex-row" onSubmit={async event => {
        event.preventDefault();
        if (!busy && input.trim() && await apply({type: "customModel", provider: entry.id, model: input.trim()})) cancel();
      }}>
        <Input nativeInput size="sm" autoFocus readOnly={busy} value={input} aria-label={t("Model ID", "モデル ID")}
          placeholder={placeholder} spellCheck={false} onChange={event => setInput(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }} />
        <div className="flex shrink-0 gap-2">
          <Button type="submit" size="sm" variant="outline" disabled={busy}>{t("Add", "追加")}</Button>
          <Button size="sm" variant="ghost" onClick={cancel}>{t("Cancel", "キャンセル")}</Button>
        </div>
      </form>}
    </div>
  </div>;
}
