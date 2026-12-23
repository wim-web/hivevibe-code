import { ArrowDown, ArrowUp, Bot, Check, CircleCheck, CircleDashed, CircleDot, CornerLeftUp, Ellipsis, Folder,
  GitPullRequestArrow, GripVertical, Laptop, Layers, Quote, RotateCcw, Terminal, type LucideIcon } from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";
import { t } from "../i18n";
import { ProviderMark } from "../providers/ProviderMark";
import { deviceIcons } from "../sidebar/deviceIcons";
import { FolderRow, folderRowStyle } from "../sidebar/FolderRow";
import { Button } from "../ui/button";
import { Section, Toggle } from "./components";
import type { DeviceSettings } from "./contract";
import { defaultSidebarRow, sidebarRowSchema, type SidebarRowLayout, type SidebarSlot } from "./sidebarLayout";
import "./sidebarLayout.css";

type Group = "icons" | "actions";
type Tab = Group | "sizes";
type SlotID = SidebarSlot["id"];
const items: Record<SlotID, [LucideIcon | undefined, string, string]> = {
  status: [CircleCheck, "Status", "状態"], provider: [undefined, "Provider", "プロバイダー"],
  device: [Laptop, "Device", "端末"], pr: [GitPullRequestArrow, "PR", "PR"], issue: [CircleDot, "Issue", "Issue"],
  terminal: [Terminal, "Terminal / background", "ターミナル・バックグラウンド"],
  subagents: [Bot, "Subagents", "サブエージェント"], origin: [CornerLeftUp, "Parent", "親スレッド"],
  family: [Layers, "Child count", "子スレッド数"],
  quote: [Quote, "Quote", "引用"], settle: [Check, "Settle", "対応済み"], menu: [Ellipsis, "Menu", "メニュー"],
};
const measures = [
  ["titleSize", "Title text", "タイトル文字"], ["iconSize", "Icons", "アイコン"],
  ["iconGap", "Icon spacing", "アイコン間隔"], ["rowGap", "Row spacing", "行間"],
  ["padding", "Vertical padding", "上下の余白"], ["inset", "Left padding", "左の余白"],
  ["actionSize", "Action icons", "操作アイコン"], ["actionGap", "Action spacing", "操作の間隔"],
] as const;

function Options<T extends string>({ label, options, value, change }: {
  label: string; options: [T, string][]; value: T; change: (next: T) => void;
}) {
  return <div role="group" className="sl-options" aria-label={label}>{options.map(([key, text]) =>
    <button type="button" key={key} aria-pressed={key === value} onClick={() => change(key)}>{text}</button>)}</div>;
}

function Sizes({ layout, change }: { layout: SidebarRowLayout; change: (patch: Partial<SidebarRowLayout>) => void }) {
  const [editing, setEditing] = useState<{ key: string; value: string }>();
  return measures.map(([key, en, ja]) => {
    const label = t(en, ja);
    const range = sidebarRowSchema.shape[key];
    const props = { min: range.minValue!, max: range.maxValue!, step: 1 };
    return <div className="sl-size" key={key}>
      <span>{label}</span>
      <input type="range" {...props} aria-label={label} value={layout[key]}
        onChange={event => change({ [key]: event.target.valueAsNumber })}/>
      <label><input type="number" {...props} aria-label={label + " (px)"} value={editing?.key === key ? editing.value : layout[key]}
        onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        }} onChange={event => {
          const input = event.currentTarget;
          setEditing({ key, value: input.value });
          if (input.value && input.validity.valid) change({ [key]: input.valueAsNumber });
        }} onBlur={() => setEditing(undefined)}/>px</label>
    </div>;
  });
}

function Preview({ layout, device, hover, setHover, draggingRow }: {
  layout: SidebarRowLayout; device: DeviceSettings; hover: boolean; setHover: (value: boolean) => void; draggingRow?: string;
}) {
  const [status, setStatus] = useState<"working" | "done" | "read">("done");
  const Machine = deviceIcons[device.sidebarDeviceIcon][0];
  const titles = [
    t("Improve the sidebar", "左メニューの改善"),
    t("Remember thread order for each project", "プロジェクトごとのスレッド並び順を保存する"),
    t("Move notifications back", "通知の表示位置を元に戻す"),
  ];
  const state = (badge: typeof status) => badge !== "read" && <span className="hvc-sidebar-status" data-status={badge}>
    {badge === "working" ? <CircleDashed/> : <CircleCheck/>}</span>;
  return <div className="sl-preview">
    <h4>{t("Preview", "プレビュー")}</h4>
    <div className="hvc-sidebar" style={folderRowStyle(layout)}>
      <div className="sl-folder"><Folder size={16}/>hivevibe-code</div>
      {titles.map((text, i) => <div key={i} data-preview-row={i}
        className={"hvc-sidebar-thread hvc-sidebar-thread-folder is-multiline" + (!i ? " is-selected" : " is-receded")}
        data-actions-visible={(draggingRow !== undefined ? draggingRow === String(i) : hover && i === 1) || undefined}>
        <div className="hvc-sidebar-thread-content">
          <FolderRow layout={layout} title={<span className="hvc-sidebar-thread-title">{text}</span>}
            time={[t("now", "今"), t("3m", "3分前"), t("12m", "12分前")][i]}
            icons={{
              status: state(i === 0 ? status : i === 1 ? "working" : "read"),
              provider: <ProviderMark provider={i === 1 ? "claude" : "codex"}/>,
              device: Machine && <Machine/>, pr: !i && <GitPullRequestArrow className="text-[var(--pr-open)]"/>,
              terminal: i === 1 && <Terminal/>, subagents: i === 1 && <Bot/>,
              issue: i === 2 && <CircleDot/>, origin: i === 2 && <CornerLeftUp/>, family: i === 2 && <span className="hvc-sidebar-family-count">2</span>,
            }}
            actions={{ quote: i > 0 && <span className="hvc-sidebar-hover-button"><Quote/></span>,
              settle: <span className="hvc-sidebar-hover-button"><Check/></span>,
              menu: <span className="hvc-sidebar-hover-button"><Ellipsis/></span> }}/>
        </div>
      </div>)}
    </div>
    <div className="sl-field"><span>{t("First thread", "先頭の状態")}</span>
      <Options label={t("Preview status", "プレビューの状態")} value={status} change={setStatus}
        options={[["working", t("Working", "作業中")], ["done", t("Done", "完了")], ["read", t("Read", "既読")]]}/>
    </div>
    <div className="sl-field"><span>{t("Preview hover", "ホバーを再現")}</span>
      <Toggle label={t("Preview hover", "ホバーを再現")} value={hover} onChange={setHover}/>
    </div>
  </div>;
}

function reorder(layout: SidebarRowLayout, group: Group, from: number, to: number) {
  const next = structuredClone(layout);
  const list: SidebarSlot[] = next[group];
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item!);
  return next;
}

export function SidebarLayoutEditor({ device, save }: {
  device: DeviceSettings; save: (value: SidebarRowLayout) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<SidebarRowLayout>();
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<Tab>("icons");
  const [hover, setHover] = useState(false);
  const [moving, setMoving] = useState<{ id: string; previewRow?: string }>();
  const layout = draft ?? device.sidebarRowLayout;
  const changed = JSON.stringify(layout) !== JSON.stringify(device.sidebarRowLayout);
  const change = (patch: Partial<SidebarRowLayout>) => setDraft({ ...layout, ...patch });
  function update(group: Group, index: number, patch: Partial<Pick<SidebarSlot, "display" | "reserve">>) {
    const next = structuredClone(layout);
    Object.assign(next[group][index]!, patch);
    setDraft(next);
  }

  // Keep the initial slot centers while dragging, including when the preview skips absent icons.
  const drag = useRef<{ pointerId: number; move: (e: PointerEvent) => void; cancel: () => void } | null>(null);
  function start(e: PointerEvent<HTMLDivElement>) {
    if (saving || e.button !== 0 || drag.current) return;
    const target = (e.target as Element).closest<HTMLElement>("[data-row-item], .sl-handle");
    if (!target || target.getAttribute("aria-hidden") === "true") return;
    const horizontal = !!target.dataset.rowItem;
    const row = horizontal ? target : target.parentElement!;
    const id = row.dataset.rowItem ?? row.dataset.settingItem;
    const group = layout.actions.some(item => item.id === id) ? "actions" : "icons";
    const list = layout[group];
    const positions = Array.from(row.parentElement!.children, el => {
      const rect = el.getBoundingClientRect();
      return { center: horizontal ? rect.left + rect.width / 2 : rect.top + rect.height / 2,
        index: list.findIndex(item => item.id === (el.getAttribute("data-row-item") ?? el.getAttribute("data-setting-item"))) };
    }).filter(p => p.index >= 0);
    const origin = positions.find(p => list[p.index]?.id === id);
    if (!origin || !id) return;
    const from = origin.index;
    const offset = origin.center - (horizontal ? e.clientX : e.clientY);
    e.currentTarget.setPointerCapture(e.pointerId);
    setMoving({ id, previewRow: target.closest<HTMLElement>("[data-preview-row]")?.dataset.previewRow });
    let last = from;
    drag.current = {
      pointerId: e.pointerId,
      cancel: () => setDraft(draft),
      move: event => {
        if (event.pointerId !== e.pointerId) return;
        const coord = (horizontal ? event.clientX : event.clientY) + offset;
        const to = positions.reduce((a, b) => Math.abs(b.center - coord) < Math.abs(a.center - coord) ? b : a).index;
        if (to !== last) setDraft(reorder(layout, group, from, to));
        last = to;
      },
    };
  }
  function finish(event: PointerEvent) {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    if (event.type !== "pointerup") drag.current.cancel();
    drag.current = null;
    setMoving(undefined);
  }

  function slotList(group: Group) {
    const list = layout[group];
    return <>
      <div className="sl-labels"><span>{t("Order", "並び順")}</span><span>{t("Show", "表示")}</span><span>{t("If absent", "ないとき")}</span></div>
      <div className="sl-slots">
        {list.map(({ id, display, reserve }, i) => {
          const [Glyph, en, ja] = items[id];
          const label = t(en, ja);
          const shift = (step: number) => {
            if (list[i + step]) setDraft(reorder(layout, group, i, i + step));
          };
          return <div key={id} className="sl-slot" data-setting-item={id} data-moving={moving?.id === id || undefined}>
            <button type="button" className="sl-handle" title={label} aria-label={t("Move " + label, label + "を移動")}
              onKeyDown={event => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                shift(event.key === "ArrowUp" ? -1 : 1);
              }}>
              <GripVertical/>{Glyph ? <Glyph/> : <ProviderMark provider="codex"/>}<span>{label}</span>
            </button>
            <div className="sl-move">
              <Button size="icon-micro" variant="ghost-muted" aria-label={t("Move " + label + " up", label + "を上へ")}
                disabled={!i} onClick={() => shift(-1)}><ArrowUp/></Button>
              <Button size="icon-micro" variant="ghost-muted" aria-label={t("Move " + label + " down", label + "を下へ")}
                disabled={i === list.length - 1} onClick={() => shift(1)}><ArrowDown/></Button>
            </div>
            <select aria-label={t("Show " + label, label + "の表示")} value={display} onChange={event => {
              const value = event.target.value;
              if (value === "always" || value === "hover" || value === "hidden") update(group, i, { display: value });
            }}>
              <option value="always">{t("Always", "常時")}</option>
              <option value="hover">{t("On hover", "ホバー時")}</option>
              <option value="hidden">{t("Never", "非表示")}</option>
            </select>
            {group === "icons" || id === "quote" ? <select aria-label={t("When " + label + " is absent", label + "がないとき")}
              disabled={display === "hidden"} value={reserve ? "reserve" : "pack"}
              onChange={event => update(group, i, { reserve: event.target.value === "reserve" })}>
              <option value="reserve">{t("Reserve", "枠を残す")}</option>
              <option value="pack">{t("Close gap", "詰める")}</option>
            </select> : <span className="text-center text-muted-foreground">—</span>}
          </div>;
        })}
      </div>
      <p className="text-xs text-muted-foreground">{t("Drag in the list or preview, or use the up and down arrows.",
        "一覧かプレビューでドラッグして並べ替えます。上下キーでも移動できます。")}</p>
    </>;
  }

  return <Section id="sidebar-row-layout" title={t("Sidebar thread layout", "サイドバーのスレッド表示")}
    action={<Button variant="ghost-muted" size="compact" disabled={saving} onClick={() => setDraft(defaultSidebarRow)}>
      <RotateCcw/>{t("Reset layout", "初期値に戻す")}</Button>}>
    <div className="sl-editor" aria-busy={saving} inert={saving} onPointerDown={start}
      onPointerMove={event => drag.current?.move(event)} onPointerUp={finish}
      onPointerCancel={finish} onLostPointerCapture={finish}>
      <div className="sl-grid">
        <div className="sl-controls">
          <Options<Tab> label={t("Layout settings", "表示設定")} value={tab}
            change={next => { setTab(next); if (next !== "sizes") setHover(next === "actions"); }}
            options={[["icons", t("Icons", "アイコン")], ["actions", t("Hover actions", "ホバー操作")], ["sizes", t("Sizes & spacing", "サイズと余白")]]}/>
          {tab === "sizes" ? <Sizes layout={layout} change={change}/> : <>
            {tab === "icons" ? <>
              <div className="sl-field"><span>{t("Top row", "上段")}</span>
                <Options label={t("Top row", "上段")} value={layout.titleFirst ? "title" : "icons"}
                  change={v => change({ titleFirst: v === "title" })} options={[["icons", t("Icons", "アイコン")], ["title", t("Title", "タイトル")]]}/>
              </div>
              <div className="sl-field"><span>{t("Title", "タイトル")}</span>
                <Options label={t("Title lines", "タイトルの行数")} value={String(layout.titleLines)}
                  change={v => change({ titleLines: v === "1" ? 1 : 2 })} options={[["1", t("One line", "1行")], ["2", t("Up to two", "最大2行")]]}/>
              </div>
            </> : <>
              <div className="sl-field"><span>{t("Action position", "操作の位置")}</span>
                <Options label={t("Action position", "操作の位置")} value={layout.actionSide}
                  change={actionSide => change({ actionSide })} options={[["left", t("Left", "左端")], ["right", t("Right", "右端")]]}/>
              </div>
              <div className="sl-field"><span>{t("Time when actions are hidden", "操作が隠れているときに時刻を表示")}</span>
                <Toggle label={t("Show time", "時刻を表示")} value={layout.showTime} onChange={showTime => change({ showTime })}/>
              </div>
            </>}
            {slotList(tab)}
          </>}
        </div>
        <Preview layout={layout} device={device} hover={hover} setHover={setHover} draggingRow={moving?.previewRow}/>
      </div>
      <div className="sl-footer">
        <Button variant="ghost" size="sm" disabled={!changed} onClick={() => setDraft(undefined)}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" disabled={!changed} onClick={async () => {
          setSaving(true);
          if (await save(layout)) setDraft(undefined);
          setSaving(false);
        }}>{t("Apply layout", "表示を適用")}</Button>
      </div>
    </div>
  </Section>;
}
