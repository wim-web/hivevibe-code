import { maxPanesPerGroup, type TerminalDirection, type TerminalGroup, type TerminalState } from './contract';

export type TerminalLayout = Omit<TerminalState, 'revision'>;

export const emptyTerminalLayout: TerminalLayout = { open: false, activePane: null, groups: [] };

export function activeTerminalGroup(state: TerminalLayout): TerminalGroup | undefined {
  return state.groups.find((group) => group.panes.some((pane) => pane === state.activePane));
}

export function canSplitTerminal(state: TerminalLayout): boolean {
  return (activeTerminalGroup(state)?.panes.length ?? 0) < maxPanesPerGroup;
}

// Pane insertion and close selection follow T3 Code v0.1.12, apps/web/src/terminalUiStateStore.ts.
export function addTerminal(
  state: TerminalLayout, pane: number, direction?: TerminalDirection, appendSplit = false,
): TerminalLayout {
  const group = direction === undefined ? undefined : activeTerminalGroup(state);
  if (!group || direction === undefined) {
    return {
      open: true,
      activePane: pane,
      groups: [...state.groups, { id: pane, panes: [pane], direction: 'horizontal' }],
    };
  }
  const index = appendSplit ? group.panes.length : group.panes.findIndex((item) => item === state.activePane) + 1;
  const panes = group.panes.toSpliced(index, 0, pane);
  return {
    open: true,
    activePane: pane,
    groups: state.groups.map((item) => item === group ? { ...group, direction, panes } : item),
  };
}

export function selectTerminal(state: TerminalLayout, pane: number): TerminalLayout {
  if (!state.groups.some((group) => group.panes.includes(pane)) || state.activePane === pane) return state;
  return { ...state, activePane: pane };
}

export function cycleTerminal(state: TerminalLayout, offset: -1 | 1): TerminalLayout {
  const panes = state.groups.flatMap((group) => group.panes);
  const index = panes.findIndex((pane) => pane === state.activePane);
  const next = panes[(index + offset + panes.length) % panes.length];
  return next === undefined ? state : selectTerminal(state, next);
}

export function removeTerminal(state: TerminalLayout, pane: number, preferLast = false): TerminalLayout {
  const group = state.groups.find((item) => item.panes.includes(pane));
  if (!group) return state;
  const index = group.panes.indexOf(pane);
  const siblings = group.panes.filter((item) => item !== pane);
  const groups = state.groups.flatMap((item) => item !== group ? [item] :
    siblings.length ? [{ ...item, panes: siblings }] : []);
  if (!groups.length) return emptyTerminalLayout;
  if (state.activePane !== pane) return { ...state, groups };

  const remaining = groups.flatMap((item) => item.panes).sort((left, right) => left - right);
  const sibling = preferLast ? siblings.at(-1) : siblings[index] ?? siblings[index - 1];
  const next = sibling ??
    remaining.find((candidate) => candidate > pane) ?? remaining.at(-1) ?? null;
  return { ...state, activePane: next, groups };
}

export const defaultDrawerHeight = 280;

export function drawerHeightLimits(viewport: number, reserved: number): { min: number; max: number } {
  const max = Math.min(Math.max(180, Math.floor(viewport * 0.75)), Math.max(0, Math.floor(viewport - reserved)));
  return { min: Math.min(180, max), max };
}

export function clampDrawerHeight(height: number, limits: { min: number; max: number }): number {
  const proposed = Number.isFinite(height) ? Math.round(height) : defaultDrawerHeight;
  return Math.max(limits.min, Math.min(limits.max, proposed));
}
