import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Plus, Square, SquareSplitHorizontal, SquareSplitVertical, SquareTerminal, Trash2, X } from 'lucide-react';
import { t } from '../i18n';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Popover, PopoverPopup, PopoverTrigger } from '../ui/popover';
import { effectiveShortcutLabel } from '../keys/config';
import { keyboardPlatform, useKeyRules } from '../keys/useKeybindings';
import { type TerminalRequest, type TerminalState, type TerminalTarget } from './contract';
import {
  activeTerminalGroup, canSplitTerminal, clampDrawerHeight, defaultDrawerHeight, drawerHeightLimits, emptyTerminalLayout,
} from './layout';
import type { InvokeTerminal, SubscribeTerminal, TerminalShortcut } from './TerminalPane';
import './terminal.css';

const TerminalPane = lazy(() => import('./TerminalPane').then(({ TerminalPane }) => ({ default: TerminalPane })));

export type TerminalDrawerProps = TerminalTarget & {
  invoke: InvokeTerminal;
  subscribe: SubscribeTerminal;
  confirmClose?: boolean;
  reservedHeight?: number;
  checkoutKey?: string;
  onOpenChange?: (open: boolean) => void;
  onNewSurface?: () => void;
  onHideSurface?: () => void;
  onEmptySurface?: () => void;
  terminalSurfaces?: readonly string[];
  onSelectSurface?: (surface: string) => void;
};

const initialState: TerminalState = { revision: -1, ...emptyTerminalLayout };
const storageKey = (threadID: string) => `terminal-drawer-height.${threadID}`;

function savedHeight(threadID: string): number {
  try {
    const saved = localStorage.getItem(storageKey(threadID));
    return saved === null ? defaultDrawerHeight : Number(saved);
  } catch {
    return defaultDrawerHeight;
  }
}

function saveHeight(threadID: string, height: number | undefined): void {
  try {
    if (height === undefined) localStorage.removeItem(storageKey(threadID));
    else localStorage.setItem(storageKey(threadID), String(height));
  } catch {
    // Terminal height is optional when the browser profile does not permit storage.
  }
}

export function TerminalCloseDialog({ pane, cancel, close }: { pane?: number; cancel: () => void; close: () => void }) {
  const question = pane === undefined ? t('Close this terminal?', 'このターミナルを閉じますか？')
    : t('Close terminal "Terminal ' + pane + '"?', 'ターミナル「ターミナル ' + pane + '」を閉じますか？');
  return <ConfirmDialog title={question} cancel={cancel} confirm={close}
    description={t('This stops the running process and clears its history.', '実行中のプロセスが停止し、履歴が消去されます。')} />;
}

export function TerminalDrawer(props: TerminalDrawerProps) {
  return <TerminalDrawerContent key={JSON.stringify([props.threadID, props.surface, props.checkoutKey])} {...props} />;
}

function TerminalDrawerContent(props: TerminalDrawerProps) {
  const { threadID, surface, reservedHeight = 210, confirmClose = true, onOpenChange } = props;
  const panel = surface !== undefined;
  const target = { threadID, surface };
  const rules = useKeyRules();
  const shortcut = (key: 'terminal.split' | 'terminal.splitVertical' | 'terminal.new') =>
    effectiveShortcutLabel(key, { platform: keyboardPlatform, terminalFocus: true, terminalOpen: true }, rules);
  const [state, setState] = useState<TerminalState>(initialState);
  const [error, setError] = useState('');
  const [closePane, setClosePane] = useState<number>();
  const [height, setHeight] = useState(() => savedHeight(threadID));
  const [dragHeight, setDragHeight] = useState<number>();
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight);
  const drawer = useRef<HTMLElement>(null);
  const drag = useRef<{ pointer: number; y: number; startHeight: number }>(null);
  const latest = useRef(props);
  latest.current = props;

  const activeGroup = activeTerminalGroup(state);
  const paneCount = state.groups.reduce((count, group) => count + group.panes.length, 0);
  const showList = paneCount > 1;
  const limits = drawerHeightLimits(viewportHeight, reservedHeight);
  const shownHeight = clampDrawerHeight(dragHeight ?? height, limits);
  const canSplit = canSplitTerminal(state);
  const commitHeight = (next: number) => {
    if (next <= 0 || next === clampDrawerHeight(height, limits)) return;
    setHeight(next);
    saveHeight(threadID, next);
  };

  const apply = (next: TerminalState) => setState((current) => next.revision >= current.revision ? next : current);
  const message = () => t('Could not update the terminal.', 'ターミナルを更新できませんでした。');

  useEffect(() => {
    let disposed = false;
    const unsubscribe = latest.current.subscribe((event) => {
      if (event.kind === 'state' && event.threadID === threadID && event.surface === surface) apply(event.state);
    });
    void latest.current.invoke({ kind: 'state', threadID, surface }).then((response) => {
      if (!disposed && response.kind === 'state') apply(response.state);
    }, () => {
      if (!disposed) setError(message());
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [threadID, surface]);

  useLayoutEffect(() => { onOpenChange?.(state.open); }, [onOpenChange, state.open]);

  useLayoutEffect(() => {
    const parent = drawer.current?.parentElement;
    if (panel || !parent) return;
    const measure = () => setViewportHeight(parent.clientHeight || window.innerHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    measure();
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [panel, paneCount > 0]);

  const dispatch = (request: TerminalRequest) => {
    setError('');
    void props.invoke(request).then((response) => {
      if (response.kind === 'focusSurface') props.onSelectSurface?.(response.surface);
      if (response.kind !== 'state') return;
      apply(response.state);
      if (request.kind === 'close' && response.state.groups.length === 0) {
        if (panel) props.onEmptySurface?.();
        else {
          setHeight(defaultDrawerHeight);
          saveHeight(threadID, undefined);
        }
      }
    }, () => setError(message()));
  };

  const perform = (command: TerminalShortcut) => {
    if (command.kind === 'new' && panel && props.onNewSurface) props.onNewSurface();
    else if (command.kind === 'hide' && panel && props.onHideSurface) props.onHideSurface();
    else if (command.kind === 'cycle' && panel && props.onSelectSurface) {
      dispatch({ ...command, ...target, surfaces: props.terminalSurfaces?.slice() });
    }
    else dispatch({ ...command, ...target });
  };
  const close = (pane: number) => dispatch({ kind: 'close', ...target, pane });
  const requestClose = (pane: number) => confirmClose ? setClosePane(pane) : close(pane);
  const select = (pane: number) => dispatch({ kind: 'select', ...target, pane });
  const dragTo = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    return clampDrawerHeight(start.startHeight + start.y - event.clientY, limits);
  };

  const actions = [
    {
      label: t('Split Terminal Horizontally', 'ターミナルを水平に分割'), testID: 'split-terminal-horizontal', shortcut: shortcut('terminal.split'),
      Icon: SquareSplitHorizontal, disabled: !canSplit,
      run: () => perform({ kind: 'split', direction: 'horizontal' }),
    },
    {
      label: t('Split Terminal Vertically', 'ターミナルを垂直に分割'), testID: 'split-terminal-vertical', shortcut: shortcut('terminal.splitVertical'),
      Icon: SquareSplitVertical, disabled: !canSplit,
      run: () => perform({ kind: 'split', direction: 'vertical' }),
    },
    {
      label: t('New Terminal', '新しいターミナル'), testID: 'new-terminal', shortcut: shortcut('terminal.new'),
      Icon: Plus, run: () => perform({ kind: 'new' }),
    },
    {
      label: t('Close Terminal', 'ターミナルを閉じる'), testID: 'close-terminal',
      Icon: Trash2, run: () => { if (state.activePane !== null) requestClose(state.activePane); },
    },
  ];

  if (!paneCount) return error ? <p className="terminal-error" role="alert">{error}</p> : null;

  // Adapted from T3 Code v0.1.16, apps/web/src/components/ThreadTerminalDrawer.tsx (MIT).
  const toolbar = <div role="group" aria-label={t('Terminal actions', 'ターミナル操作')}
    className={showList ? 'terminal-actions terminal-actions-strip' : 'terminal-actions terminal-actions-floating'}>
    {actions.map(({ label, testID, Icon, disabled, run, shortcut }) => {
      const title = disabled ? t(label + ' (max 4 per group)', label + ' (1 グループ最大 4 ペイン)')
        : shortcut ? label + ' (' + shortcut + ')' : label;
      return <Popover key={testID}>
        <PopoverTrigger openOnHover className="terminal-action" type="button" aria-label={title}
          data-testid={panel ? 'right-' + testID : testID} aria-disabled={disabled}
          onClick={disabled ? undefined : run}>
          <Icon className="size-3.25" aria-hidden />
        </PopoverTrigger>
        <PopoverPopup tooltipStyle side="bottom" sideOffset={6} align="center"
          className="pointer-events-none select-none">{title}</PopoverPopup>
      </Popover>;
    })}
  </div>;

  return <section
    ref={drawer}
    className={`terminal-drawer${panel ? ' terminal-panel' : ''}`}
    aria-label={panel ? t('Terminal panel', 'ターミナルパネル') : t('Terminal drawer', 'ターミナルドロワー')}
    style={panel ? undefined : { height: shownHeight }}
    hidden={!state.open}
  >
    {!panel && <div
      className="terminal-resize-handle"
      role="separator"
      aria-label={t('Resize Terminal Drawer', 'ターミナルドロワーのサイズを変更')}
      aria-orientation="horizontal"
      aria-valuenow={shownHeight}
      aria-valuemin={limits.min}
      aria-valuemax={limits.max}
      tabIndex={0}
      data-testid="terminal-drawer-resize-handle"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = { pointer: event.pointerId, y: event.clientY, startHeight: shownHeight };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => { const next = dragTo(event); if (next !== undefined) setDragHeight(next); }}
      onPointerUp={(event) => {
        const next = dragTo(event);
        if (next === undefined) return;
        drag.current = null;
        setDragHeight(undefined);
        commitHeight(next);
      }}
      onLostPointerCapture={() => { drag.current = null; setDragHeight(undefined); }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        commitHeight(clampDrawerHeight(shownHeight + (event.key === 'ArrowUp' ? 16 : -16), limits));
      }}
    />}
    <div className="terminal-body">
      <div className="terminal-groups">
        {state.groups.map((group) => <div
          className="terminal-group"
          data-direction={group.direction}
          key={group.id}
          hidden={group !== activeGroup}
        >
          <Suspense fallback={null}>{group.panes.map((pane) => <TerminalPane
            key={pane}
            {...target}
            pane={pane}
            visible={state.open && group === activeGroup}
            active={state.activePane === pane}
            focusRevision={state.revision}
            invoke={props.invoke}
            subscribe={props.subscribe}
            perform={perform}
            select={() => select(pane)}
            onError={setError}
          />)}</Suspense>
        </div>)}
      </div>
      {showList
        ? <div className="terminal-list">
          {toolbar}
          <div className="terminal-list-items">
            {state.groups.map((group) => {
              const split = group.panes.length > 1;
              const stacked = group.direction === 'vertical';
              const Icon = !split ? Square : stacked ? SquareSplitVertical : SquareSplitHorizontal;
              const title = !split ? t('Single', '単一') : stacked ? t('Stacked', '上下に分割') : t('Side by side', '左右に分割');
              return <div className="terminal-list-group" key={group.id}>
                <button
                  type="button"
                  className="terminal-list-heading"
                  aria-pressed={group === activeGroup}
                  data-testid={`terminal-tab-${group.id}`}
                  onClick={() => {
                    const pane = group === activeGroup ? state.activePane : group.panes[0];
                    if (pane != null) select(pane);
                  }}
                ><Icon size={12} aria-hidden="true" /><span>{title}</span><span>{group.panes.length}</span></button>
                {group.panes.map((pane) => {
                  const label = t(`Close Terminal ${pane}`, `ターミナル ${pane} を閉じる`);
                  return <div className="terminal-list-row" data-active={pane === state.activePane} key={pane}>
                    <button type="button" className="icon terminal-list-close" title={label} aria-label={label}
                      data-testid={`close-terminal-pane-${pane}`} onClick={() => requestClose(pane)}>
                      <SquareTerminal size={12} className="terminal-row-glyph" aria-hidden="true" />
                      <X size={12} className="terminal-row-close-glyph" aria-hidden="true" />
                    </button>
                    <button type="button" className="terminal-list-select" aria-pressed={pane === state.activePane}
                      data-testid={`terminal-row-${pane}`} onClick={() => select(pane)}>
                      {t(`Terminal ${pane}`, `ターミナル ${pane}`)}
                    </button>
                  </div>;
                })}
              </div>;
            })}
          </div>
        </div>
        : toolbar}
    </div>
    {error && <p className="terminal-error" role="alert">{error}</p>}
    {state.open && closePane !== undefined && <TerminalCloseDialog
      pane={closePane}
      cancel={() => setClosePane(undefined)}
      close={() => { setClosePane(undefined); close(closePane); }}
    />}
  </section>;
}
