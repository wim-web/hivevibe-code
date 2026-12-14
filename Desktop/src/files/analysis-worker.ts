import { DatabaseSync, constants, type SQLOutputValue } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { archiveMembers } from "./archive";
import type { AnalysisInput, AnalysisOutput } from "./analysis";
import { sqlitePageRows, type FileSearchEntry, type SQLiteTable } from "./contract";
import { FileError, fileErrorCode } from "./errors";

function search(input: Extract<AnalysisInput, { kind: "search" }>): AnalysisOutput {
  const { query, caseSensitive, regex, wholeWord } = input.options;
  const flags = caseSensitive ? "gu" : "igu";
  const literal = () => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  let invalidRegex = false;
  let expression: RegExp;
  try {
    expression = regex ? new RegExp(query, flags) : literal();
  } catch {
    expression = literal();
    invalidRegex = true;
  }
  const word = /^[\p{L}\p{N}\p{M}_]$/u;
  const wordAt = (text: string, index: number) => {
    const lowSurrogate = text.charCodeAt(index);
    const code = text.codePointAt(lowSurrogate >= 0xdc00 && lowSurrogate <= 0xdfff ? index - 1 : index);
    return code !== undefined && word.test(String.fromCodePoint(code));
  };
  // Keep regular expressions off the renderer thread. Return only the offsets
  // that can be highlighted in the visible excerpt, including repeated hits.
  const matches = (line: string) => {
    expression.lastIndex = 0;
    const ranges: Array<{ start: number; end: number }> = [];
    let start = 0;
    let found = false;
    for (let match = expression.exec(line); match; match = expression.exec(line)) {
      const width = match[0].length;
      const end = match.index + width;
      if (found && match.index >= start + 512) break;
      if (!wholeWord || (width && !(wordAt(line, match.index - 1) && wordAt(line, match.index)) &&
          !(wordAt(line, end - 1) && wordAt(line, end)))) {
        if (!found && end > 512) {
          start = Math.max(0, match.index - 96);
          if (start && /[\uDC00-\uDFFF]/.test(line[start]!)) --start;
        }
        found = true;
        if (width) ranges.push({ start: match.index - start, end: Math.min(512, end - start) });
        if (!width || end >= start + 512 || ranges.length >= 128) break;
      }
      if (!width) {
        if (expression.lastIndex >= line.length) break;
        const code = line.codePointAt(expression.lastIndex)!;
        expression.lastIndex += code > 0xffff ? 2 : 1;
      }
    }
    return found ? { snippet: line.slice(start, start + 512), matchRanges: ranges } : undefined;
  };

  const entries: FileSearchEntry[] = [];
  const deadline = performance.now() + 1900;
  let limited = false;
  files: for (const file of input.files) {
    const lines = file.text.split(/\r\n|[\r\n]/);
    if (!lines.at(-1)) lines.pop();
    let perFile = 0;
    for (let index = 0; index < lines.length; index++) {
      if (performance.now() >= deadline) {
        limited = true;
        break files;
      }
      const line = lines[index]!;
      const excerpt = matches(line);
      if (!excerpt) continue;
      if (entries.length === 500) {
        limited = true;
        break files;
      }
      if (perFile++ >= 100) {
        limited = true;
        break;
      }
      entries.push({ path: file.path, name: file.name, kind: "file", line: index + 1, ...excerpt });
    }
  }
  return { kind: "search", entries, limited, invalidRegex };
}

function database(input: Extract<AnalysisInput, { kind: "sqlite" }>): AnalysisOutput {
  const db = new DatabaseSync(":memory:", {
    allowExtension: false, allowBareNamedParameters: false,
    limits: { attach: 0, length: 50 * 1024 * 1024, vdbeOp: 100_000, sqlLength: 500_000, exprDepth: 100 },
  });
  try {
    if (input.bytes.length) db.deserialize(input.bytes);
    db.enableDefensive(true);
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    db.setAuthorizer((action, first, second) => {
      const allowed = action === constants.SQLITE_SELECT || action === constants.SQLITE_READ ||
        (action === constants.SQLITE_PRAGMA && (first === "table_list" || first === "table_xinfo")) ||
        (action === constants.SQLITE_FUNCTION && ["count", "length", "substr", "typeof"].includes(second ?? ""));
      return allowed ? constants.SQLITE_OK : constants.SQLITE_DENY;
    });

    const quote = (identifier: string) => {
      if (identifier.includes("\0") || identifier.length > 4096) throw new FileError("invalidDatabase");
      return `"${identifier.replaceAll('"', '""')}"`;
    };
    const names = db.prepare("PRAGMA main.table_list").all()
      .filter((row) => row.type === "table" && typeof row.name === "string" && !/^sqlite_/i.test(row.name))
      .map((row) => row.name as string)
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    if (names.length > 100) throw new FileError("invalidDatabase");
    const count = (name: string) => {
      const row = db.prepare(`SELECT count(*) AS count FROM main.${quote(name)} NOT INDEXED`).get();
      const value = row?.count;
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new FileError("invalidDatabase");
      return value;
    };
    if (input.table === undefined) {
      const tables: SQLiteTable[] = names.map((name) => ({ name, rowCount: count(name) }));
      return { kind: "sqlite", tables };
    }

    const name = names[input.table];
    const page = input.page ?? 0;
    if (!name || page > Math.floor(Math.max(0, count(name) - 1) / sqlitePageRows)) throw new FileError("unavailableTable");
    const quoted = quote(name);
    const columns = db.prepare(`PRAGMA main.table_xinfo(${quoted})`).all().flatMap((row) =>
      row.hidden !== 1 && typeof row.name === "string" ? [row.name] : []).slice(0, 50);
    if (!columns.length) throw new FileError("unavailableTable");
    const fields = columns.map((column, index) => {
      const identifier = quote(column);
      return `CASE WHEN typeof(${identifier}) = 'blob' THEN '[blob: ' || length(${identifier}) || ' bytes]' ELSE substr(CAST(${identifier} AS TEXT), 1, 1024) END AS c${index}`;
    });
    const statement = db.prepare(`SELECT ${fields.join(", ")} FROM main.${quoted} NOT INDEXED LIMIT ? OFFSET ?`);
    const rows = statement.all(sqlitePageRows, page * sqlitePageRows).map((row) =>
      columns.map((_, index) => stringifyCell(row[`c${index}`])));
    return { kind: "sqlitePage", columns, rows };
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError("invalidDatabase");
  } finally {
    db.close();
  }
}

function stringifyCell(value: SQLOutputValue | undefined): string {
  return value == null ? "NULL" : String(value);
}

function analyze(input: AnalysisInput): AnalysisOutput {
  switch (input.kind) {
    case "search": return search(input);
    case "sqlite": return database(input);
    case "archive": {
      const entries = archiveMembers(input.name, Buffer.from(input.bytes));
      if (input.index === undefined) {
        return { kind: "archive", entries: entries.map(({ bytes: _, ...entry }) => entry) };
      }
      const entry = entries[input.index];
      if (!entry?.bytes || entry.kind !== "file") throw new FileError("unsupportedArchiveEntry");
      return { kind: "archiveEntry", path: entry.path, bytes: new Uint8Array(entry.bytes) };
    }
  }
}

try {
  parentPort?.postMessage(analyze(workerData as AnalysisInput));
} catch (error) {
  parentPort?.postMessage({ kind: "error", code: fileErrorCode(error) } satisfies AnalysisOutput);
}
