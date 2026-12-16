import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { formatCommandReport, reportOutput } from './commandReport';
import { chunkTerminalWrite, maxTerminalInputLength, runnableCommand, terminalRequest,
  type TerminalEvent, type TerminalRequest } from './contract';
import { TerminalService } from './service';
import { ShellIntegration } from './shellIntegration';

const sh = '/bin/zsh';
const fish = ['/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish'].find(existsSync);

function setup(shell = sh) {
  const home = mkdtempSync(join(tmpdir(), 'hvc-terminal-test-'));
  const workspace = join(home, 'workspace');
  const secondWorkspace = join(home, 'second');
  mkdirSync(workspace);
  mkdirSync(secondWorkspace);
  mkdirSync(join(home, 'config', 'fish'), { recursive: true });
  writeFileSync(join(home, '.zshrc'), "PS1=$'terminal fixture\\n%% '\n");
  writeFileSync(join(home, 'config', 'fish', 'config.fish'), "function fish_prompt; printf 'terminal fixture\\n> '; end\n");
  const events: TerminalEvent[] = [];
  const activityEvents: { threadID: string; running: number; jobs: Record<string, number> }[] = [];
  const serviceRef: { service?: TerminalService } = {};
  const reports: { threadID: string; text: string }[] = [];
  const paths = new Map([['first', workspace], ['second', secondWorkspace]]);
  const service = new TerminalService({
    resolve: (threadID) => {
      const cwd = paths.get(threadID);
      if (!cwd) throw new Error('No thread');
      return {
        cwd,
        env: {
          HOME: home, SHELL: shell, PATH: '/usr/bin:/bin',
          XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
          XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
          fish_history: '',
        },
      };
    },
    emit: (event) => {
      events.push(event);
      if (event.kind === 'activity') {
        activityEvents.push({ threadID: event.threadID, running: event.running,
          jobs: serviceRef.service?.runningJobsByThread() ?? {} });
      }
    },
    report: (threadID, text) => { reports.push({ threadID, text }); },
  });
  serviceRef.service = service;
  const invoke = (request: TerminalRequest) => service.handle(terminalRequest.parse(request));
  const history = (pane: number, threadID = 'first', surface?: string) => {
    const response = invoke({ kind: 'history', threadID, surface, pane });
    if (response.kind !== 'history') throw new Error('Expected history');
    return response.data;
  };
  const state = (threadID = 'first', surface?: string) => {
    const response = invoke({ kind: 'state', threadID, surface });
    if (response.kind !== 'state') throw new Error('Expected state');
    return response.state;
  };
  return {
    events, activityEvents, reports, service, paths, home, workspace, secondWorkspace, invoke, history, state,
    close() {
      service.dispose();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe('terminal contracts', () => {
  it('defaults a missing or empty LANG to UTF-8 and keeps explicit locales', () => {
    const shells = new ShellIntegration();
    const launch = (env: NodeJS.ProcessEnv) => shells.launch('first', { SHELL: '/bin/sh', ...env }).env;
    expect(launch({}).LANG).toBe('en_US.UTF-8');
    expect(launch({ LANG: '' }).LANG).toBe('en_US.UTF-8');
    const locale = { LANG: 'ja_JP.UTF-8', LC_CTYPE: 'UTF-8' };
    expect(launch(locale)).toMatchObject(locale);
  });

  it('offers commands only for closed one-line shell fences with visible characters', () => {
    expect(runnableCommand('zsh title=run', '   printf hello   ', true)).toBe('printf hello');
    expect(runnableCommand('fish', 'pwd', false)).toBeUndefined();
    expect(runnableCommand('text', 'pwd', true)).toBeUndefined();
    for (const code of ['', 'pwd\nls', 'pwd\\', 'pwd\r', 'echo\tresult', 'echo \u202ecba', 'echo \u2028next']) {
      expect(runnableCommand('sh', code, true)).toBeUndefined();
      expect(terminalRequest.safeParse({ kind: 'run', threadID: 'first', command: code }).success).toBe(false);
    }
    expect(terminalRequest.safeParse({ kind: 'open', threadID: 'first', cwd: '/untrusted' }).success).toBe(false);
    expect(terminalRequest.safeParse({ kind: 'resize', threadID: 'first', pane: 1, rows: 24, cols: 60_000 }).success).toBe(false);
    expect(terminalRequest.safeParse({ kind: 'input', threadID: 'first', pane: 1, data: '\x03' }).success).toBe(true);
    const paste = 'a'.repeat(maxTerminalInputLength - 1) + '🦉';
    expect(chunkTerminalWrite(paste)).toEqual([paste.slice(0, -2), '🦉']);
  });

  it('formats a bounded output tail and encloses nested fences', () => {
    const fence = String.fromCharCode(96).repeat(3);
    const output = reportOutput('x'.repeat(30_100) + '\n\x00\u202eerror\n' + fence + '\n');
    expect(output).toMatch(/^…\n/);
    expect(output.length).toBe(30_002);
    expect(output.endsWith('\nerror\n' + fence)).toBe(true);
    const report = formatCommandReport('swift test', { exitCode: 1, output }, (en) => en);
    expect(report).toContain(fence + 'sh\nswift test\n' + fence);
    expect(report).toContain('It exited with code 1.');
    expect(report.endsWith('\n' + fence + '\n' + fence + fence[0])).toBe(true);
  });
});

describe('terminal PTY service', () => {
  const fence = String.fromCharCode(96).repeat(3);
  for (const shell of fish ? [sh, fish] : [sh]) {
    it.runIf(existsSync(shell))('reports output and status with ' + shell, async () => {
      const fixture = setup(shell);
      try {
        async function run(command: string) {
          const previous = fixture.reports.length;
          fixture.invoke({ kind: 'run', threadID: 'first', command });
          await vi.waitFor(() => expect(fixture.reports, fixture.history(fixture.state().activePane ?? 1)).toHaveLength(previous + 1), { timeout: 4_000 });
          expect(fixture.reports[previous]?.threadID).toBe('first');
          return fixture.reports[previous]?.text ?? '';
        }
        expect(await run('printf "one\\ntwo\\n"')).toContain('code 0. Its output:\n\n' + fence + '\none\ntwo\n' + fence);
        expect(await run("printf 'モデル選択\\n' | less -FRX")).toContain('\nモデル選択\n');
        expect(await run("sh -c 'echo stderr >&2; exit 3'")).toContain('code 3. Its output:\n\n' + fence + '\nstderr\n' + fence);
        expect(await run('true')).toMatch(/code 0\. It printed nothing\.$/);
        const wide = 'x'.repeat(110);
        expect(await run("printf '%s\\n' " + wide)).toContain('\n' + wide + '\n' + fence);
        const long = Array.from({ length: 40 }, (_, index) => index + 1).join('\n');
        expect(await run('seq 1 40')).toContain('\n' + long + '\n' + fence);
        const partial = await run("printf 'no newline'");
        expect(partial).toContain('Its output:\n\n' + fence + '\nno newline');
        expect(partial).not.toContain('terminal fixture');
        expect(fixture.state().groups).toHaveLength(1);
      } finally {
        fixture.close();
      }
    }, 12_000);
  }

  it.runIf(existsSync(sh))('isolates retained panes by thread and surface, with splits, close and resize', async () => {
    const fixture = setup();
    try {
      const { invoke, history, state, service } = fixture;
      const threadID = 'first';
      invoke({ kind: 'open', threadID });
      await vi.waitFor(() => expect(history(1)).toContain('terminal fixture'));
      invoke({ kind: 'resize', threadID, pane: 1, cols: 68, rows: 17 });
      invoke({ kind: 'input', threadID, pane: 1, data: 'stty size\r' });
      await vi.waitFor(() => expect(history(1)).toContain('17 68'));

      invoke({ kind: 'toggle', threadID });
      expect(state().open).toBe(false);
      invoke({ kind: 'open', threadID: 'second' });
      expect(history(1, 'second')).not.toContain('17 68');
      invoke({ kind: 'open', threadID: 'second', surface: 'panel' });
      expect(state('second', 'panel').activePane).toBe(2);
      expect(state('second').activePane).toBe(1);
      expect(service.runningShells().filter((job) => job.threadID === 'second')).toHaveLength(2);
      invoke({ kind: 'split', threadID: 'second', surface: 'panel', direction: 'horizontal' });
      invoke({ kind: 'select', threadID: 'second', surface: 'panel', pane: 2 });
      invoke({ kind: 'split', threadID: 'second', surface: 'panel', direction: 'vertical' });
      expect(state('second', 'panel').groups).toEqual([{ id: 2, panes: [2, 3, 4], direction: 'vertical' }]);
      invoke({ kind: 'open', threadID: 'second', surface: 'other' });
      expect(invoke({
        kind: 'cycle', threadID: 'second', surface: 'other', surfaces: ['other', 'panel'], offset: 1,
      })).toEqual({ kind: 'focusSurface', surface: 'panel' });
      expect(state('second', 'panel').activePane).toBe(2);
      invoke({ kind: 'close', threadID: 'second', surface: 'panel', pane: 2 });
      expect(state('second', 'panel').activePane).toBe(4);
      invoke({ kind: 'closeSurface', threadID: 'second', surface: 'other' });

      invoke({ kind: 'toggle', threadID });
      expect(history(1)).toContain('17 68');
      invoke({ kind: 'split', threadID, direction: 'horizontal' });
      invoke({ kind: 'split', threadID, direction: 'vertical' });
      invoke({ kind: 'split', threadID, direction: 'vertical' });
      const maximum = state();
      invoke({ kind: 'split', threadID, direction: 'horizontal' });
      expect(state()).toEqual(maximum);
      expect(maximum.groups).toEqual([{ id: 1, panes: [1, 2, 3, 4], direction: 'vertical' }]);
      invoke({ kind: 'new', threadID });
      invoke({ kind: 'cycle', threadID, offset: 1 });
      expect(state().activePane).toBe(1);
      invoke({ kind: 'close', threadID, pane: 1 });
      expect(state().activePane).toBe(2);
      invoke({ kind: 'closeSurface', threadID });
      expect(state()).toMatchObject({ groups: [], open: false, activePane: null });
      expect(service.runningShells().map((job) => job.threadID)).toEqual(['second', 'second', 'second']);
      service.closeThread('second');
      expect(service.runningShells()).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it.runIf(existsSync(sh))('runs in a fresh pane if the prompt already contains user input', async () => {
    const fixture = setup();
    try {
      const { invoke, history, state, reports } = fixture;
      const threadID = 'first';
      invoke({ kind: 'open', threadID });
      await vi.waitFor(() => expect(history(1)).toContain('terminal fixture'));
      invoke({ kind: 'input', threadID, pane: 1, data: "printf 'do not submit '" });
      invoke({ kind: 'run', threadID, command: 'printf "new pane\\n"' });
      await vi.waitFor(() => expect(reports[0]?.text).toContain('Its output:\n\n' + fence + '\nnew pane\n' + fence), { timeout: 4_000 });
      expect(state().groups).toHaveLength(2);
      expect(history(1)).not.toContain('new pane');
      expect(history(2)).toContain('new pane');
      expect(history(2)).toContain('terminal fixture');
    } finally {
      fixture.close();
    }
  });

  it.runIf(existsSync('/bin/bash'))('runs an untracked command in a shell without integration', async () => {
    const fixture = setup('/bin/bash');
    try {
      fixture.invoke({ kind: 'run', threadID: 'first', command: "printf 'fallback %s\\n' result" });
      await vi.waitFor(() => expect(fixture.history(1)).toContain('\r\nfallback result\r\n'), { timeout: 5_000 });
      expect(fixture.reports).toEqual([]);
    } finally {
      fixture.close();
    }
  }, 7_000);

  it.runIf(existsSync(sh))('reports interruption, tracks shell children and cancels reports when a pane is closed', async () => {
    const fixture = setup();
    try {
      const { invoke, history, state, reports, service, events, activityEvents } = fixture;
      const threadID = 'first';
      invoke({ kind: 'run', threadID, command: 'echo starting; sleep 20' });
      await vi.waitFor(() => expect(history(1)).toContain('\x07starting\r\n'));
      await vi.waitFor(() => expect(service.runningJobsByThread()).toEqual({ first: 1 }), { timeout: 3_000 });
      expect(events).toContainEqual({ kind: 'activity', threadID, running: 1 });
      expect(activityEvents).toContainEqual({ threadID, running: 1, jobs: { first: 1 } });
      invoke({ kind: 'input', threadID, pane: 1, data: '\x03' });
      await vi.waitFor(() => expect(reports[0]?.text).toContain('It exited with code 130.'));
      await vi.waitFor(() => expect(activityEvents).toContainEqual({ threadID, running: 0, jobs: {} }), { timeout: 3_000 });
      invoke({ kind: 'run', threadID, command: 'echo closing; sleep 20' });
      await vi.waitFor(() => expect(history(1)).toContain('\x07closing\r\n'));
      invoke({ kind: 'close', threadID, pane: 1 });
      expect(state().open).toBe(false);
      expect(service.runningShells()).toEqual([]);
      await vi.waitFor(() => expect(service.runningJobsByThread()).toEqual({}), { timeout: 3_000 });
      expect(reports).toHaveLength(1);
    } finally {
      fixture.close();
    }
  }, 10_000);

  it.runIf(existsSync(sh))('does not inherit a different workspace location and recovers after an unavailable folder', async () => {
    const fixture = setup();
    try {
      const { invoke, history, state, paths, workspace, secondWorkspace } = fixture;
      const threadID = 'first';
      invoke({ kind: 'open', threadID });
      invoke({ kind: 'input', threadID, pane: 1, data: 'pwd\r' });
      await vi.waitFor(() => expect(history(1)).toContain(workspace));
      paths.set(threadID, join(workspace, 'missing'));
      expect(state().open).toBe(false);
      invoke({ kind: 'open', threadID });
      expect(history(2)).toContain('The workspace folder is unavailable.');
      expect(history(1)).toBe('');
      paths.set(threadID, secondWorkspace);
      invoke({ kind: 'open', threadID });
      invoke({ kind: 'input', threadID, pane: 3, data: 'pwd\r' });
      await vi.waitFor(() => expect(history(3)).toContain(secondWorkspace));
      paths.set(threadID, workspace);
      expect(state().activePane).toBe(1);
      expect(history(1)).toContain(workspace);
    } finally {
      fixture.close();
    }
  });
});
