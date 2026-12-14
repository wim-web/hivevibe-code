// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '../i18n';
import { KeybindingProvider } from '../keys/useKeybindings';
import type { TerminalEvent, TerminalRequest, TerminalResponse, TerminalState } from './contract';
import { addTerminal, removeTerminal } from './layout';
import { TerminalDrawer } from './TerminalDrawer';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: { disableStdin: boolean };
    parser = { registerCsiHandler: vi.fn(), registerDcsHandler: vi.fn() };
    textarea = document.createElement('textarea');
    private screen = document.createElement('pre');
    constructor(options: { disableStdin: boolean }) { this.options = options; }
    loadAddon() {}
    open(node: HTMLElement) { node.append(this.screen, this.textarea); }
    write(data: string, done?: () => void) { this.screen.append(data); done?.(); }
    onData(listener: (data: string) => void) {
      this.textarea.addEventListener('input', (event) => {
        const data = (event as InputEvent).data;
        if (data) listener(data);
      });
    }
    onBinary() {}
    onResize() {}
    attachCustomKeyEventHandler(listener: (event: KeyboardEvent) => boolean) {
      this.textarea.addEventListener('keydown', listener);
    }
    focus() { this.textarea.focus(); }
    dispose() { this.screen.remove(); this.textarea.remove(); }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { proposeDimensions() { return undefined; } } }));

const openState: TerminalState = {
  revision: 1, open: true, activePane: 1, groups: [{ id: 1, panes: [1], direction: 'horizontal' }],
};

function host(surface?: string) {
  const threadID = 'fixture';
  const listeners = new Set<(event: TerminalEvent) => void>();
  const target = { threadID, surface };
  const requests: TerminalRequest[] = [];
  let state = openState;
  let nextPane = 2;
  let history: TerminalResponse | Promise<TerminalResponse> = { kind: 'history', pane: 1, data: 'retained', sequence: 1 };
  const publish = (event: TerminalEvent) => { for (const listener of listeners) listener(event); };
  const update = (layout: Omit<TerminalState, 'revision'>) => {
    state = { ...layout, revision: state.revision + 1 };
    publish({ ...target, kind: 'state', state });
  };
  return {
    requests,
    publish,
    setHistory(next: Promise<TerminalResponse>) { history = next; },
    reopen() { update({ ...state, open: true }); },
    props: {
      ...target,
      subscribe(listener: (event: TerminalEvent) => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      async invoke(request: TerminalRequest): Promise<TerminalResponse> {
        requests.push(request);
        switch (request.kind) {
          case 'history': return history;
          case 'split': update(addTerminal(state, nextPane++, request.direction)); break;
          case 'close': update(removeTerminal(state, request.pane)); break;
          case 'hide': update({ ...state, open: false }); break;
          case 'input': return { kind: 'ok' };
        }
        return { kind: 'state', state };
      },
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  setLanguage('en');
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function element<T extends HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error('Missing ' + selector);
  return found;
}

async function click(selector: string) {
  await act(async () => element<HTMLButtonElement>(selector).click());
}

describe('terminal drawer', () => {
  it('reports the restored drawer and re-reads its state when the checkout changes', async () => {
    const first = host();
    const second = host();
    const onOpenChange = vi.fn();
    await second.props.invoke({ kind: 'hide', threadID: 'fixture' });
    await act(async () => root.render(<TerminalDrawer {...first.props} checkoutKey="/one" onOpenChange={onOpenChange} />));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(element('textarea')));
    await act(async () => root.render(<TerminalDrawer {...second.props} checkoutKey="/two" onOpenChange={onOpenChange} />));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(element('section').hidden).toBe(true);
    expect(second.requests.some(request => request.kind === 'state')).toBe(true);
    await act(async () => second.reopen());
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(element('textarea')));
  });

  it('uses a remapped terminal shortcut before xterm handles the key', async () => {
    const fixture = host();
    await act(async () => root.render(<KeybindingProvider state={{ rules: [{ command: 'terminal.toggle', key: 'mod+e' }] }}>
      <TerminalDrawer {...fixture.props} />
    </KeybindingProvider>));
    const key = (key: string, isComposing = false) =>
      new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true, isComposing });
    await act(async () => element('textarea').dispatchEvent(key('w')));
    await act(async () => element('textarea').dispatchEvent(key('e', true)));
    expect(fixture.requests.some(request => request.kind === 'hide')).toBe(false);
    const remapped = key('e');
    await act(async () => element('textarea').dispatchEvent(remapped));
    expect(remapped.defaultPrevented).toBe(true);
    expect(fixture.requests.some(request => request.kind === 'hide')).toBe(true);
  });

  it('switches chrome for a split, preserves the height when hidden and confirms closure', async () => {
    const fixture = host();
    await act(async () => root.render(<TerminalDrawer {...fixture.props} />));
    expect(container.querySelector('.terminal-actions-floating')).not.toBeNull();
    expect(container.querySelector('[role="group"][aria-label="Terminal actions"]')).not.toBeNull();
    expect(element<HTMLDivElement>('.terminal-viewport').textContent).toContain('retained');
    await click('[data-testid="split-terminal-vertical"]');
    expect(fixture.requests).toContainEqual({ kind: 'split', direction: 'vertical', threadID: 'fixture', surface: undefined });
    expect(container.querySelector('.terminal-actions-strip')).not.toBeNull();
    expect(element('[data-direction="vertical"]').querySelectorAll('textarea')).toHaveLength(2);
    const resize = element('[role="separator"]');
    await act(async () => resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    expect(resize.getAttribute('aria-valuenow')).toBe('296');
    expect(localStorage.getItem('terminal-drawer-height.fixture')).toBe('296');

    await act(async () => element('textarea').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true }),
    ));
    expect(element<HTMLElement>('section').hidden).toBe(true);
    expect(fixture.requests.some((request) => request.kind === 'close')).toBe(false);
    await act(async () => fixture.reopen());
    expect(element('section').style.height).toBe('296px');

    await click('[data-testid="close-terminal"]');
    expect(element('[role="alertdialog"]').textContent).toContain('Close terminal "Terminal 2"?');
    await click('[role="alertdialog"] button:first-of-type');
    expect(fixture.requests.some((request) => request.kind === 'close')).toBe(false);
    await click('[data-testid="close-terminal"]');
    await click('[role="alertdialog"] button:last-of-type');
    expect(fixture.requests).toContainEqual({ kind: 'close', pane: 2, threadID: 'fixture', surface: undefined });
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    await click('[data-testid="close-terminal"]');
    await click('[role="alertdialog"] button:last-of-type');
    expect(container.querySelector('section')).toBeNull();
    expect(localStorage.getItem('terminal-drawer-height.fixture')).toBeNull();
  });

  it('attaches history once, renders only matching live data and sends terminal input after replay', async () => {
    const fixture = host();
    const history = Promise.withResolvers<TerminalResponse>();
    fixture.setHistory(history.promise);
    await act(async () => root.render(<TerminalDrawer {...fixture.props} />));
    const target = { threadID: 'fixture', pane: 1 };
    await act(async () => {
      fixture.publish({ kind: 'output', ...target, sequence: 1, data: 'duplicate' });
      fixture.publish({ kind: 'output', ...target, sequence: 2, data: ' live' });
      fixture.publish({ kind: 'output', ...target, surface: 'other', sequence: 3, data: 'foreign' });
      history.resolve({ kind: 'history', pane: 1, sequence: 1, data: 'snapshot' });
    });
    expect(element('pre').textContent).toBe('snapshot live');
    await act(async () => element('textarea').dispatchEvent(new InputEvent('input', { data: 'x' })));
    expect(fixture.requests.at(-1)).toMatchObject({ kind: 'input', ...target, data: 'x' });
  });

  it('lets the right panel manage tabs and optionally closes a pane without confirmation', async () => {
    const fixture = host('right');
    const onNewSurface = vi.fn();
    const onEmptySurface = vi.fn();
    const onHideSurface = vi.fn();
    await act(async () => root.render(<TerminalDrawer
      {...fixture.props}
      confirmClose={false}
      onNewSurface={onNewSurface}
      onEmptySurface={onEmptySurface}
      onHideSurface={onHideSurface}
    />));
    expect(container.querySelector('[role="separator"]')).toBeNull();
    await click('[data-testid="right-new-terminal"]');
    expect(onNewSurface).toHaveBeenCalledOnce();
    await act(async () => element('textarea').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true, cancelable: true }),
    ));
    expect(onHideSurface).toHaveBeenCalledOnce();
    await click('[data-testid="right-close-terminal"]');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onEmptySurface).toHaveBeenCalledOnce();
  });
});
