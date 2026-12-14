// Delimiter detection adapted from T3 Code v0.1.12 packages/shared/src/delimitedPreview.ts.
function csvDelimiter(text: string): "," | ";" {
  const commas = [0, 0];
  const semicolons = [0, 0];
  let record = 0;
  let second = false;
  let quoted = false;
  let fieldStart = true;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') continue;
      if (text[index + 1] === '"') index++;
      else quoted = false;
    } else if (char === '"' && fieldStart) quoted = true;
    else if (char === "\n" || char === "\r") {
      if (record === 1) break;
      if (char === "\r" && text[index + 1] === "\n") index++;
      record = 1;
      fieldStart = true;
      continue;
    } else if (char === ",") commas[record]!++;
    else if (char === ";") semicolons[record]!++;
    second ||= record === 1;
    fieldStart = char === "," || char === ";";
  }
  if (semicolons[0]! <= commas[0]!) return ",";
  const consistentCommas = commas[0]! > 0 && commas[1] === commas[0];
  return !second || (semicolons[1] === semicolons[0] && !consistentCommas) ? ";" : ",";
}

type TableResult =
  | { kind: "table"; rows: string[][]; columns: number; clipped: boolean }
  | { kind: "error"; row: number; issue: "quote" | "afterQuote"; next?: string };

function parse(text: string, delimiter: string): TableResult {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let columns = 0;
  let clipped = false;
  let phase: "unquoted" | "quoted" | "closed" = "unquoted";
  let recordStart = 0;
  const pushCell = () => {
    if (row.length < 1024) row.push(cell);
    else clipped = true;
    cell = "";
    phase = "unquoted";
  };
  const pushRow = () => {
    columns = Math.max(columns, row.length);
    rows.push(row);
    row = [];
  };

  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (character === '"') {
      if (phase === "quoted") phase = "closed";
      else if (phase === "closed") {
        cell += '"';
        phase = "quoted";
      } else if (!cell) phase = "quoted";
      else cell += character;
    } else if (phase === "quoted") cell += character;
    else if (character === delimiter) pushCell();
    else if (character === "\r" || character === "\n") {
      pushCell();
      pushRow();
      if (character === "\r" && text[index + 1] === "\n") index++;
      recordStart = index + 1;
    } else if (phase === "closed") return { kind: "error", row: rows.length + 1, issue: "afterQuote", next: character };
    else cell += character;
  }
  if (phase === "quoted") return { kind: "error", row: rows.length + 1, issue: "quote" };
  if (recordStart < text.length) {
    pushCell();
    pushRow();
  }
  return { kind: "table", rows, columns, clipped };
}

export function parseDelimitedTable(source: string, tabSeparated: boolean): TableResult {
  const text = source.replace(/^\ufeff/, "");
  if (tabSeparated) return parse(text, "\t");
  const delimiter = csvDelimiter(text);
  const result = parse(text, delimiter);
  if (result.kind === "error" && result.issue === "afterQuote" &&
      (result.next === ";" || result.next === ",") && result.next !== delimiter) {
    const alternate = parse(text, result.next);
    if (alternate.kind === "table") return alternate;
  }
  return result;
}
