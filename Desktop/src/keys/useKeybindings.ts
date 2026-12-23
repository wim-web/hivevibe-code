import { createContext, createElement, useContext, useEffect, useEffectEvent, useMemo, type ReactNode } from "react";
import type { KeyCommand, KeybindingState } from "./contract";
import {
  compileRules, compiledDefaults, defaultPlatform, effectiveRules, resolveCommand, type KeybindingContext,
  type ResolvedKeyRule,
} from "./config";

export const keyboardPlatform = typeof navigator === "undefined" ? defaultPlatform : navigator.platform || defaultPlatform;
const modalSelector = "dialog[open], [role='dialog'][aria-modal='true'], [data-keybinding-modal]";
const editorSelector = "input, textarea, select, [role=combobox], [role=listbox], [contenteditable]:not([contenteditable='false']), [role='textbox']";
const sharedKeybindings = createContext<{ rules?: ResolvedKeyRule[]; context?: KeybindingContext }>({});

export function KeybindingProvider({ state, context, children }: {
  state?: KeybindingState;
  context?: KeybindingContext;
  children: ReactNode;
}) {
  const rules = useMemo(() => state ? compileRules(effectiveRules(state.rules)) : compiledDefaults, [state?.rules]);
  const value = useMemo(() => ({ rules, context }), [rules, context]);
  return createElement(sharedKeybindings.Provider, { value }, children);
}

export function useKeybindingContext(): KeybindingContext | undefined {
  return useContext(sharedKeybindings).context;
}

export function useKeyRules(state?: KeybindingState): ResolvedKeyRule[] {
  const shared = useContext(sharedKeybindings).rules;
  return useMemo(() => state ? compileRules(effectiveRules(state.rules)) : shared ?? compiledDefaults, [state?.rules, shared]);
}

export function composingKey(event: Pick<KeyboardEvent, "isComposing" | "key" | "keyCode" | "metaKey">) {
  // Option+N is a dead key on macOS and part of the default Command+Option+N shortcut.
  return event.isComposing || event.keyCode === 229 || event.key === "Process" ||
    event.key === "Dead" && !event.metaKey;
}

export function activeKeyboardModal(owner: Document = document): Element | undefined {
  return Array.from(owner.querySelectorAll(modalSelector)).findLast(
    element => !element.closest("[hidden], [aria-hidden='true'], [inert]"),
  );
}

export interface KeybindingOptions {
  state?: KeybindingState;
  context?: KeybindingContext;
  blocked?: boolean;
  onCommand: (command: KeyCommand, event: KeyboardEvent) => boolean;
}

export function dispatchKeybinding(
  event: KeyboardEvent,
  rules: readonly ResolvedKeyRule[],
  { context = {}, blocked, onCommand }: Omit<KeybindingOptions, "state">,
): boolean {
  if (blocked || event.defaultPrevented || composingKey(event)) return false;
  const modified = event.metaKey || event.ctrlKey || event.altKey;
  if (event.key === "Tab" && !modified || event.key === "Escape" && !modified) return false;
  const documentTarget = (event.target instanceof Node ? event.target.ownerDocument : undefined) ?? document;
  const target = event.target instanceof Element ? event.target : documentTarget?.activeElement;
  if (target?.closest('[data-slot="select-popup"],[data-slot="menu-popup"]')) return false;
  const scope = target?.closest<HTMLElement>("[data-keybinding-scope]")?.dataset.keybindingScope;
  const terminalFocus = scope === "terminal" || Boolean(target?.closest(".xterm, .terminal-viewport"));
  const composerFocus = scope === "composer" || Boolean(target?.closest(".hvc-chat-composer .hvc-chat-prompt"));
  const previewFocus = scope === "preview" || scope === "browser";
  const usageFocus = scope === "usage";
  const resolvedContext: KeybindingContext = {
    platform: keyboardPlatform, terminalFocus, composerFocus, previewFocus, ...context,
  };
  const modelMenu = scope === "modelPicker";
  if (modelMenu) resolvedContext.modelPickerOpen = true;
  if (usageFocus) resolvedContext.usagePageOpen = true;

  if (!modified && (target?.closest(editorSelector) || resolvedContext.terminalFocus)) return false;
  const modal = activeKeyboardModal(documentTarget);
  if (modal && (!target || !modal.contains(target))) return false;
  if (modal && !resolvedContext.modelPickerOpen && !resolvedContext.usagePageOpen) return false;

  const command = resolveCommand(event, resolvedContext, rules);
  if (!command || (resolvedContext.modelPickerOpen && !command.startsWith("modelPicker.")) ||
    ((modal || usageFocus) && resolvedContext.usagePageOpen && !resolvedContext.modelPickerOpen && !command.startsWith("usage."))) {
    return false;
  }
  const terminalCommand = command.startsWith("terminal.") || command.startsWith("thread.jump.");
  if (resolvedContext.terminalFocus && !terminalCommand) return false;
  const repeats = command === "terminal.previous" || command === "terminal.next" ||
    command === "modelPicker.previousProvider" || command === "modelPicker.nextProvider";
  if (event.repeat && !repeats) {
    if (command === "rightPanel.close" || command === "terminal.toggle" ||
      resolvedContext.terminalFocus && command.startsWith("terminal.") ||
      resolvedContext.modelPickerOpen && command.startsWith("modelPicker.")) event.preventDefault();
    return event.defaultPrevented;
  }
  if (!onCommand(command, event)) return false;
  event.preventDefault();
  return true;
}

export function useKeybindings({ state, ...options }: KeybindingOptions) {
  const rules = useKeyRules(state);
  const shared = useKeybindingContext();
  const dispatch = useEffectEvent((event: KeyboardEvent) => dispatchKeybinding(event, rules, {
    ...options, context: { ...shared, ...options.context },
  }));
  useEffect(() => {
    const listener = (event: KeyboardEvent) => { dispatch(event); };
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);
}
