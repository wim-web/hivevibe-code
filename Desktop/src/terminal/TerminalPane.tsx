import { terminalAppearance } from "./appearance";
import { useLayoutEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { t } from '../i18n';
import type { KeyCommand } from '../keys/contract';
import { dispatchKeybinding, useKeybindingContext, useKeyRules } from '../keys/useKeybindings';
import {
  chunkTerminalWrite, type TerminalData, type TerminalEvent, type TerminalRequest, type TerminalResponse,
  type TerminalTarget,
} from './contract';

export type InvokeTerminal = (request: TerminalRequest) => Promise<TerminalResponse>;
export type SubscribeTerminal = (listener: (event: TerminalEvent) => void) => () => void;
export type TerminalShortcut =
  | { kind: 'hide' }
  | { kind: 'new' }
  | { kind: 'split'; direction: 'horizontal' | 'vertical' }
  | { kind: 'cycle'; offset: -1 | 1 };

type TerminalPaneProps = TerminalTarget & {
  pane: number;
  active: boolean;
  visible: boolean;
  focusRevision: number;
  invoke: InvokeTerminal;
  subscribe: SubscribeTerminal;
  select: () => void;
  perform: (shortcut: TerminalShortcut) => void;
  onError: (message: string) => void;
};

function terminalShortcut(command: KeyCommand): TerminalShortcut | undefined {
  switch (command) {
    case 'terminal.toggle': return { kind: 'hide' };
    case 'terminal.new': return { kind: 'new' };
    case 'terminal.split': return { kind: 'split', direction: 'horizontal' };
    case 'terminal.splitVertical': return { kind: 'split', direction: 'vertical' };
    case 'terminal.previous': return { kind: 'cycle', offset: -1 };
    case 'terminal.next': return { kind: 'cycle', offset: 1 };
  }
}

type InputRequest = Extract<TerminalRequest, { kind: 'input' }>;
const inputQueues = new Map<string, Promise<void>>();

// Ordered writes and interrupted bracketed paste recovery follow T3 Code v0.1.12,
// apps/web/src/components/terminal/terminalInputWriter.ts.
function sendInput(request: InputRequest, invoke: InvokeTerminal, onError: (message: string) => void): void {
  const key = JSON.stringify([request.threadID, request.surface, request.pane]);
  const previous = inputQueues.get(key) ?? Promise.resolve();
  const write = async () => {
    const chunks = chunkTerminalWrite(request.data);
    try {
      for (const data of chunks) await invoke({ ...request, data });
    } catch {
      if (chunks.length > 1 && request.data.startsWith('\x1b[200~') && request.data.endsWith('\x1b[201~')) {
        await invoke({ ...request, data: '\x1b[201~' }).catch(() => undefined);
      }
      onError(t('Could not send input to the terminal.', 'ターミナルに入力を送信できませんでした。'));
    }
  };
  const pending = previous.then(write);
  inputQueues.set(key, pending);
  void pending.finally(() => {
    if (inputQueues.get(key) === pending) inputQueues.delete(key);
  });
}

function suppressHostReplies(terminal: Terminal): void {
  terminal.parser.registerCsiHandler({ final: 'c' }, () => true);
  terminal.parser.registerCsiHandler({ prefix: '>', final: 'c' }, () => true);
  terminal.parser.registerCsiHandler({ final: 'n' }, () => true);
  terminal.parser.registerCsiHandler({ prefix: '?', final: 'n' }, () => true);
  terminal.parser.registerCsiHandler({ intermediates: '$', final: 'p' }, () => true);
  terminal.parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, () => true);
  terminal.parser.registerCsiHandler({ final: 't' }, (params) => params[0] === 18);
  terminal.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true);
}

export function TerminalPane(props: TerminalPaneProps) {
  const { threadID, surface, pane, active, visible, focusRevision } = props;
  const node = useRef<HTMLDivElement>(null);
  const viewport = useRef<{ terminal: Terminal; resize: () => void }>(null);
  const latest = useRef(props);
  latest.current = props;
  const rules = useKeyRules();
  const context = useKeybindingContext();
  const keybindings = useRef({ rules, context });
  keybindings.current = { rules, context };

  useLayoutEffect(() => {
    const container = node.current;
    if (!container) return;
    const target = { threadID, surface, pane };
    const terminal = new Terminal({ ...terminalAppearance(container), scrollback: 2_000, lineHeight: 1.2, cursorBlink: true, disableStdin: true });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    suppressHostReplies(terminal);
    terminal.open(container);
    terminal.textarea?.setAttribute('aria-label', t('Terminal ' + pane, 'ターミナル ' + pane));
    let disposed = false;
    let historyLoaded = false;
    let sequence = 0;
    const received: TerminalData[] = [];

    const write = (data: TerminalData) => {
      if (data.sequence <= sequence) return;
      sequence = data.sequence;
      terminal.write(data.data);
    };
    const unsubscribe = latest.current.subscribe((event) => {
      if (event.kind !== 'output' || event.threadID !== threadID || event.surface !== surface || event.pane !== pane) return;
      if (historyLoaded) write(event);
      else received.push(event);
    });
    const finishHistory = () => {
      if (disposed) return;
      historyLoaded = true;
      for (const output of received.splice(0)) write(output);
      terminal.write('', () => { if (!disposed) terminal.options.disableStdin = false; });
    };
    void latest.current.invoke({ kind: 'history', ...target }).then((response) => {
      if (disposed) return;
      if (response.kind === 'history') {
        sequence = response.sequence;
        terminal.write(response.data);
      }
      finishHistory();
    }, () => {
      if (disposed) return;
      latest.current.onError(t('Could not restore terminal output.', 'ターミナル出力を復元できませんでした。'));
      finishHistory();
    });

    const input = (data: string, binary?: boolean) => {
      if (!terminal.options.disableStdin && data) {
        sendInput({ kind: 'input', ...target, data, binary }, latest.current.invoke, latest.current.onError);
      }
    };
    terminal.onData((data) => input(data));
    terminal.onBinary((data) => input(data, true));
    terminal.onResize(({ cols, rows }) => {
      void latest.current.invoke({
        kind: 'resize', ...target, cols: Math.max(2, Math.min(500, cols)), rows: Math.max(2, Math.min(500, rows)),
      }).catch(() => latest.current.onError(t('Could not resize the terminal.', 'ターミナルのサイズを変更できませんでした。')));
    });
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !latest.current.visible) return true;
      const { rules, context } = keybindings.current;
      const handled = dispatchKeybinding(event, rules, {
        context: { ...context, terminalOpen: true, terminalFocus: true },
        onCommand(command) {
          const action = terminalShortcut(command);
          if (!action) return false;
          latest.current.perform(action);
          return true;
        },
      });
      if (handled) event.stopPropagation();
      return !handled;
    });
    const resize = () => {
      if (!latest.current.visible || !container.clientWidth || !container.clientHeight) return;
      const dimensions = fit.proposeDimensions();
      if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows)) return;
      terminal.resize(Math.max(2, Math.min(500, dimensions.cols)), Math.max(2, Math.min(500, dimensions.rows)));
    };
    const updateAppearance = () => {
      const next = terminalAppearance(container);
      terminal.options.theme = next.theme;
      terminal.options.fontFamily = next.fontFamily;
      terminal.options.fontSize = next.fontSize;
      resize();
    };
    const colors = new MutationObserver(updateAppearance);
    colors.observe(document.documentElement, { attributes: true });
    colors.observe(document.body, { attributes: true });
    const dimensions = new ResizeObserver(resize);
    dimensions.observe(container);
    viewport.current = { terminal, resize };
    return () => {
      disposed = true;
      unsubscribe();
      colors.disconnect();
      dimensions.disconnect();
      terminal.dispose();
      viewport.current = null;
    };
  }, [threadID, surface, pane]);

  useLayoutEffect(() => {
    const current = viewport.current;
    if (!visible || !current) return;
    const frame = requestAnimationFrame(() => {
      current.resize();
      if (active) current.terminal.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, visible, focusRevision]);

  const label = t(`Terminal ${pane}`, `ターミナル ${pane}`);
  return <div className="terminal-pane" data-active={active} onFocus={active ? undefined : props.select}>
    <div ref={node} className="terminal-viewport" aria-label={label} data-testid={`terminal-pane-${pane}`} />
  </div>;
}
