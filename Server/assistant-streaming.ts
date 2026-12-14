// T3 Code's response streaming (orchestration-v2/assistantStreaming.ts), for the one reply a worker streams at a time.
// Paragraph mode delivers streamed text at Markdown boundaries, at most every 400ms. A snapshot held back that way is
// delivered whole once the reply has been idle for `idleFlushMs`, so an agent that pauses mid-turn still shows
// everything it wrote. Turn mode delivers nothing until the reply is complete.

export type ResponseStreamingMode = "turn" | "paragraph";
export const responseStreamingModes: ResponseStreamingMode[] = ["turn", "paragraph"];
export const defaultResponseStreamingMode: ResponseStreamingMode = "paragraph";
export const ASSISTANT_IDLE_FLUSH_MS = 800;
const DELIVERY_INTERVAL_MS = 400;

const MARKDOWN_FENCE_PATTERN = /^( *)(`{3,}(?![^`\r\n]*`)|~{3,})/;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
const LIST_ITEM_START_PATTERN = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;
const SECTION_TITLE_PATTERN = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|\*\*(?:[^*]|\*(?!\*))+\*\*:?$)/;
const TOP_LEVEL_HEADING_PATTERN = /^#{1,6}(?:[ \t]|$)/;
const PARTIAL_LIST_ITEM_START_PATTERN = /[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t][ \t\r]*[^ \t\r]/y;
export interface StreamScan {
  text: string;
  lineStart: number;
  openFence: { marker: string; indent: number } | null;
  boundary: number;
  titleAwaitingContent: boolean;
}

interface StreamTrack {
  text: string;
  at: number;
  held: string | null;
  dueAt: number;
  scan: StreamScan;
}

const EMPTY_SCAN: StreamScan = { text: "", lineStart: 0, openFence: null, boundary: -1, titleAwaitingContent: false };

export function responseStreamingMode(value: unknown): ResponseStreamingMode {
  return responseStreamingModes.includes(value as ResponseStreamingMode) ? value as ResponseStreamingMode : defaultResponseStreamingMode;
}

function trimLineEnd(text: string, start: number, end: number) {
  while (end > start) {
    const char = text.charCodeAt(end - 1);
    if (char !== 32 && char !== 9 && char !== 13) break;
    end--;
  }
  return text.slice(start, end);
}

/** Scans the terminated lines of `text`, resuming after `previous` when `text` extends it. */
function advanceScan(previous: StreamScan, text: string): StreamScan {
  const resumed = text.startsWith(previous.text);
  let { openFence, boundary, lineStart, titleAwaitingContent } = resumed ? previous : EMPTY_SCAN;
  let searchFrom = resumed ? previous.text.length : 0;
  for (;;) {
    const newline = text.indexOf("\n", searchFrom);
    if (newline === -1) break;
    const line = trimLineEnd(text, lineStart, newline);
    if (openFence === null && lineStart > 0 && !titleAwaitingContent && LIST_ITEM_START_PATTERN.test(line)) {
      boundary = lineStart;
    }
    const fenceMatch = MARKDOWN_FENCE_PATTERN.exec(line);
    if (fenceMatch) {
      const indent = fenceMatch[1].length;
      const marker = fenceMatch[2];
      if (openFence === null) {
        openFence = { marker, indent };
        titleAwaitingContent = false;
      } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length &&
        indent <= openFence.indent + 3 && line.length === indent + marker.length) {
        openFence = null;
        boundary = newline + 1;
      }
    } else if (openFence === null && BLANK_LINE_PATTERN.test(line) && lineStart > 0) {
      if (!titleAwaitingContent) boundary = newline + 1;
    } else if (openFence === null) {
      if (lineStart > 0 && !titleAwaitingContent && TOP_LEVEL_HEADING_PATTERN.test(line)) boundary = lineStart;
      titleAwaitingContent = SECTION_TITLE_PATTERN.test(line);
    }
    lineStart = newline + 1;
    searchFrom = lineStart;
  }
  return { text, lineStart, openFence, boundary, titleAwaitingContent };
}

function readyBoundary(scan: StreamScan) {
  if (scan.openFence === null && scan.lineStart > 0 && !scan.titleAwaitingContent) {
    PARTIAL_LIST_ITEM_START_PATTERN.lastIndex = scan.lineStart;
    if (PARTIAL_LIST_ITEM_START_PATTERN.test(scan.text)) return scan.lineStart;
  }
  return scan.boundary;
}

/**
 * Filters the snapshots of one streamed reply, each the whole reply so far. `filter` returns the text to show now, or
 * undefined to hold the snapshot back.
 */
export function createAssistantStreaming(mode: ResponseStreamingMode = defaultResponseStreamingMode, idleFlushMs = ASSISTANT_IDLE_FLUSH_MS) {
  // text: what was delivered; at: when; held: the latest snapshot not delivered, if any; dueAt: its idle flush.
  let track: StreamTrack | undefined;

  return {
    get delivered() {
      return track?.text ?? "";
    },
    filter(text: string, now: number): string | undefined {
      const previous = track;
      const delivered = previous?.text ?? "";
      const hold = (scan = previous?.scan ?? EMPTY_SCAN) => {
        track = {
          text: delivered,
          at: previous?.at ?? Number.NEGATIVE_INFINITY,
          held: text !== delivered ? text : null,
          // Turn mode shows the reply only once it is complete.
          dueAt: mode === "turn" ? Number.POSITIVE_INFINITY : now + idleFlushMs,
          scan,
        };
        return undefined;
      };
      if (mode === "turn") return hold();
      if (previous && now - previous.at < DELIVERY_INTERVAL_MS) return hold();
      const scan = advanceScan(previous?.scan ?? EMPTY_SCAN, text);
      const boundary = readyBoundary(scan);
      const ready = boundary === -1 ? "" : text.slice(0, boundary);
      if (delivered.startsWith(ready)) return hold(scan);
      track = { text: ready, at: now, held: ready !== text ? text : null, dueAt: now + idleFlushMs, scan };
      return ready;
    },
    /** When the held snapshot is due, or null when nothing waits for an idle flush. */
    nextIdleFlushAt(): number | null {
      return track?.held != null && Number.isFinite(track.dueAt) ? track.dueAt : null;
    },
    /** The held snapshot once it is due by `now`, counted as delivered. */
    takeIdleFlush(now: number): string | undefined {
      if (track?.held == null || track.dueAt > now) return undefined;
      return this.complete(now);
    },
    /** The reply is complete so far (the agent moved on to a tool or a question): the held snapshot, delivered whole. */
    complete(now: number): string | undefined {
      if (track?.held == null) return undefined;
      const text = track.held;
      track = { ...track, text, at: now, held: null, dueAt: now };
      return text;
    },
    reset() {
      track = undefined;
    },
  };
}
