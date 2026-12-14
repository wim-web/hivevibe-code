import { t } from '../i18n';
import { shellHasChildren } from './activity';
import { formatCommandReport, type Translate } from './commandReport';
import {
  type TerminalDirection, type TerminalEvent, type TerminalRequest, type TerminalResponse,
  type TerminalState, type TerminalTarget,
} from './contract';
import {
  addTerminal, canSplitTerminal, cycleTerminal, emptyTerminalLayout,
  removeTerminal, selectTerminal, type TerminalLayout,
} from './layout';
import { TerminalSession } from './session';
import { ShellIntegration } from './shellIntegration';

export type TerminalLocation = { cwd: string; env?: NodeJS.ProcessEnv };

type TerminalServiceOptions = {
  resolve: (threadID: string) => TerminalLocation;
  emit: (event: TerminalEvent) => void;
  report: (threadID: string, text: string) => void | Promise<void>;
  translate?: Translate;
};

type TerminalScope = { layout: TerminalLayout; sessions: Map<number, TerminalSession> };
type ThreadTerminals = {
  nextPane: number;
  locations: Map<string, Map<string | undefined, TerminalScope>>;
};

export class TerminalService {
  private readonly threads = new Map<string, ThreadTerminals>();
  private readonly shells = new ShellIntegration();
  private readonly translate: Translate;
  private revision = 0;
  private activity = new Map<string, number>();
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(private readonly options: TerminalServiceOptions) {
    this.translate = options.translate ?? t;
  }

  handle(request: TerminalRequest): TerminalResponse {
    if (this.disposed) throw new Error('The terminal service is closed.');
    const { threadID } = request;
    const target: TerminalTarget = { threadID, surface: 'surface' in request ? request.surface : undefined };
    const location = this.options.resolve(threadID);
    const scope = this.scope(target, location.cwd);
    const layout = scope?.layout ?? emptyTerminalLayout;
    switch (request.kind) {
      case 'state':
        return this.state(layout);
      case 'history': {
        const pane = scope?.sessions.get(request.pane);
        return { kind: 'history', ...(pane?.history() ?? { pane: request.pane, sequence: 0, data: '' }) };
      }
      case 'open':
        if (!scope) return this.add(target, location);
        return this.update(target, scope, { ...layout, open: true });
      case 'toggle':
        if (!scope) return this.add(target, location);
        return this.update(target, scope, { ...layout, open: !layout.open });
      case 'hide':
        return scope ? this.update(target, scope, { ...layout, open: false }) : this.state(layout);
      case 'new':
        return this.add(target, location);
      case 'split':
        return canSplitTerminal(layout) ? this.add(target, location, request.direction) : this.state(layout);
      case 'select':
        return scope?.sessions.has(request.pane)
          ? this.update(target, scope, selectTerminal(layout, request.pane), true)
          : this.state(layout);
      case 'cycle':
        if (scope && target.surface !== undefined && request.surfaces?.includes(target.surface)) {
          return this.cyclePanel(target.threadID, target.surface, scope, location.cwd, request.surfaces, request.offset);
        }
        return scope ? this.update(target, scope, cycleTerminal(layout, request.offset)) : this.state(layout);
      case 'close':
        if (!scope || !scope.sessions.has(request.pane)) return this.state(layout);
        scope.sessions.get(request.pane)?.close();
        scope.sessions.delete(request.pane);
        if (!scope.sessions.size) this.forgetScope(target, location.cwd);
        return this.update(target, scope, removeTerminal(layout, request.pane, target.surface !== undefined));
      case 'closeSurface':
        return this.closeSurface(target);
      case 'resize':
        scope?.sessions.get(request.pane)?.resize(request.cols, request.rows);
        return { kind: 'ok' };
      case 'input':
        scope?.sessions.get(request.pane)?.input(request.data, request.binary);
        return { kind: 'ok' };
      case 'run': {
        const active = layout.activePane === null ? undefined : scope?.sessions.get(layout.activePane);
        const result = scope && active?.canRun
          ? this.update(target, scope, { ...layout, open: true }, true)
          : this.add(target, location);
        const selected = this.scope(target, location.cwd);
        if (selected && selected.layout.activePane !== null) {
          selected.sessions.get(selected.layout.activePane)?.run(request.command.trim());
        }
        return result;
      }
    }
  }

  runningShells(): { threadID: string; pid: number }[] {
    const running: { threadID: string; pid: number }[] = [];
    for (const [threadID, thread] of this.threads) {
      for (const surfaces of thread.locations.values()) {
        for (const scope of surfaces.values()) {
          for (const session of scope.sessions.values()) {
            const pid = session.pid;
            if (pid !== undefined && pid > 0) running.push({ threadID, pid });
          }
        }
      }
    }
    return running;
  }

  runningJobsByThread(): Record<string, number> {
    return Object.fromEntries(this.activity);
  }

  closeThread(threadID: string): void {
    const thread = this.threads.get(threadID);
    if (!thread) return;
    const surfaces = new Set(Array.from(thread.locations.values()).flatMap((location) => [...location.keys()]));
    for (const surface of surfaces) this.closeSurface({ threadID, surface });
    this.threads.delete(threadID);
    this.refreshActivity();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.activityTimer);
    this.activityTimer = undefined;
    for (const threadID of this.threads.keys()) this.closeThread(threadID);
    this.shells.dispose();
  }

  private scope({ threadID, surface }: TerminalTarget, cwd: string): TerminalScope | undefined {
    return this.threads.get(threadID)?.locations.get(cwd)?.get(surface);
  }

  private forgetScope({ threadID, surface }: TerminalTarget, cwd: string): void {
    const locations = this.threads.get(threadID)?.locations;
    const surfaces = locations?.get(cwd);
    surfaces?.delete(surface);
    if (surfaces?.size === 0) locations?.delete(cwd);
  }

  private add(target: TerminalTarget, { cwd, env }: TerminalLocation, direction?: TerminalDirection): TerminalResponse {
    const { threadID, surface } = target;
    const thread = this.threads.get(threadID) ?? { nextPane: 1, locations: new Map() };
    const surfaces = thread.locations.get(cwd) ?? new Map<string | undefined, TerminalScope>();
    const scope = surfaces.get(surface) ?? { layout: emptyTerminalLayout, sessions: new Map<number, TerminalSession>() };
    const pane = thread.nextPane++;
    this.threads.set(threadID, thread);
    thread.locations.set(cwd, surfaces);
    surfaces.set(surface, scope);
    const terminal = new TerminalSession({
      pane, cwd,
      launch: () => this.shells.launch(threadID, env),
      t: this.translate,
      output: (data) => this.emit({ kind: 'output', ...target, ...data }),
      report: async (command, result) => this.options.report(threadID, formatCommandReport(command, result, this.translate)),
    });
    scope.sessions.set(pane, terminal);
    const response = this.update(target, scope, addTerminal(scope.layout, pane, direction, surface !== undefined));
    terminal.start();
    this.watchActivity();
    return response;
  }

  private closeSurface(target: TerminalTarget): TerminalResponse {
    const locations = this.threads.get(target.threadID)?.locations;
    if (!locations) return this.state(emptyTerminalLayout);
    for (const [cwd, surfaces] of locations) {
      const scope = surfaces.get(target.surface);
      if (!scope) continue;
      for (const session of scope.sessions.values()) session.close();
      this.forgetScope(target, cwd);
    }
    return this.publish(target, emptyTerminalLayout);
  }

  private cyclePanel(
    threadID: string, current: string, currentScope: TerminalScope, cwd: string,
    tabOrder: readonly string[], offset: -1 | 1,
  ): TerminalResponse {
    const order = [...new Set(tabOrder)].flatMap((surface) => {
      const scope = this.scope({ threadID, surface }, cwd);
      if (!scope) return [];
      return scope.layout.groups.flatMap((group) => group.panes.map((pane) => ({ surface, scope, pane })));
    });
    const index = order.findIndex(({ pane, surface }) => surface === current && pane === currentScope.layout.activePane);
    const next = index === -1 ? undefined : order[(index + offset + order.length) % order.length];
    if (!next) return this.state(currentScope.layout);
    const { surface, scope, pane } = next;
    const response = this.update({ threadID, surface }, scope, { ...selectTerminal(scope.layout, pane), open: true });
    return surface === current ? response : { kind: 'focusSurface', surface };
  }

  private state(layout: TerminalLayout): { kind: 'state'; state: TerminalState } {
    return { kind: 'state', state: { revision: this.revision, ...layout } };
  }

  private publish(target: TerminalTarget, layout: TerminalLayout): TerminalResponse {
    this.revision += 1;
    const response = this.state(layout);
    this.emit({ ...response, ...target });
    return response;
  }

  private update(target: TerminalTarget, scope: TerminalScope, layout: TerminalLayout, focus = false): TerminalResponse {
    if (scope.layout === layout && !focus) return this.state(layout);
    scope.layout = layout;
    return this.publish(target, layout);
  }

  private emit(event: TerminalEvent): void {
    if (!this.disposed) this.options.emit(event);
  }

  private watchActivity(): void {
    if (this.activityTimer || this.runningShells().length === 0) return;
    this.activityTimer = setInterval(() => this.refreshActivity(), 1_000);
    this.activityTimer.unref();
  }

  private refreshActivity(): void {
    const shells = this.runningShells();
    const next = new Map<string, number>();
    for (const { threadID, pid } of shells) {
      if (shellHasChildren(pid)) next.set(threadID, (next.get(threadID) ?? 0) + 1);
    }
    const previous = this.activity;
    const threads = new Set([...previous.keys(), ...next.keys()]);
    this.activity = next;
    for (const threadID of threads) {
      const running = next.get(threadID) ?? 0;
      if ((previous.get(threadID) ?? 0) !== running) this.emit({ kind: 'activity', threadID, running });
    }
    if (shells.length === 0) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
  }
}
