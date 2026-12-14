import { textPageLines, type FileResponse } from "./contract";
import type { OpenWorkspaceFile } from "./disk";
import { FileError } from "./errors";

export const utf8BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lineByteLimit = 16 * 1024;

export function decodeText(source: Buffer, truncated = false, stripBOM = true): string | undefined {
  const bytes = stripBOM && source.subarray(0, 3).equals(utf8BOM) ? source.subarray(3) : source;
  if (bytes.some((byte) => byte < 32 && (byte < 9 || byte > 13))) return;
  for (let trailing = 0; trailing <= (truncated ? Math.min(3, bytes.length) : 0); trailing++) {
    try { return utf8.decode(bytes.subarray(0, bytes.length - trailing)); } catch {}
  }
}

export type TextPageResult = Extract<FileResponse, { kind: "textPage" }>;

export async function readTextPage(
  file: OpenWorkspaceFile,
  requestedLine: number,
  knownOffset?: number,
): Promise<{ result: TextPageResult; nextOffset: number }> {
  const firstLine = requestedLine - (requestedLine - 1) % textPageLines;
  const size = Number(file.stat.size);
  const deadline = performance.now() + 2000;
  let position = knownOffset ?? 0;
  let line = knownOffset === undefined ? 1 : firstLine;
  let lineStart = position;
  let afterCR = false;
  let clipped = false;
  const lines: string[] = [];
  const buffer = Buffer.allocUnsafe(lineByteLimit);
  let bufferLength = 0;
  const append = () => {
    const truncated = position - lineStart > lineByteLimit;
    const text = decodeText(buffer.subarray(0, bufferLength), truncated, line === 1);
    if (text === undefined) throw new FileError("invalidText");
    lines.push(text);
    clipped ||= truncated;
    bufferLength = 0;
  };

  while (position < size) {
    if (performance.now() > deadline) throw new FileError("timedOut");
    const bytes = await file.read(Math.min(64 * 1024, size - position), position);
    if (!bytes.length) throw new FileError("changed");
    for (const byte of bytes) {
      if (afterCR) {
        afterCR = false;
        if (byte === 10) {
          lineStart = ++position;
          continue;
        }
      }
      if (lines.length === textPageLines) {
        if (requestedLine > firstLine + lines.length - 1) throw new FileError("lineNotFound");
        return { result: { kind: "textPage", firstLine, lines, clipped, hasNext: true }, nextOffset: position };
      }
      if (byte === 10 || byte === 13) {
        if (line >= firstLine) append();
        line++;
        lineStart = ++position;
        afterCR = byte === 13;
      } else {
        position++;
        if (line >= firstLine && bufferLength < lineByteLimit) buffer[bufferLength++] = byte;
      }
    }
  }
  if (line >= firstLine && position > lineStart) append();
  if (requestedLine > firstLine + lines.length - 1) throw new FileError("lineNotFound");
  return { result: { kind: "textPage", firstLine, lines, clipped, hasNext: false }, nextOffset: position };
}
