import { z } from 'zod';

const threadID = z.string().min(1).max(256);
const surfaceID = z.string().min(1).max(256);
const target = { threadID, surface: surfaceID.optional() };
const pane = z.number().int().positive();
const dimension = z.number().int().min(2).max(500);
const direction = z.enum(['horizontal', 'vertical']);
export const maxPanesPerGroup = 4;
export const maxTerminalInputLength = 65_536;

const shellFence = /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/;
const hiddenCharacter = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function commandLine(code: string): string | undefined {
  if (code.length > maxTerminalInputLength || hiddenCharacter.test(code)) return;
  const command = code.trim();
  return command && !command.endsWith('\\') ? command : undefined;
}

// Adapted from T3 Code v0.1.12, apps/web/src/components/chat/MarkdownCodeBlock.tsx.
export function runnableCommand(language: string | undefined, code: string, closed: boolean): string | undefined {
  const name = language?.trim().split(/\s+/u, 1)[0]?.toLowerCase();
  return closed && name && shellFence.test(name) ? commandLine(code) : undefined;
}

export const terminalRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('state'), ...target }),
  z.strictObject({ kind: z.literal('open'), ...target }),
  z.strictObject({ kind: z.literal('toggle'), ...target }),
  z.strictObject({ kind: z.literal('hide'), ...target }),
  z.strictObject({ kind: z.literal('new'), ...target }),
  z.strictObject({ kind: z.literal('split'), ...target, direction }),
  z.strictObject({ kind: z.literal('select'), ...target, pane }),
  z.strictObject({
    kind: z.literal('cycle'), ...target, offset: z.union([z.literal(-1), z.literal(1)]),
    surfaces: z.array(surfaceID).max(256).optional(),
  }),
  z.strictObject({ kind: z.literal('close'), ...target, pane }),
  z.strictObject({ kind: z.literal('closeSurface'), ...target }),
  z.strictObject({ kind: z.literal('history'), ...target, pane }),
  z.strictObject({ kind: z.literal('resize'), ...target, pane, cols: dimension, rows: dimension }),
  z.strictObject({
    kind: z.literal('input'), ...target, pane,
    data: z.string().min(1).max(maxTerminalInputLength),
    binary: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('run'), threadID,
    command: z.string().refine((value) => commandLine(value) !== undefined, 'Expected one visible shell command'),
  }),
]);

export type TerminalRequest = z.infer<typeof terminalRequest>;
export type TerminalTarget = { threadID: string; surface?: string };
export type TerminalDirection = z.infer<typeof direction>;

export type TerminalGroup = {
  id: number;
  panes: readonly number[];
  direction: TerminalDirection;
};

export type TerminalState = {
  revision: number;
  open: boolean;
  activePane: number | null;
  groups: readonly TerminalGroup[];
};

export type TerminalData = { pane: number; sequence: number; data: string };
export type TerminalResponse =
  | { kind: 'state'; state: TerminalState }
  | ({ kind: 'history' } & TerminalData)
  | { kind: 'focusSurface'; surface: string }
  | { kind: 'ok' };

export type TerminalEvent =
  | ({ kind: 'state'; state: TerminalState } & TerminalTarget)
  | ({ kind: 'output' } & TerminalTarget & TerminalData)
  | { kind: 'activity'; threadID: string; running: number };

// T3 Code v0.1.12, packages/contracts/src/terminal.ts.
export function chunkTerminalWrite(data: string): readonly string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + maxTerminalInputLength, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    chunks.push(data.slice(start, end));
    start = end;
  }
  return chunks;
}
