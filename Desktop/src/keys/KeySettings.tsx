// Adapted from T3 Code v0.1.16, apps/web/src/components/settings/KeybindingsSettings.tsx (MIT).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { CircleAlert, Ellipsis, FileJson, Keyboard as KeyboardIcon, Plus, Search, TriangleAlert, X } from "lucide-react";
import { Row, Section } from "../settings/components";
import { Button } from "../ui/button";
import { Combobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxSearchInput, ComboboxTrigger } from "../ui/combobox";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd, KbdGroup } from "../ui/kbd";
import { SelectButton } from "../ui/select";
import { SettingsGroup } from "../ui/SettingsGroup";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WhenClauseControl } from "./KeyCondition";
import { t } from "../i18n";
import type { DeviceSettings } from "../settings/contract";
import { commandTitle, compareCommands, keyCommands, type KeyCommand, type KeyRule } from "./commands";
import { captureShortcut, knownWhenVariables, resolveRule, ruleIdentity, shortcutParts, whenExpression } from "./config";
import type { KeybindingState, KeyInvoke, KeyRequest } from "./contract";
import { bindingConflicts, buildKeybindingRows, filterKeybindingGroups, type KeybindingRow } from "./rows";
import { parseKeybindingShortcut, parseKeybindingWhenExpression } from "./parsing";
import { composingKey, keyboardPlatform } from "./useKeybindings";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import "./keys.css";

export interface KeySettingsProps {
  invoke: KeyInvoke;
  state?: KeybindingState;
  focusCommand?: KeyCommand;
  sendShortcut?: DeviceSettings["sendShortcut"];
}

interface Editor {
  command?: KeyCommand;
  key: string;
  when: string;
  row?: KeybindingRow;
}

function Shortcut({ value }: { value: string }) {
  const chord = parseKeybindingShortcut(value);
  if (!chord) return null;
  return <KbdGroup aria-label={value}>
    {shortcutParts(chord, keyboardPlatform).map((part, index) => <Kbd key={index}>{part}</Kbd>)}
  </KbdGroup>;
}

function conflictsText(names: readonly string[]) {
  return t("Conflicts with " + names.join(", "), names.join("、") + " と競合しています");
}

export function KeySettings({ invoke, state, focusCommand, sendShortcut }: KeySettingsProps) {
  const [local, setLocal] = useState<KeybindingState>();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<Editor>();
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const record = useRef<HTMLInputElement>(null);
  const [conditionValid, setConditionValid] = useState(true);
  const adding = editor && !editor.row;
  const saved = state ?? local;
  const rows = useMemo(() => buildKeybindingRows(saved, sendShortcut, keyboardPlatform), [saved, sendShortcut]);
  const conflictsByRow = useMemo(() => new Map(rows.map(row =>
    [row.id, bindingConflicts(rows, row.rule, row.id, keyboardPlatform, sendShortcut)],
  )), [rows, sendShortcut]);
  const grouped = filterKeybindingGroups(rows, query);
  const options = useMemo(() => [...keyCommands].sort((a, b) => compareCommands(a, b, commandTitle)), []);

  useEffect(() => {
    if (state !== undefined) return;
    let current = true;
    void invoke({ action: "read" }).then(result => { if (current) setLocal(result.state); })
      .catch(error => { if (current) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { current = false; };
  }, [invoke, state]);
  useEffect(() => {
    if (!focusCommand) return;
    setQuery("");
    const task = setTimeout(() => {
      const target = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-key-command]") ?? [])
        .find(row => row.dataset.keyCommand === focusCommand)?.querySelector<HTMLElement>(".hvc-key-assigned");
      target?.scrollIntoView?.({ block: "center" });
      target?.focus({ preventScroll: true });
    });
    return () => clearTimeout(task);
  }, [focusCommand]);
  useEffect(() => { if (recording) record.current?.focus(); }, [recording, editor?.row?.id]);

  const pendingRule: KeyRule | undefined = editor?.command && {
    command: editor.command, key: editor.key, when: editor.when.trim() || undefined,
  };
  const valid = conditionValid && pendingRule && pendingRule.key.length <= 64 && (pendingRule.when?.length ?? 0) <= 256 && resolveRule(pendingRule);
  const changed = pendingRule && (!editor?.row || ruleIdentity(pendingRule) !== editor.row.id);
  const collisions = pendingRule ? bindingConflicts(rows, pendingRule, editor?.row?.id, keyboardPlatform, sendShortcut) : [];

  function focusRow(id?: string) {
    requestAnimationFrame(() => {
      if (root.current?.querySelector(".hvc-key-editor")) return;
      const target = id ? Array.from(root.current?.querySelectorAll<HTMLElement>("[data-key-row]") ?? [])
        .find(row => row.dataset.keyRow === id)?.querySelector<HTMLButtonElement>(".hvc-key-assigned")
        : root.current?.querySelector<HTMLButtonElement>(".hvc-key-add");
      target?.focus({ preventScroll: true });
    });
  }
  function dismissEditor() {
    focusRow(editor?.row?.id);
    setEditor(undefined);
    setConditionValid(true);
    setRecording(false);
  }
  function openRow(row: KeybindingRow) {
    setEditor({
      row, command: row.rule.command, key: row.unassigned ? "" : row.rule.key,
      when: row.unassigned ? row.original?.when ?? "" : row.rule.when ?? "",
    });
    setRecording(true);
  }
  function startAdding() {
    setConditionValid(true);
    setEditor({ key: "", when: "" });
    setRecording(false);
  }
  async function execute(request: KeyRequest, after?: () => void) {
    if (saving) return;
    setSaving(true);
    setFailure(undefined);
    try {
      const result = await invoke(request);
      setLocal(result.state);
      after?.();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }
  function submit() {
    if (!valid || !changed || !pendingRule || recording || saving) return;
    void execute({ action: "save", rule: pendingRule, replacing: editor?.row?.savedRule }, () => {
      setEditor(undefined);
      focusRow(ruleIdentity(pendingRule));
    });
  }
  function recordKey(event: KeyboardEvent<HTMLInputElement>) {
    if (!editor || composingKey(event.nativeEvent) || event.key === "Tab") return;
    if (!recording && event.key === "Enter" && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) submit();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      if (editor.row) dismissEditor();
      else setRecording(false);
      return;
    }
    const key = captureShortcut(event.nativeEvent, keyboardPlatform);
    if (key) {
      if (editor.row && key === editor.row.rule.key && editor.when === (editor.row.rule.when ?? "")) {
        dismissEditor();
        return;
      }
      setEditor({ ...editor, key });
      setRecording(false);
    }
  }

  function rowMenu(row: KeybindingRow, title: string) {
    return <span className="flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
      <Menu>
        <MenuTrigger render={<Button type="button" size="icon-sm" variant="ghost-muted" disabled={saving}
          aria-label={t("Actions for " + title, title + " の操作")} />}>
          <Ellipsis className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
        {row.source === "Custom" && row.original && <MenuItem disabled={saving} onClick={() => {
          const { original } = row;
          if (!original) return;
          void execute({ action: "save", rule: original, replacing: row.savedRule }, () => focusRow(ruleIdentity(original)));
        }}>{t("Reset to default", "既定に戻す")}</MenuItem>}
        {row.source === "Default" && <MenuItem disabled={saving} variant="destructive" onClick={() => {
          const rule = { ...row.rule, when: "false" };
          void execute({ action: "save", rule, replacing: row.savedRule }, () => focusRow(ruleIdentity(rule)));
        }}>{t("Unassign", "割り当てを解除")}</MenuItem>}
        {row.source === "Custom" && !row.unassigned && <MenuItem disabled={saving} variant="destructive" onClick={() => {
          void execute({ action: "remove", rule: row.savedRule });
        }}>{t("Remove", "削除")}</MenuItem>}
        </MenuPopup>
      </Menu>
    </span>;
  }

  function condition(title: string, row?: KeybindingRow) {
    const current = editor && editor.row?.id === row?.id ? editor : undefined;
    if (row?.unassigned && !current) return t("No keyboard shortcut assigned. Click Unassigned to set one.",
      "ショートカットは未割り当てです。未割り当てをクリックして設定できます。");
    const expression = current?.when ?? row?.rule.when ?? "";
    const value = expression ? parseKeybindingWhenExpression(expression) ?? undefined : undefined;
    return <span className="flex h-6 min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-xs leading-none text-muted-foreground/70">{t("When", "条件")}</span>
      <WhenClauseControl editLabel={t("Edit condition for " + title, title + " の when 句を編集")}
        expression={expression} value={value} variables={knownWhenVariables} onValidityChange={setConditionValid}
        onChange={node => {
          const when = node ? whenExpression(node) : "";
          const key = current?.key ?? row?.rule.key ?? "";
          if (row && key === row.rule.key && when === (row.rule.when ?? "")) setEditor(undefined);
          else setEditor({ row, command: row?.rule.command ?? current?.command, key, when });
        }} />
    </span>;
  }

  function warning(names: readonly string[]) {
    if (!names.length) return null;
    const label = conflictsText(names);
    return <Tooltip>
      <TooltipTrigger render={<span aria-label={label} tabIndex={0} className="inline-flex size-5 items-center justify-center text-warning" />}>
        <TriangleAlert className="size-3.5" />
        <span role="status" className="sr-only">{label}</span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>;
  }

  const save = <Button size="sm" onClick={submit} disabled={!valid || !changed || recording || saving}>
    {saving ? t("Saving", "保存中") : t("Save", "保存")}
  </Button>;

  function capture(title: string) {
    if (!editor) return null;
    return <Input data-keybinding-capture="" ref={record} size="sm" font="mono" className="w-44" autoComplete="off"
      spellCheck={false} disabled={saving} maxLength={64} aria-label={t("Keybinding for " + title, title + " のキーボードショートカット")}
      value={recording ? "" : editor.key} placeholder={recording ? t("Press shortcut", "ショートカットを押して") : t("Unassigned", "未割り当て")}
      onFocus={() => setRecording(true)} onClick={() => setRecording(true)} onBlur={() => setRecording(false)}
      onChange={event => setEditor({ ...editor, key: event.target.value })} onKeyDown={recordKey} />;
  }

  const addTitle = t("New keybinding", "新しいキーボードショートカット");
  const openFile = t("Open keybindings.json", "keybindings.json を開く");
  const search = t("Search keybindings", "キーボードショートカットを検索");

  return <div className="hvc-key-settings flex min-w-0 flex-col gap-8" ref={root}
    aria-label={t("Keybindings", "キーボードショートカット")}
    onKeyDown={event => {
      if (editor && !event.defaultPrevented && !composingKey(event.nativeEvent) && event.key === "Escape" &&
          event.currentTarget.contains(event.target as Node)) {
        event.stopPropagation();
        event.preventDefault();
        dismissEditor();
      }
    }}>
    <Section title={t("Keybindings", "キーボードショートカット")}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4">
        <InputGroup className="min-w-0 basis-full **:[input]:h-9 sm:basis-0 sm:flex-1 sm:**:[input]:h-8">
          <InputGroupAddon><Search aria-hidden className="size-3.5" /></InputGroupAddon>
          <InputGroupInput type="text" role="searchbox" enterKeyHint="search" size="sm" value={query}
            placeholder={search} aria-label={search} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key !== "Escape" || composingKey(event.nativeEvent)) return;
              event.preventDefault();
              event.stopPropagation();
              if (query) setQuery("");
              else event.currentTarget.blur();
            }} />
        </InputGroup>
        <Button className="hvc-key-add" type="button" variant="outline" disabled={!!editor || saving} onClick={startAdding}>
          <Plus aria-hidden className="size-4" />{t("Add keybinding", "キーボードショートカットを追加")}
        </Button>
        <Tooltip>
          <TooltipTrigger render={<Button type="button" variant="outline" size="icon" disabled={saving} aria-label={openFile}
            onClick={() => void execute({ action: "openFile" })} />}><FileJson aria-hidden className="size-4" /></TooltipTrigger>
          <TooltipPopup>{openFile}</TooltipPopup>
        </Tooltip>
      </div>
    </Section>
    {saved?.loadFailure && <p className="hvc-key-error" role="alert">
      <CircleAlert size={16} />{t("Couldn't read keybindings.json. Defaults are active.", "keybindings.json を読み込めませんでした。既定の割り当てを使用します。")} {saved.loadFailure}
    </p>}
    {failure && <p className="hvc-key-error" role="alert"><CircleAlert size={16} />{failure}</p>}
    {adding && editor && <SettingsGroup className="hvc-key-editor bg-muted/15">
      <Row title={addTitle} description={condition(editor.command ? commandTitle(editor.command) : addTitle)}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <CommandSelect options={options} rows={rows} selected={editor.command}
            choose={command => setEditor({ ...editor, command })} />
          {warning(collisions)}
          {capture(editor.command ? commandTitle(editor.command) : addTitle)}
          {save}
          <Button size="icon-sm" variant="ghost-muted" aria-label={t("Cancel new keybinding", "新しいキーボードショートカットをキャンセル")}
            onClick={dismissEditor} disabled={saving}><X className="size-3.5" /></Button>
        </div>
      </Row>
    </SettingsGroup>}
    {grouped.map(group => <Section key={group.id} title={group.title}>
      {group.rows.map(row => {
        const title = commandTitle(row.rule.command);
        const edit = editor?.row?.id === row.id;
        const names = edit ? collisions : conflictsByRow.get(row.id) ?? [];
        return <div key={row.id} className={"group/row" + (edit ? " hvc-key-editor" : "")}
          data-key-command={row.rule.command} data-key-row={row.id}>
          <Row title={<Tooltip><TooltipTrigger render={<span className="flex min-w-0 items-center gap-2" />}>
            <span>{title}</span>
            {row.source === "Custom" && <span className="rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground">
              {t("Custom", "カスタム")}</span>}
          </TooltipTrigger><TooltipPopup>{row.rule.command}</TooltipPopup></Tooltip>}
            description={condition(title, row)}>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {warning(names)}
              {rowMenu(row, title)}
              {edit && changed && save}
              {edit && (recording || changed || !conditionValid) ? capture(title) : <button type="button"
                className="hvc-key-assigned -mr-1.5 inline-flex h-8 cursor-pointer items-center rounded-md border border-transparent px-1.5 sm:h-7 outline-none transition-colors hover:border-border/70 hover:bg-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/24"
                aria-label={t("Change shortcut for " + title, title + " のショートカットを編集: " + (row.unassigned ? "未割り当て" : row.labels.join(", ")))}
                disabled={saving} onClick={() => openRow(row)}>
                {row.unassigned ? <span className="text-sm text-muted-foreground">{t("Unassigned", "未割り当て")}</span>
                  : row.labels.length > 1 ? <KbdGroup>{row.labels.map(label => <Kbd key={label}>{label}</Kbd>)}</KbdGroup>
                    : row.rule.command === "composer.sendAlternate" && row.labels[0] ? <Kbd>{row.labels[0]}</Kbd>
                      : <Shortcut value={row.rule.key} />}
              </button>}
            </div>
          </Row>
        </div>;
      })}
    </Section>)}
    {!grouped.length && <p className="flex items-center justify-center gap-2 py-7 text-sm text-muted-foreground">
      <KeyboardIcon size={17} />{t("No matching keybindings.", "一致するキーボードショートカットがありません。")}
    </p>}
  </div>;
}

function CommandSelect({ options, rows, selected, choose }: {
  options: KeyCommand[]; rows: readonly KeybindingRow[]; selected?: KeyCommand; choose: (command: KeyCommand) => void;
}) {
  const title = t("Command", "コマンド");
  const search = t("Search", "検索");
  return <Combobox items={options} defaultOpen autoHighlight itemToStringLabel={commandTitle}
    filter={(command, query) => [command, commandTitle(command)].some(label => label.toLowerCase().includes(query.toLowerCase()))}
    value={selected ?? null} onValueChange={value => { if (value) choose(value); }}>
    <ComboboxTrigger aria-label={title} render={<SelectButton size="sm" />} className="w-56">
      {selected ? commandTitle(selected) : title}
    </ComboboxTrigger>
    <ComboboxPopup aria-label={title} className="w-96">
      <ComboboxSearchInput autoFocus placeholder={search} aria-label={search} />
      <ComboboxEmpty>{t("No results found.", "結果が見つかりません。")}</ComboboxEmpty>
      <ComboboxList>
        {(command: KeyCommand) => {
          const shortcuts = rows.filter(row => row.rule.command === command && !row.unassigned);
          return <ComboboxItem key={command} value={command}>
            <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
              <span>{commandTitle(command)}</span>
              {shortcuts.length > 0 && <span className="flex shrink-0 flex-col items-end gap-1">
                {shortcuts.flatMap(row => row.labels.map(label => <Kbd key={row.id + label} title={row.rule.when}>{label}</Kbd>))}
              </span>}
            </div>
          </ComboboxItem>;
        }}
      </ComboboxList>
    </ComboboxPopup>
  </Combobox>;
}
